import fs from 'node:fs';
import path from 'node:path';
import prettier from 'prettier';
import { describe, expect, it, vi } from 'vitest';
import { shouldActivateForDocument, workspaceHasAnsibleCfg } from '../src/activation.js';
import { createClientLogger } from '../src/logger.js';

const CLIENT_ROOT = fs.existsSync(path.resolve(process.cwd(), 'packages/client/package.json'))
  ? path.resolve(process.cwd(), 'packages/client')
  : path.resolve(process.cwd());
const REPO_ROOT = path.resolve(CLIENT_ROOT, '../..');

describe('Ansible Lens VS Code Client — Smart Hybrid Activation, Grammar, Logger & Assets', () => {
  it('activates dynamically on Ansible YAML files and ansible languageId', () => {
    const playbook = shouldActivateForDocument(
      {
        uri: 'file:///repo/deploy.yml',
        languageId: 'yaml',
        text: '---\n- name: Web\n  hosts: webservers\n  tasks:\n    - name: Ping\n      ansible.builtin.ping:\n',
      },
      false,
    );
    expect(playbook.isAnsible).toBe(true);
    expect(playbook.kind).toBe('playbook');

    const roleTask = shouldActivateForDocument(
      {
        uri: 'file:///repo/roles/webserver/tasks/main.yml',
        languageId: 'yaml',
        text: '---\n- name: Install\n  apt:\n    name: nginx\n',
      },
      false,
    );
    expect(roleTask.isAnsible).toBe(true);
    expect(roleTask.kind).toBe('tasks');

    const explicitAnsible = shouldActivateForDocument(
      {
        uri: 'file:///repo/custom.yml',
        languageId: 'ansible',
        text: '---\n- debug:\n    msg: hi\n',
      },
      false,
    );
    expect(explicitAnsible.isAnsible).toBe(true);
  });

  it('ignores Kubernetes, Docker Compose, GitHub Actions, and non-YAML files', () => {
    const k8s = shouldActivateForDocument(
      {
        uri: 'file:///repo/k8s/deployment.yml',
        languageId: 'yaml',
        text: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n',
      },
      true,
    );
    expect(k8s.isAnsible).toBe(false);

    const compose = shouldActivateForDocument(
      {
        uri: 'file:///repo/docker-compose.yml',
        languageId: 'yaml',
        text: 'services:\n  api:\n    image: node:22\nvolumes:\n  data:\n',
      },
      true,
    );
    expect(compose.isAnsible).toBe(false);

    const gha = shouldActivateForDocument(
      {
        uri: 'file:///repo/.github/workflows/build.yml',
        languageId: 'yaml',
        text: 'on:\n  push:\njobs:\n  build:\n    runs-on: ubuntu-latest\n',
      },
      true,
    );
    expect(gha.isAnsible).toBe(false);

    const jsonDoc = shouldActivateForDocument(
      {
        uri: 'file:///repo/package.json',
        languageId: 'json',
        text: '{"name": "demo"}',
      },
      true,
    );
    expect(jsonDoc.isAnsible).toBe(false);
  });

  it('detects ansible.cfg presence in workspace folders', () => {
    const hasCfg = workspaceHasAnsibleCfg(
      ['/workspace/a', '/workspace/b'],
      (p) => p === path.join('/workspace/b', 'ansible.cfg'),
    );
    expect(hasCfg).toBe(true);

    const noCfg = workspaceHasAnsibleCfg(['/workspace/a'], () => false);
    expect(noCfg).toBe(false);
  });

  it('routes structured logs to OutputChannel without console.log', () => {
    const lines: string[] = [];
    const logger = createClientLogger({
      appendLine(value: string) {
        lines.push(value);
      },
    });
    logger.info('Extension started', { collections: 1 });
    logger.warn('Fallback active');
    logger.error('Sync failed', { code: 500 });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('[INFO] [client] Extension started');
    expect(lines[0]).toContain('"collections":1');
    expect(lines[1]).toContain('[WARN] [client] Fallback active');
    expect(lines[2]).toContain('[ERROR] [client] Sync failed');
  });

  it('ships valid Jinja2 TextMate injection grammar, custom lens icon, and required trademark disclaimer', () => {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'package.json'), 'utf8')) as {
      description: string;
      icon: string;
      repository: { type: string; url: string };
      qna: string;
      contributes: {
        commands: Array<{ command: string; title: string }>;
        grammars: Array<{ scopeName: string; path: string; injectTo: string[] }>;
      };
    };

    expect(pkgJson.description).toBe(
      'Fast Ansible language server, IntelliSense, linter, and YAML/Jinja2 formatter. Runs natively on Windows, macOS, and Linux — no Python, WSL, or Docker.',
    );
    expect(pkgJson.repository.url).toBe('https://github.com/amr-io/ansible-lens');
    expect(pkgJson.qna).toBe('https://github.com/amr-io/ansible-lens/discussions');
    const readmeText = fs.readFileSync(path.join(CLIENT_ROOT, 'README.md'), 'utf8');
    expect(readmeText).toContain('Ansible® is a registered trademark of Red Hat, Inc.');
    expect(pkgJson.icon).toBe('media/icon.png');
    expect(pkgJson.contributes.commands.map((c) => c.command)).toEqual([
      'ansibleLens.openOfficialDocs',
      'ansibleLens.refreshMetadata',
      'ansibleLens.convertFileToFqcn',
      'ansibleLens.copyDiagnosticsInfo',
      'ansibleLens.formatDocument',
    ]);

    const grammarEntry = pkgJson.contributes.grammars[0];
    expect(grammarEntry?.scopeName).toBe('text.jinja.ansible-lens.injection');
    expect(grammarEntry?.injectTo).toEqual(['source.yaml', 'source.ansible']);

    const grammar = JSON.parse(
      fs.readFileSync(path.join(CLIENT_ROOT, 'syntaxes/jinja2.injection.tmLanguage.json'), 'utf8'),
    ) as { scopeName: string; injectTo: string[] };
    expect(grammar.scopeName).toBe('text.jinja.ansible-lens.injection');
    expect(grammar.injectTo).toEqual(['source.yaml', 'source.ansible']);

    const pngBytes = fs.readFileSync(path.join(CLIENT_ROOT, 'media/icon.png'));
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    expect(pngBytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(fs.existsSync(path.join(CLIENT_ROOT, 'media/icon.svg'))).toBe(true);
  });
});

