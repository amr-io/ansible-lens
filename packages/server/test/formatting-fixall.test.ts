import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CodeActionKind,
  CodeActionRequest,
  DidChangeConfigurationNotification,
  DidChangeWatchedFilesNotification,
  DidOpenTextDocumentNotification,
  DocumentFormattingRequest,
  DocumentRangeFormattingRequest,
  FileChangeType,
  InitializeRequest,
  InitializedNotification,
  PublishDiagnosticsNotification,
  StreamMessageReader,
  StreamMessageWriter,
  createConnection,
  createProtocolConnection,
  type CodeAction,
  type Diagnostic,
  type TextEdit,
} from 'vscode-languageserver/node.js';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type * as CoreModule from '@ansible-lens/core';
import type {
  AnsibleDocumentAst,
  IMetadataRegistry,
  LintDiagnostic,
  LintOptions,
} from '@ansible-lens/core';
import { AnsibleLanguageService, MemoryWorkspaceFs, fsPathToUri } from '../src/index.js';
import { bindLanguageServer, type BoundServer } from '../src/server.js';

const coreLintHook = vi.hoisted(() => ({
  override: undefined as
    | ((
        ast: AnsibleDocumentAst,
        registry: IMetadataRegistry,
        options?: LintOptions,
      ) => readonly LintDiagnostic[])
    | undefined,
}));

vi.mock('@ansible-lens/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CoreModule>();
  return {
    ...actual,
    lintAnsibleDocument: (
      ast: AnsibleDocumentAst,
      registry: IMetadataRegistry,
      options?: LintOptions,
    ) => {
      if (coreLintHook.override !== undefined) {
        return coreLintHook.override(ast, registry, options);
      }
      return actual.lintAnsibleDocument(ast, registry, options);
    },
  };
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await delay(intervalMs);
  }
}

function applyLspEdits(uri: string, text: string, edits: readonly TextEdit[]): string {
  const doc = TextDocument.create(uri, 'yaml', 1, text);
  return TextDocument.applyEdits(doc, [...edits]);
}

async function createLspHarness(
  files: Record<string, string>,
  options?: {
    readonly root?: string;
    readonly initializationOptions?: unknown;
    readonly watchedFilesDebounceMs?: number;
  },
): Promise<{
  readonly fs: MemoryWorkspaceFs;
  readonly service: AnsibleLanguageService;
  readonly bound: BoundServer;
  readonly clientConn: ReturnType<typeof createProtocolConnection>;
  readonly published: Array<{ readonly uri: string; readonly diagnostics: readonly Diagnostic[] }>;
  readonly initResult: Awaited<
    ReturnType<ReturnType<typeof createProtocolConnection>['sendRequest']>
  >;
  readonly cleanup: () => Promise<void>;
}> {
  const root = options?.root ?? '/workspace';
  const memFs = new MemoryWorkspaceFs(files);
  const service = new AnsibleLanguageService({ fs: memFs });

  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();

  const serverConn = createConnection(
    new StreamMessageReader(clientToServer),
    new StreamMessageWriter(serverToClient),
  );
  const bound = bindLanguageServer(serverConn, service, {
    changeDebounceMs: 30,
    watchedFilesDebounceMs: options?.watchedFilesDebounceMs ?? 50,
  });
  serverConn.listen();

  const clientConn = createProtocolConnection(
    new StreamMessageReader(serverToClient),
    new StreamMessageWriter(clientToServer),
  );

  const published: Array<{ readonly uri: string; readonly diagnostics: readonly Diagnostic[] }> =
    [];
  clientConn.onNotification(PublishDiagnosticsNotification.type, (params) => {
    published.push({ uri: params.uri, diagnostics: params.diagnostics });
  });
  clientConn.listen();

  const rootUri = fsPathToUri(root);
  const initResult = await clientConn.sendRequest(InitializeRequest.type, {
    processId: process.pid,
    rootUri,
    capabilities: {},
    workspaceFolders: [{ uri: rootUri, name: 'workspace' }],
    ...(options?.initializationOptions !== undefined
      ? { initializationOptions: options.initializationOptions }
      : {}),
  });
  await clientConn.sendNotification(InitializedNotification.type, {});

  const cleanup = async (): Promise<void> => {
    bound.dispose();
    await delay(10);
    clientConn.dispose();
    serverConn.dispose();
    clientToServer.end();
    serverToClient.end();
  };

  return { fs: memFs, service, bound, clientConn, published, initResult, cleanup };
}