describe('ansible-lens-docs virtual document helpers', () => {
  it('parses module names from docs URIs and builds offline docs fallbacks', async () => {
    const { parseModuleNameFromDocsPath, buildOfflineDocUrl, formatOfflineDocsMarkdown } =
      await import('../src/docs-uri.js');
    expect(parseModuleNameFromDocsPath('/ansible.builtin.stat.md')).toBe('ansible.builtin.stat');
    expect(parseModuleNameFromDocsPath('community.general.ufw')).toBe('community.general.ufw');
    expect(parseModuleNameFromDocsPath('/bad%E0%A4%A.md')).toBe('bad%E0%A4%A');
    expect(buildOfflineDocUrl('ansible.posix.sysctl')).toBe(
      'https://docs.ansible.com/ansible/latest/collections/ansible/posix/sysctl_module.html',
    );
    expect(buildOfflineDocUrl('copy')).toContain('collections/index.html');
    expect(formatOfflineDocsMarkdown('ansible.posix.sysctl').split('\n')[0]).toContain(
      'docs.ansible.com',
    );
  });

  it('extracts ansible-lens-docs URIs and resolves official docs.ansible.com URLs across Location, Location[], and LocationLink[]', async () => {
    const { extractModuleDocsTargetUri, resolveOpenInBrowserUrl } =
      await import('../src/docs-uri.js');

    const singleLocation = {
      uri: { scheme: 'ansible-lens-docs', path: '/ansible.builtin.copy.md' },
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    };
    expect(extractModuleDocsTargetUri(singleLocation)).toEqual({
      scheme: 'ansible-lens-docs',
      path: '/ansible.builtin.copy.md',
    });
    expect(resolveOpenInBrowserUrl(singleLocation)).toBe(
      'https://docs.ansible.com/ansible/latest/collections/ansible/builtin/copy_module.html',
    );

    const locationArray = [
      { uri: { scheme: 'file', path: '/workspace/site.yml' } },
      { uri: { scheme: 'ansible-lens-docs', path: '/community.general.ufw.md' } },
    ];
    expect(resolveOpenInBrowserUrl(locationArray)).toBe(
      'https://docs.ansible.com/ansible/latest/collections/community/general/ufw_module.html',
    );

    const locationLinks = [
      {
        targetUri: { scheme: 'ansible-lens-docs', path: '/ansible.posix.sysctl.md' },
        targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
      },
    ];
    expect(extractModuleDocsTargetUri(locationLinks)).toEqual({
      scheme: 'ansible-lens-docs',
      path: '/ansible.posix.sysctl.md',
    });
    expect(resolveOpenInBrowserUrl(locationLinks)).toBe(
      'https://docs.ansible.com/ansible/latest/collections/ansible/posix/sysctl_module.html',
    );

    // Non-docs file:// targets must pass through untouched (return undefined)
    expect(
      resolveOpenInBrowserUrl([{ uri: { scheme: 'file', path: '/workspace/handlers/main.yml' } }]),
    ).toBeUndefined();
    expect(
      resolveOpenInBrowserUrl([
        { targetUri: { scheme: 'file', path: '/workspace/defaults/main.yml' } },
      ]),
    ).toBeUndefined();
    expect(resolveOpenInBrowserUrl(undefined)).toBeUndefined();
    expect(resolveOpenInBrowserUrl(null)).toBeUndefined();
    expect(resolveOpenInBrowserUrl([])).toBeUndefined();
  });

  it('activates on .j2 templates and evaluates Smart {{ | }} Auto-Space on Space and Backspace', async () => {
    const { evaluateJinjaBraceAutoSpace } = await import('../src/jinja-autospace.js');
    const j2Activation = shouldActivateForDocument(
      {
        uri: 'file:///repo/roles/webapp/templates/webapp.rc.j2',
        languageId: 'plaintext',
        text: 'PORT={{ webapp_port }}\n',
      },
      false,
    );
    expect(j2Activation.isAnsible).toBe(true);
    expect(j2Activation.kind).toBe('template');

    // Space inside `msg: "{{|}}"`: after VS Code inserts `' '` at col 8, line is `msg: "{{ }}"`
    const expand = evaluateJinjaBraceAutoSpace('msg: "{{ }}"', 8, 0, ' ');
    expect(expand).toEqual({
      kind: 'space-expand',
      replaceStartCol: 9,
      replaceEndCol: 9,
      newText: ' ',
      cursorCol: 9,
    });

    // Backspace inside `msg: "{{ | }}"`: after VS Code deletes 1 char at col 8, line is `msg: "{{ }}"`
    const collapse = evaluateJinjaBraceAutoSpace('msg: "{{ }}"', 8, 1, '');
    expect(collapse).toEqual({
      kind: 'backspace-collapse',
      replaceStartCol: 8,
      replaceEndCol: 9,
      newText: '',
      cursorCol: 8,
    });

    // Non-matching edits return undefined
    expect(evaluateJinjaBraceAutoSpace('msg: "{{ foo }}"', 12, 0, ' ')).toBeUndefined();
    expect(evaluateJinjaBraceAutoSpace('msg: "{}"', 7, 0, ' ')).toBeUndefined();
  });
});

describe('Stage 4 formatter manifest, notices, and client wiring', () => {
  it('declares Formatters category, 30-rule profile descriptions, format settings, and formatDocument command', () => {
    interface ConfigProperty {
      readonly type?: string;
      readonly minimum?: number;
      readonly default?: unknown;
      readonly description?: string;
      readonly markdownDescription?: string;
      readonly markdownEnumDescriptions?: readonly string[];
    }
    const pkgJson = JSON.parse(fs.readFileSync(path.join(CLIENT_ROOT, 'package.json'), 'utf8')) as {
      readonly categories: readonly string[];
      readonly contributes: {
        readonly configuration: {
          readonly properties: Readonly<Record<string, ConfigProperty>>;
        };
        readonly commands: readonly {
          readonly command: string;
          readonly category: string;
          readonly title: string;
        }[];
      };
    };

    expect(pkgJson.categories).toEqual(['Programming Languages', 'Linters', 'Formatters']);

    const profileProp = pkgJson.contributes.configuration.properties['ansibleLens.lint.profile'];
    expect(profileProp?.markdownEnumDescriptions).toHaveLength(4);
    expect(profileProp?.markdownEnumDescriptions?.[2]).toContain('All 30 clean-room rules');
    expect(profileProp?.markdownEnumDescriptions?.[3]).toContain('All 30 clean-room rules');
    expect(profileProp?.markdownEnumDescriptions?.join(' ')).not.toContain('24');

    const props = pkgJson.contributes.configuration.properties;
    expect(props['ansibleLens.format.enabled']).toEqual({
      type: 'boolean',
      default: true,
      description: 'Enable Ansible Lens CST document & range formatting for Ansible YAML files.',
    });
    expect(props['ansibleLens.format.keyOrder']).toEqual({
      type: 'boolean',
      default: true,
      description:
        'Canonicalize Ansible play, task, handler, and block key ordering (`name` first; `block`/`rescue`/`always` last).',
    });
    expect(props['ansibleLens.format.jinjaSpacing']).toEqual({
      type: 'boolean',
      default: true,
      description:
        'Normalize spacing inside single-line Jinja2 `{{ ... }}` and `{% ... %}` expressions when formatting.',
    });
    expect(props['ansibleLens.format.lineLength']).toEqual({
      type: 'integer',
      minimum: 0,
      default: 160,
      markdownDescription:
        'Maximum YAML line length enforced by `yaml[line-length]` when `.yamllint` does not configure one (0 disables).',
    });
    expect(props['ansibleLens.format.applySafeFixes']).toEqual({
      type: 'boolean',
      default: false,
      markdownDescription:
        'Also apply deterministic safe semantic fixes (`fqcn`, `no-free-form`, `name[casing]`, `no-jinja-when`) during `Format Document`. Leave `false` for pure layout formatting and run them via `source.fixAll.ansibleLens`.',
    });

    expect(pkgJson.contributes.commands).toContainEqual({
      command: 'ansibleLens.formatDocument',
      category: 'Ansible Lens',
      title: 'Format Document',
    });
  });

  it('ships packages/client/THIRD_PARTY_NOTICES.md synced with root THIRD_PARTY_NOTICES.md', () => {
    const clientNoticesPath = path.join(CLIENT_ROOT, 'THIRD_PARTY_NOTICES.md');
    const rootNoticesPath = path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md');
    expect(fs.existsSync(clientNoticesPath)).toBe(true);
    expect(fs.readFileSync(clientNoticesPath, 'utf8')).toBe(
      fs.readFileSync(rootNoticesPath, 'utf8'),
    );
  });

  it('ships packages/client/README.md synced from root README.md with rewritten GitHub URLs', async () => {
    const rootReadme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const clientReadmePath = path.join(CLIENT_ROOT, 'README.md');
    const clientReadme = fs.readFileSync(clientReadmePath, 'utf8');

    const rewritten = rootReadme
      .replace(/\r\n/g, '\n')
      .replace(
        /\]\(\.\/docs\/assets\/([^)]+)\)/g,
        '](https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/$1)',
      )
      .replace(/\]\(\.\/([^)]+)\)/g, '](https://github.com/amr-io/ansible-lens/blob/main/$1)');

    const resolvedConfig = (await prettier.resolveConfig(clientReadmePath)) ?? {};
    const expectedClientReadme = (
      await prettier.format(rewritten, {
        ...resolvedConfig,
        filepath: clientReadmePath,
      })
    ).replace(/\r\n/g, '\n');

    expect(clientReadme).toBe(expectedClientReadme);
    expect(clientReadme).not.toContain('](./');
    expect(clientReadme).not.toContain('\r\n');
    expect(clientReadme).toContain(
      'https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-hover-docs.gif',
    );
    expect(clientReadme).toContain(
      'https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-autocomplete.gif',
    );
    expect(clientReadme).toContain(
      'https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-lint-quickfix.gif',
    );
    expect(clientReadme).toContain(
      'https://github.com/amr-io/ansible-lens/blob/main/docs/configuration.md',
    );
    expect(clientReadme).toContain(
      'https://github.com/amr-io/ansible-lens/blob/main/.github/workflows/benchmarks.yml',
    );
  });

  it('exports COMMAND_FORMAT_DOCUMENT, watches lint config files, and applies formatting edits', async () => {
    vi.resetModules();

    const registeredCommands = new Map<string, () => Promise<unknown>>();
    const outputLines: string[] = [];
    const createdWatchers: Array<{ readonly glob: string; readonly dispose: () => void }> = [];
    const appliedEdits: Array<{
      readonly replacements: readonly {
        readonly uri: string;
        readonly startLine: number;
        readonly startChar: number;
        readonly endLine: number;
        readonly endChar: number;
        readonly newText: string;
      }[];
    }> = [];
    const applyEditMock = vi.fn(
      async (edit: {
        readonly replacements: readonly {
          readonly uri: string;
          readonly startLine: number;
          readonly startChar: number;
          readonly endLine: number;
          readonly endChar: number;
          readonly newText: string;
        }[];
      }) => {
        appliedEdits.push(edit);
        return true;
      },
    );

    interface MockEditor {
      readonly document: {
        readonly uri: { readonly fsPath: string; toString(): string };
        readonly languageId: string;
        getText(): string;
        lineAt(line: number): { readonly text: string };
        positionAt(offset: number): { readonly line: number; readonly character: number };
      };
      readonly options: {
        readonly tabSize: number | string;
        readonly insertSpaces: boolean | string;
      };
    }

    let currentEditor: MockEditor | undefined = {
      document: {
        uri: {
          fsPath: '/workspace/site.yml',
          toString: () => 'file:///workspace/site.yml',
        },
        languageId: 'yaml',
        getText: () => '- name: Demo\n  hosts: all\n',
        lineAt: () => ({ text: '- name: Demo' }),
        positionAt: () => ({ line: 0, character: 0 }),
      },
      options: { tabSize: 2, insertSpaces: true },
    };

    class MockPosition {
      public constructor(
        public readonly line: number,
        public readonly character: number,
      ) {}
    }

    class MockRange {
      public constructor(
        public readonly start: MockPosition,
        public readonly end: MockPosition,
      ) {}
    }

    class MockWorkspaceEdit {
      public readonly replacements: Array<{
        readonly uri: string;
        readonly startLine: number;
        readonly startChar: number;
        readonly endLine: number;
        readonly endChar: number;
        readonly newText: string;
      }> = [];

      public replace(uri: { toString(): string }, range: MockRange, newText: string): void {
        this.replacements.push({
          uri: uri.toString(),
          startLine: range.start.line,
          startChar: range.start.character,
          endLine: range.end.line,
          endChar: range.end.character,
          newText,
        });
      }
    }

    vi.doMock('vscode', () => ({
      Position: MockPosition,
      Range: MockRange,
      WorkspaceEdit: MockWorkspaceEdit,
      StatusBarAlignment: { Right: 2 },
      TextDocumentChangeReason: { Undo: 1, Redo: 2 },
      Uri: {
        parse: (value: string) => ({ fsPath: value, toString: () => value }),
      },
      window: {
        get activeTextEditor(): MockEditor | undefined {
          return currentEditor;
        },
        createOutputChannel: () => ({
          appendLine: (line: string) => {
            outputLines.push(line);
          },
          dispose: vi.fn(),
        }),
        createStatusBarItem: () => ({
          text: '',
          tooltip: '',
          command: '',
          show: vi.fn(),
          dispose: vi.fn(),
        }),
        onDidChangeActiveTextEditor: () => ({ dispose: vi.fn() }),
        showInformationMessage: vi.fn(),
      },
      workspace: {
        workspaceFolders: [],
        getConfiguration: () => ({
          get: <T>(_key: string, defaultValue: T): T => defaultValue,
        }),
        createFileSystemWatcher: (glob: string) => {
          const watcher = { glob, dispose: vi.fn() };
          createdWatchers.push(watcher);
          return watcher;
        },
        onDidOpenTextDocument: () => ({ dispose: vi.fn() }),
        onDidChangeTextDocument: () => ({ dispose: vi.fn() }),
        onDidChangeConfiguration: () => ({ dispose: vi.fn() }),
        registerTextDocumentContentProvider: () => ({ dispose: vi.fn() }),
        applyEdit: applyEditMock,
      },
      commands: {
        registerCommand: (id: string, handler: () => Promise<unknown>) => {
          registeredCommands.set(id, handler);
          return { dispose: vi.fn() };
        },
        executeCommand: vi.fn(),
      },
      env: {
        openExternal: vi.fn(),
        clipboard: { writeText: vi.fn() },
      },
    }));

    let capturedClientOptions:
      | {
          readonly initializationOptions?: unknown;
          readonly synchronize?: { readonly fileEvents?: unknown };
        }
      | undefined;
    const sendRequestMock = vi.fn(async (method: string, _params?: unknown) => {
      if (method === 'ansibleLens/getMetadataStatus') {
        return { collectionsCount: 1, modulesCount: 100 };
      }
      if (method === 'ansibleLens/formatDocument') {
        return [
          {
            range: {
              start: { line: 0, character: 0 },
              end: { line: 2, character: 0 },
            },
            newText: '---\n- name: Demo\n  hosts: all\n',
          },
        ];
      }
      return undefined;
    });

    class MockLanguageClient {
      public constructor(
        _id: string,
        _name: string,
        _serverOptions: unknown,
        clientOptions: {
          readonly initializationOptions?: unknown;
          readonly synchronize?: { readonly fileEvents?: unknown };
        },
      ) {
        capturedClientOptions = clientOptions;
      }

      public isRunning(): boolean {
        return true;
      }

      public async start(): Promise<void> {
        return undefined;
      }

      public async stop(): Promise<void> {
        return undefined;
      }

      public onNotification(): { dispose: () => void } {
        return { dispose: vi.fn() };
      }

      public async sendRequest(method: string, params?: unknown): Promise<unknown> {
        return sendRequestMock(method, params);
      }
    }

    vi.doMock('vscode-languageclient/node.js', () => ({
      DidChangeConfigurationNotification: { type: 'workspace/didChangeConfiguration' },
      LanguageClient: MockLanguageClient,
      TransportKind: { ipc: 1 },
    }));

    const extModule = await import('../src/extension.js');
    expect(extModule.COMMAND_FORMAT_DOCUMENT).toBe('ansibleLens.formatDocument');

    const subscriptions: Array<{ dispose(): unknown }> = [];
    const mockContext = {
      subscriptions,
      asAbsolutePath: (rel: string) => path.join(CLIENT_ROOT, rel),
      extension: { packageJSON: { version: '0.1.2' } },
    };

    try {
      await extModule.activate(mockContext as never);

      expect(createdWatchers.map((w) => w.glob)).toEqual([
        '**/*.{yml,yaml,ini,cfg,j2}',
        '**/.ansible-lint{,.yml,.yaml}',
        '**/.yamllint{,.yml,.yaml}',
      ]);
      expect(capturedClientOptions?.synchronize?.fileEvents).toEqual(createdWatchers);
      for (const watcher of createdWatchers) {
        expect(subscriptions).toContain(watcher);
      }

      expect(capturedClientOptions?.initializationOptions).toMatchObject({
        format: {
          enabled: true,
          keyOrder: true,
          jinjaSpacing: true,
          lineLength: 160,
          applySafeFixes: false,
        },
      });

      const formatHandler = registeredCommands.get(extModule.COMMAND_FORMAT_DOCUMENT);
      expect(formatHandler).toBeDefined();
      await formatHandler?.();

      expect(sendRequestMock).toHaveBeenCalledWith('ansibleLens/formatDocument', {
        uri: 'file:///workspace/site.yml',
        text: '- name: Demo\n  hosts: all\n',
        options: {
          tabSize: 2,
          insertSpaces: true,
        },
      });
      expect(applyEditMock).toHaveBeenCalledTimes(1);
      expect(appliedEdits[0]?.replacements).toEqual([
        {
          uri: 'file:///workspace/site.yml',
          startLine: 0,
          startChar: 0,
          endLine: 2,
          endChar: 0,
          newText: '---\n- name: Demo\n  hosts: all\n',
        },
      ]);

      // Empty edits skip workspace.applyEdit
      sendRequestMock.mockResolvedValueOnce([]);
      await formatHandler?.();
      expect(applyEditMock).toHaveBeenCalledTimes(1);

      // Errors from server are logged cleanly and never thrown
      sendRequestMock.mockRejectedValueOnce(new Error('formatter boom'));
      await expect(formatHandler?.()).resolves.toBeUndefined();
      expect(outputLines.some((line) => line.includes('Failed to format document'))).toBe(true);

      // Missing active editor exits early without sending request
      currentEditor = undefined;
      const callsBeforeNoEditor = sendRequestMock.mock.calls.length;
      await formatHandler?.();
      expect(sendRequestMock.mock.calls.length).toBe(callsBeforeNoEditor);
    } finally {
      await extModule.deactivate();
      vi.doUnmock('vscode');
      vi.doUnmock('vscode-languageclient/node.js');
      vi.resetModules();
    }
  });
});