describe('LSP Formatting, Project Config Discovery, Safe FixAll, and QuickFixes', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    coreLintHook.override = undefined;
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    vi.restoreAllMocks();
  });

  it('advertises formatting, rangeFormatting, and source.fixAll.ansibleLens capabilities on initialize', async () => {
    const harness = await createLspHarness({
      '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
    });
    cleanups.push(harness.cleanup);

    const caps = (
      harness.initResult as {
        readonly capabilities: {
          readonly documentFormattingProvider?: boolean;
          readonly documentRangeFormattingProvider?: boolean;
          readonly codeActionProvider?: { readonly codeActionKinds?: readonly string[] };
        };
      }
    ).capabilities;

    expect(caps.documentFormattingProvider).toBe(true);
    expect(caps.documentRangeFormattingProvider).toBe(true);
    expect(caps.codeActionProvider?.codeActionKinds).toEqual([
      'quickfix',
      'source.fixAll.ansibleLens',
      'source.fixAll.ansible-lens.fqcn',
    ]);
  });

  it('formats playbooks cleanly via DocumentFormattingRequest and skips k8s, docker-compose, .j2, and exclude_paths', async () => {
    const sitePath = '/workspace/site.yml';
    const vendorPath = '/workspace/vendor/ignored.yml';
    const k8sPath = '/workspace/k8s-deployment.yml';
    const composePath = '/workspace/docker-compose.yml';
    const j2Path = '/workspace/templates/nginx.conf.j2';

    const unformattedSite = [
      '- hosts:   webservers',
      '  become: yes',
      '  tasks:',
      '    - ansible.builtin.debug:',
      '        msg: "{{greeting}}"',
      '      name: Print greeting',
    ].join('\n');

    const harness = await createLspHarness({
      '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
      '/workspace/.ansible-lint': ['exclude_paths:', '  - vendor/'].join('\n'),
      [sitePath]: unformattedSite,
      [vendorPath]: unformattedSite,
      [k8sPath]: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n',
      [composePath]: 'version: "3.9"\nservices:\n  web:\n    image: nginx:latest\n',
      [j2Path]: 'PORT={{port}}\n',
    });
    cleanups.push(harness.cleanup);

    const siteUri = fsPathToUri(sitePath);
    const vendorUri = fsPathToUri(vendorPath);
    const k8sUri = fsPathToUri(k8sPath);
    const composeUri = fsPathToUri(composePath);
    const j2Uri = fsPathToUri(j2Path);

    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri: siteUri, languageId: 'yaml', version: 1, text: unformattedSite },
    });
    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri: vendorUri, languageId: 'yaml', version: 1, text: unformattedSite },
    });
    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: {
        uri: k8sUri,
        languageId: 'yaml',
        version: 1,
        text: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n',
      },
    });
    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: {
        uri: composeUri,
        languageId: 'yaml',
        version: 1,
        text: 'version: "3.9"\nservices:\n  web:\n    image: nginx:latest\n',
      },
    });
    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri: j2Uri, languageId: 'jinja', version: 1, text: 'PORT={{port}}\n' },
    });

    const edits = (await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
      textDocument: { uri: siteUri },
      options: { tabSize: 2, insertSpaces: true },
    })) as TextEdit[];

    expect(edits.length).toBeGreaterThan(0);
    const formatted = applyLspEdits(siteUri, unformattedSite, edits);
    expect(formatted).toBe(
      [
        '---',
        '- name: null',
        '  hosts: webservers',
        '  become: true',
        '  tasks:',
        '    - name: Print greeting',
        '      ansible.builtin.debug:',
        '        msg: "{{ greeting }}"',
        '',
      ]
        .join('\n')
        .replace('- name: null\n  hosts:', '- hosts:'),
    );

    // Excluded path, k8s, docker-compose, and .j2 all produce zero edits and zero diagnostics
    expect(
      await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri: vendorUri },
        options: { tabSize: 2, insertSpaces: true },
      }),
    ).toEqual([]);
    expect(harness.service.getDiagnostics(vendorUri, unformattedSite)).toEqual([]);
    expect(
      harness.service.getCodeActions(
        vendorUri,
        { start: { line: 0, character: 0 }, end: { line: 5, character: 0 } },
        unformattedSite,
      ),
    ).toEqual([]);

    expect(
      await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri: k8sUri },
        options: { tabSize: 2, insertSpaces: true },
      }),
    ).toEqual([]);
    expect(
      await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri: composeUri },
        options: { tabSize: 2, insertSpaces: true },
      }),
    ).toEqual([]);
    expect(
      await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri: j2Uri },
        options: { tabSize: 2, insertSpaces: true },
      }),
    ).toEqual([]);
  });

  it('honors format settings (enabled, keyOrder, jinjaSpacing, lineLength, FormattingOptions.tabSize) and .yamllint precedence', async () => {
    const sitePath = '/workspace/site.yml';
    const siteText = [
      '---',
      '- hosts: webservers',
      '  tasks:',
      '    - ansible.builtin.debug:',
      '        msg: "{{greeting}}"',
      '      name: Print greeting',
    ].join('\n');

    const harness = await createLspHarness(
      {
        '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
        [sitePath]: siteText,
      },
      {
        initializationOptions: {
          ansibleLens: {
            format: {
              enabled: true,
              keyOrder: false,
              jinjaSpacing: false,
              lineLength: 200,
              applySafeFixes: false,
            },
          },
        },
      },
    );
    cleanups.push(harness.cleanup);

    const siteUri = fsPathToUri(sitePath);
    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri: siteUri, languageId: 'yaml', version: 1, text: siteText },
    });

    // With keyOrder: false and jinjaSpacing: false, neither key order nor {{greeting}} changes,
    // while tabSize: 4 indents nested sequences/mappings when no .yamllint defines indentation.spaces
    const editsWithTab4 = (await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
      textDocument: { uri: siteUri },
      options: { tabSize: 4, insertSpaces: true },
    })) as TextEdit[];
    const formattedTab4 = applyLspEdits(siteUri, siteText, editsWithTab4);
    expect(formattedTab4).toContain('msg: "{{greeting}}"');
    expect(formattedTab4.indexOf('ansible.builtin.debug:')).toBeLessThan(
      formattedTab4.indexOf('name: Print greeting'),
    );
    expect(formattedTab4).toContain('      - ansible.builtin.debug:');
    expect(formattedTab4).toContain('            msg: "{{greeting}}"');

    // Disable formatting via workspace/didChangeConfiguration
    await harness.clientConn.sendNotification(DidChangeConfigurationNotification.type, {
      settings: { ansibleLens: { format: { enabled: false } } },
    });
    await delay(20);
    expect(
      await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
        textDocument: { uri: siteUri },
        options: { tabSize: 2, insertSpaces: true },
      }),
    ).toEqual([]);
  });

  it('invalidates projectConfigCache and revalidates/reformats open documents when .yamllint or .ansible-lint changes via DidChangeWatchedFilesNotification', async () => {
    const sitePath = '/workspace/site.yml';
    const yamllintPath = '/workspace/.yamllint';
    const ansibleLintPath = '/workspace/.ansible-lint';

    const siteText = [
      '---',
      '- name: Long line playbook',
      '  hosts: all',
      '  tasks:',
      '    - name: Print long message that crosses 60 columns easily when checked by yamllint',
      '      ansible.builtin.debug:',
      '        msg: "{{greeting}}"',
    ].join('\n');

    const harness = await createLspHarness(
      {
        '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
        [yamllintPath]: [
          'rules:',
          '  line-length:',
          '    max: 50',
          '  indentation:',
          '    spaces: 2',
        ].join('\n'),
        [sitePath]: siteText,
      },
      { watchedFilesDebounceMs: 40 },
    );
    cleanups.push(harness.cleanup);

    const siteUri = fsPathToUri(sitePath);
    const yamllintUri = fsPathToUri(yamllintPath);
    const ansibleLintUri = fsPathToUri(ansibleLintPath);

    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri: siteUri, languageId: 'yaml', version: 1, text: siteText },
    });
    await waitFor(() => harness.published.some((p) => p.uri === siteUri));
    expect(harness.published.at(-1)?.diagnostics.some((d) => d.code === 'yaml[line-length]')).toBe(
      true,
    );

    // Formatting uses .yamllint spaces: 2 even if editor passes tabSize: 4
    const initialEdits = (await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
      textDocument: { uri: siteUri },
      options: { tabSize: 4, insertSpaces: true },
    })) as TextEdit[];
    const initialFormatted = applyLspEdits(siteUri, siteText, initialEdits);
    expect(initialFormatted).toContain('    - name: Print long message');
    expect(initialFormatted).toContain('        msg: "{{ greeting }}"');

    const indexWorkspaceSpy = vi.spyOn(harness.service, 'indexWorkspace');
    harness.published.length = 0;

    // Update .yamllint: disable line-length and change indentation to 4 spaces
    harness.fs.setFile(
      yamllintPath,
      ['rules:', '  line-length: disable', '  indentation:', '    spaces: 4'].join('\n'),
    );
    await harness.clientConn.sendNotification(DidChangeWatchedFilesNotification.type, {
      changes: [{ uri: yamllintUri, type: FileChangeType.Changed }],
    });

    await waitFor(() => harness.published.some((p) => p.uri === siteUri));
    // Must NOT trigger full indexWorkspace() and must NOT emit yaml[line-length]
    expect(indexWorkspaceSpy).toHaveBeenCalledTimes(0);
    expect(harness.published.at(-1)?.diagnostics.some((d) => d.code === 'yaml[line-length]')).toBe(
      false,
    );

    // Formatting now honors updated .yamllint indentation (4 spaces)
    const updatedEdits = (await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
      textDocument: { uri: siteUri },
      options: { tabSize: 2, insertSpaces: true },
    })) as TextEdit[];
    const updatedFormatted = applyLspEdits(siteUri, siteText, updatedEdits);
    expect(updatedFormatted).toContain('      - name: Print long message');
    expect(updatedFormatted).toContain('            msg: "{{ greeting }}"');

    // Create .ansible-lint skipping jinja[spacing] and verify live revalidation + formatter honoring skip_list
    harness.published.length = 0;
    harness.fs.setFile(ansibleLintPath, ['skip_list:', '  - jinja[spacing]'].join('\n'));
    await harness.clientConn.sendNotification(DidChangeWatchedFilesNotification.type, {
      changes: [{ uri: ansibleLintUri, type: FileChangeType.Created }],
    });

    await waitFor(() => harness.published.some((p) => p.uri === siteUri));
    expect(indexWorkspaceSpy).toHaveBeenCalledTimes(0);
    expect(harness.published.at(-1)?.diagnostics.some((d) => d.code === 'jinja[spacing]')).toBe(
      false,
    );

    const skipEdits = (await harness.clientConn.sendRequest(DocumentFormattingRequest.type, {
      textDocument: { uri: siteUri },
      options: { tabSize: 2, insertSpaces: true },
    })) as TextEdit[];
    const skipFormatted = applyLspEdits(siteUri, siteText, skipEdits);
    expect(skipFormatted).toContain('msg: "{{greeting}}"');

    // Verify .yamllint and .ansible-lint themselves are NOT treated as Ansible docs
    expect(harness.service.getDiagnostics(yamllintUri, harness.fs.readFile(yamllintPath))).toEqual(
      [],
    );
    expect(
      harness.service.formatDocument(ansibleLintUri, harness.fs.readFile(ansibleLintPath)),
    ).toEqual([]);
  });

  it('formats only the selected range on DocumentRangeFormattingRequest without altering outside tasks or running full-file autofixes', async () => {
    const sitePath = '/workspace/site.yml';
    const docText = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  tasks:',
      '    - name: Task 1 untouched',
      '      copy: src=a dest=/tmp/a',
      '      become: yes',
      '',
      '    - debug:',
      '        msg: "{{inside}}"',
      '      name: Task 2 formatted',
    ].join('\n');

    const harness = await createLspHarness(
      {
        '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
        [sitePath]: docText,
      },
      {
        initializationOptions: {
          ansibleLens: {
            format: {
              applySafeFixes: true,
            },
          },
        },
      },
    );
    cleanups.push(harness.cleanup);

    const siteUri = fsPathToUri(sitePath);
    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri: siteUri, languageId: 'yaml', version: 1, text: docText },
    });

    // Select strictly lines 8..10 (Task 2)
    const edits = (await harness.clientConn.sendRequest(DocumentRangeFormattingRequest.type, {
      textDocument: { uri: siteUri },
      range: {
        start: { line: 8, character: 0 },
        end: { line: 10, character: '      name: Task 2 formatted'.length },
      },
      options: { tabSize: 2, insertSpaces: true },
    })) as TextEdit[];

    expect(edits.length).toBeGreaterThan(0);
    for (const edit of edits) {
      expect(edit.range.start.line).toBeGreaterThanOrEqual(8);
    }
    const result = applyLspEdits(siteUri, docText, edits);
    // Task 1 (`become: yes`, `copy: src=a dest=/tmp/a`) must remain untouched
    expect(result).toContain('      copy: src=a dest=/tmp/a\n      become: yes');
    // Task 2 (`debug:` / `name:` / `{{inside}}`) is formatted and reordered, NOT FQCN-expanded (`debug:` stays `debug:`)
    expect(result).toContain(
      '    - name: Task 2 formatted\n      debug:\n        msg: "{{ inside }}"',
    );
  });

  it('handles ansibleLens/formatDocument custom request with applySafeFixes false vs true', async () => {
    const sitePath = '/workspace/site.yml';
    const docText = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  tasks:',
      '    - name: lowercase task',
      '      copy: src=a dest=/tmp/a',
      '      when: "{{ flag }}"',
    ].join('\n');

    const harness = await createLspHarness({
      '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
      [sitePath]: docText,
    });
    cleanups.push(harness.cleanup);

    const siteUri = fsPathToUri(sitePath);
    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: { uri: siteUri, languageId: 'yaml', version: 1, text: docText },
    });

    // Default applySafeFixes: false -> formats layout/keyOrder only, preserves short `copy:` and free-form `src=a`
    const layoutOnlyEdits = (await harness.clientConn.sendRequest('ansibleLens/formatDocument', {
      uri: siteUri,
      options: { tabSize: 2, insertSpaces: true },
    })) as TextEdit[];
    const layoutOnlyText = applyLspEdits(siteUri, docText, layoutOnlyEdits);
    expect(layoutOnlyText).toContain('copy: src=a dest=/tmp/a');
    expect(layoutOnlyText).toContain('name: lowercase task');
    expect(layoutOnlyText).toContain('when: "{{ flag }}"');

    // Enable applySafeFixes: true -> runs safe autofixes + formatting
    await harness.clientConn.sendRequest('ansibleLens/updateSettings', {
      format: { applySafeFixes: true },
    });
    const safeFixEdits = (await harness.clientConn.sendRequest('ansibleLens/formatDocument', {
      uri: siteUri,
      options: { tabSize: 2, insertSpaces: true },
    })) as TextEdit[];
    const safeFixedText = applyLspEdits(siteUri, docText, safeFixEdits);
    expect(safeFixedText).toContain('name: Lowercase task');
    expect(safeFixedText).toContain('ansible.builtin.copy:');
    expect(safeFixedText).toContain('src: a');
    expect(safeFixedText).toContain('dest: /tmp/a');
    expect(safeFixedText).toContain('when: "flag"');

    // Invalid/missing uri payload returns empty safely
    expect(await harness.clientConn.sendRequest('ansibleLens/formatDocument', {})).toEqual([]);
  });

  it('emits source.fixAll.ansibleLens fixing ALL safe rules while leaving unsafe rules untouched and still offering manual QuickFixes for them', async () => {
    const roleTasksPath = '/workspace/roles/web/tasks/main.yml';
    const handlersPath = '/workspace/roles/web/handlers/main.yml';
    const roleTasksText = [
      '- when: "{{ flag }}"',
      '  copy: src=app.conf dest=/etc/app.conf',
      '  name: deploy config',
      '  become: yes',
      '  notify: Restart ngnix',
      '',
      '- name: Install latest pkg and insecure user',
      '  ansible.builtin.apt:',
      '    name: nginx',
      '    state: latest',
      '',
      '- name: Create user with plaintext password',
      '  ansible.builtin.user:',
      '    name: deploy',
      '    password: super_secret_password',
      '',
      '- name: Touch file without mode',
      '  ansible.builtin.file:',
      '    path: /tmp/marker',
      '    state: touch',
      '',
      '- name: Register unprefixed var and run shell',
      '  ansible.builtin.shell: echo ok',
      '  register: unprefixed_out',
    ].join('\n');

    const harness = await createLspHarness({
      '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
      [handlersPath]: [
        '---',
        '- name: Restart nginx',
        '  ansible.builtin.service:',
        '    name: nginx',
        '    state: restarted',
      ].join('\n'),
      [roleTasksPath]: roleTasksText,
    });
    cleanups.push(harness.cleanup);

    const roleTasksUri = fsPathToUri(roleTasksPath);
    await harness.clientConn.sendNotification(DidOpenTextDocumentNotification.type, {
      textDocument: {
        uri: roleTasksUri,
        languageId: 'yaml',
        version: 1,
        text: roleTasksText,
      },
    });

    // 1. Request ONLY source.fixAll.ansibleLens
    const fixAllActions = (await harness.clientConn.sendRequest(CodeActionRequest.type, {
      textDocument: { uri: roleTasksUri },
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      context: { diagnostics: [], only: ['source.fixAll.ansibleLens'] },
    })) as CodeAction[];

    expect(fixAllActions).toHaveLength(1);
    const fixAll = fixAllActions[0]!;
    expect(fixAll.title).toBe('Ansible Lens: Fix All Safe Issues & Format');
    expect(fixAll.kind).toBe('source.fixAll.ansibleLens');
    expect(fixAll.isPreferred).toBe(true);

    const fixedText = applyLspEdits(
      roleTasksUri,
      roleTasksText,
      fixAll.edit?.changes?.[roleTasksUri] ?? [],
    );
    // Safe rules ALL fixed:
    expect(fixedText).toContain('---');
    expect(fixedText).toContain('name: Deploy config');
    expect(fixedText).toContain('ansible.builtin.copy:');
    expect(fixedText).toContain('src: app.conf');
    expect(fixedText).toContain('dest: /etc/app.conf');
    expect(fixedText).toContain('become: true');
    expect(fixedText).toContain('when: "flag"');
    expect(fixedText.indexOf('name: Deploy config')).toBeLessThan(
      fixedText.indexOf('ansible.builtin.copy:'),
    );

    // Unsafe rules MUST remain untouched by FixAll:
    expect(fixedText).toContain('state: latest');
    expect(fixedText).toContain('password: super_secret_password');
    expect(fixedText).not.toContain("mode: '0644'");
    expect(fixedText).toContain('register: unprefixed_out');
    expect(fixedText).toContain('notify: Restart ngnix');
    expect(fixedText).not.toContain('changed_when: false');

    // 2. Request ONLY source.fixAll.ansible-lens.fqcn -> preserves Convert File to FQCN separately
    const fqcnOnlyActions = (await harness.clientConn.sendRequest(CodeActionRequest.type, {
      textDocument: { uri: roleTasksUri },
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      context: { diagnostics: [], only: ['source.fixAll.ansible-lens.fqcn'] },
    })) as CodeAction[];
    expect(fqcnOnlyActions).toHaveLength(1);
    expect(fqcnOnlyActions[0]?.title).toBe('Convert File to FQCN');
    expect(fqcnOnlyActions[0]?.kind).toBe('source.fixAll.ansible-lens.fqcn');

    // 2b. Request parent 'source.fixAll' -> returns both source.fixAll.ansibleLens and source.fixAll.ansible-lens.fqcn
    const allFixAllActions = (await harness.clientConn.sendRequest(CodeActionRequest.type, {
      textDocument: { uri: roleTasksUri },
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      context: { diagnostics: [], only: ['source.fixAll'] },
    })) as CodeAction[];
    expect(allFixAllActions.map((a) => a.kind)).toEqual([
      'source.fixAll.ansibleLens',
      'source.fixAll.ansible-lens.fqcn',
    ]);

    // 3. Request QuickFixes (only: ['quickfix']) on each unsafe diagnostic range
    const quickFixAt = (needle: string): Promise<CodeAction[]> => {
      const idx = roleTasksText.indexOf(needle);
      const before = roleTasksText.slice(0, idx);
      const line = before.split('\n').length - 1;
      const col = (before.split('\n').at(-1) ?? '').length;
      return harness.clientConn.sendRequest(CodeActionRequest.type, {
        textDocument: { uri: roleTasksUri },
        range: {
          start: { line, character: col },
          end: { line, character: col + needle.length },
        },
        context: { diagnostics: [], only: [CodeActionKind.QuickFix] },
      }) as Promise<CodeAction[]>;
    };

    const pkgFixes = await quickFixAt('state: latest');
    expect(pkgFixes.some((a) => a.title.includes('present'))).toBe(true);

    const secretFixes = await quickFixAt('super_secret_password');
    expect(secretFixes.some((a) => a.title.includes('vault_password'))).toBe(true);
    expect(secretFixes.some((a) => a.title.includes('no_log: true'))).toBe(true);

    const permFixes = await quickFixAt('ansible.builtin.file');
    expect(permFixes.some((a) => a.title.includes('mode: "0644"'))).toBe(true);

    const varNamingFixes = await quickFixAt('unprefixed_out');
    expect(varNamingFixes.some((a) => a.title.includes('web_unprefixed_out'))).toBe(true);

    const changedWhenFixes = await quickFixAt('ansible.builtin.shell');
    expect(changedWhenFixes.some((a) => a.title.includes('changed_when: false'))).toBe(true);

    const handlerFixes = await quickFixAt('Restart ngnix');
    expect(handlerFixes.some((a) => a.title.includes('Restart nginx'))).toBe(true);

    // Unrelated kind returns empty
    const refactorActions = (await harness.clientConn.sendRequest(CodeActionRequest.type, {
      textDocument: { uri: roleTasksUri },
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      context: { diagnostics: [], only: ['refactor'] },
    })) as CodeAction[];
    expect(refactorActions).toEqual([]);
  });

  it('suppresses diagnostics via # noqa in both primary AST path and fallbackLintDocument path', () => {
    const uri = fsPathToUri('/workspace/site.yml');
    const suppressedPlaybook = [
      '---',
      '- name: Play with noqa',
      '  hosts: all',
      '  tasks:',
      '    - name: Suppressed short shell # noqa: fqcn, no-changed-when',
      '      shell: echo hi',
      '    # noqa: package-latest',
      '    - name: Install latest curl',
      '      ansible.builtin.apt:',
      '        name:',
      '          - curl',
      '        state: latest',
    ].join('\n');

    const service = new AnsibleLanguageService({
      fs: new MemoryWorkspaceFs({
        '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
        '/workspace/site.yml': suppressedPlaybook,
      }),
      workspaceRoots: ['/workspace'],
    });

    // 1. Primary path: all targeted diagnostics suppressed by # noqa
    expect(service.getDiagnostics(uri, suppressedPlaybook)).toEqual([]);

    // 2. Fallback path: force lintAnsibleDocument to return [] so fallbackLintDocument executes
    const fallbackDoc = [
      '---',
      '- name: Fallback play',
      '  hosts: all',
      '  tasks:',
      '    - name: Suppressed shell # noqa: fqcn, no-changed-when',
      '      shell: echo hi',
      '    - shell: echo unnamed',
    ].join('\n');

    coreLintHook.override = () => [];
    const fallbackWithProfileModerate = service.getDiagnostics(uri, fallbackDoc);
    // Task 1 was suppressed by # noqa; Task 2 still reports name-missing, fqcn, no-changed-when
    expect(fallbackWithProfileModerate.some((d) => d.range.start.line === 5)).toBe(false);
    expect(fallbackWithProfileModerate.some((d) => d.code === 'name-missing')).toBe(true);
    expect(fallbackWithProfileModerate.some((d) => d.code === 'fqcn')).toBe(true);
    expect(fallbackWithProfileModerate.some((d) => d.code === 'no-changed-when')).toBe(true);

    // Fallback path must ALSO honor profile: 'minimal' and ruleOverrides
    service.applySettings({ lint: { profile: 'minimal' } });
    expect(service.getDiagnostics(uri, fallbackDoc)).toEqual([]);

    service.applySettings({
      lint: { profile: 'moderate', rules: { fqcn: 'off', 'name-missing': 'off' } },
    });
    const overrideFiltered = service.getDiagnostics(uri, fallbackDoc);
    expect(overrideFiltered.map((d) => d.code)).toEqual(['no-changed-when']);
  });

  it('honors formatConfig.lineLength vs .yamllint precedence, lint.enabled: false in CodeActions, and .ansible-lint exclude_paths changes', () => {
    const memFs = new MemoryWorkspaceFs({
      '/workspace/ansible.cfg': '[defaults]\nroles_path = roles\n',
    });
    const service = new AnsibleLanguageService({
      fs: memFs,
      workspaceRoots: ['/workspace'],
      formatConfig: { lineLength: 45 },
    });

    const playUri = fsPathToUri('/workspace/playbooks/deploy.yml');
    const playText = [
      '---',
      '- name: Play with long description',
      '  hosts: all',
      '  tasks:',
      '    - name: Long description exceeding forty-five characters here',
      '      copy: src=a dest=/tmp/a',
    ].join('\n');

    // Without .yamllint, formatConfig.lineLength = 45 flags yaml[line-length]
    expect(
      service.getDiagnostics(playUri, playText).some((d) => d.code === 'yaml[line-length]'),
    ).toBe(true);

    // Adding .yamllint with line-length: disable + watched file change clears yaml[line-length]
    memFs.setFile('/workspace/.yamllint', 'rules:\n  line-length: disable\n');
    const watchRes = service.applyWatchedFileChanges([
      { uri: fsPathToUri('/workspace/.yamllint'), deleted: false },
    ]);
    expect(watchRes.affectsSharedProviders).toBe(true);
    expect(watchRes.needsFullWorkspaceReindex).toBe(false);
    expect(
      service.getDiagnostics(playUri, playText).some((d) => d.code === 'yaml[line-length]'),
    ).toBe(false);

    // CodeActions return actions when lint is enabled, and [] when lint.enabled = false
    const fullRange = { start: { line: 0, character: 0 }, end: { line: 5, character: 30 } };
    expect(service.getCodeActions(playUri, fullRange, playText).length).toBeGreaterThan(0);
    service.applySettings({ lint: { enabled: false } });
    expect(service.getCodeActions(playUri, fullRange, playText)).toEqual([]);

    // Re-enable lint and add .ansible-lint excluding playbooks/ -> diagnostics, format, range, and actions all return []
    service.applySettings({ lint: { enabled: true } });
    memFs.setFile('/workspace/.ansible-lint.yml', 'exclude_paths:\n  - playbooks/\n');
    const excludeWatch = service.applyWatchedFileChanges([
      { uri: fsPathToUri('/workspace/.ansible-lint.yml'), deleted: false },
    ]);
    expect(excludeWatch.affectsSharedProviders).toBe(true);
    expect(service.getDiagnostics(playUri, playText)).toEqual([]);
    expect(service.formatDocument(playUri, playText)).toEqual([]);
    expect(service.formatRange(playUri, fullRange, playText)).toEqual([]);
    expect(service.getCodeActions(playUri, fullRange, playText)).toEqual([]);
  });
});
