import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AnsibleDocumentAst,
  AnsibleProjectConfig,
  IMetadataRegistry,
  LintDiagnostic,
  LintOptions,
  SourceRange,
} from '../../src/contracts/types.js';
import { applySafeAutoFixes, SAFE_AUTOFIX_RULE_IDS } from '../../src/formatter/fixAll.js';
import { applyTextEdits } from '../../src/formatter/minimalDiff.js';
import type * as LinterModule from '../../src/linter/index.js';
import { createDefaultMetadataRegistry } from '../../src/metadata/index.js';
import { OffsetIndex } from '../../src/parser/sourceMap.js';
import { createTestMetadataRegistry } from '../intelligence/testFixtures.js';

const linterHook = vi.hoisted(() => ({
  override: undefined as
    | ((
        ast: AnsibleDocumentAst,
        registry: IMetadataRegistry,
        options?: LintOptions,
      ) => readonly LintDiagnostic[])
    | undefined,
}));

vi.mock('../../src/linter/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof LinterModule>();
  return {
    ...actual,
    lintAnsibleDocument: (
      ast: AnsibleDocumentAst,
      registry: IMetadataRegistry,
      options?: LintOptions,
    ) => {
      if (linterHook.override !== undefined) {
        return linterHook.override(ast, registry, options);
      }
      return actual.lintAnsibleDocument(ast, registry, options);
    },
  };
});

afterEach(() => {
  linterHook.override = undefined;
});

function rangeForSubstring(text: string, needle: string, occurrence = 0): SourceRange {
  const idx = new OffsetIndex(text);
  let from = 0;
  let found = -1;
  for (let i = 0; i <= occurrence; i++) {
    found = text.indexOf(needle, from);
    if (found === -1) {
      throw new Error(`Substring not found: ${needle}`);
    }
    from = found + needle.length;
  }
  return idx.rangeAt(found, found + needle.length);
}

function makeProjectConfig(
  overrides: Partial<NonNullable<AnsibleProjectConfig['ansibleLint']>> = {},
  yamllint?: AnsibleProjectConfig['yamllint'],
): AnsibleProjectConfig {
  return {
    rootDir: '/workspace',
    ansibleLint: {
      skipList: overrides.skipList ?? [],
      warnList: overrides.warnList ?? [],
      enableList: overrides.enableList ?? [],
      writeList: overrides.writeList ?? [],
      writeExcludeList: overrides.writeExcludeList ?? [],
      excludePaths: overrides.excludePaths ?? [],
      ...(overrides.profile !== undefined ? { profile: overrides.profile } : {}),
    },
    ...(yamllint !== undefined ? { yamllint } : {}),
  };
}

describe('SAFE_AUTOFIX_RULE_IDS contract', () => {
  it('contains strictly the 7 semantics-preserving autofix rules and excludes unsafe rules', () => {
    expect(Array.from(SAFE_AUTOFIX_RULE_IDS).sort()).toEqual([
      'fqcn',
      'jinja[spacing]',
      'key-order',
      'name[casing]',
      'no-free-form',
      'no-jinja-when',
      'yaml-truthy',
    ]);
    expect(SAFE_AUTOFIX_RULE_IDS.has('hardcoded-secret')).toBe(false);
    expect(SAFE_AUTOFIX_RULE_IDS.has('package-latest')).toBe(false);
    expect(SAFE_AUTOFIX_RULE_IDS.has('risky-file-permissions')).toBe(false);
    expect(SAFE_AUTOFIX_RULE_IDS.has('no-changed-when')).toBe(false);
    expect(SAFE_AUTOFIX_RULE_IDS.has('var-naming[no-role-prefix]')).toBe(false);
    expect(SAFE_AUTOFIX_RULE_IDS.has('name-missing')).toBe(false);
    expect(SAFE_AUTOFIX_RULE_IDS.has('unknown-module')).toBe(false);
  });
});

describe('applySafeAutoFixes — pre-fix guards', () => {
  const registry = createTestMetadataRegistry();

  it('skips when disabled, empty, template, excluded, non-ansible YAML, or syntax-error', () => {
    const validPlaybook = '---\n- name: Play\n  hosts: all\n';

    expect(
      applySafeAutoFixes('file:///workspace/site.yml', validPlaybook, registry, {
        formatterOptions: { enabled: false },
      }),
    ).toEqual({
      formattedText: validPlaybook,
      edits: [],
      changed: false,
      appliedRules: [],
      passes: 0,
      skippedReason: 'disabled',
    });

    const emptyRes = applySafeAutoFixes('file:///workspace/site.yml', '   \n\t \n', registry);
    expect(emptyRes.skippedReason).toBe('empty');
    expect(emptyRes.changed).toBe(false);
    expect(emptyRes.edits).toEqual([]);
    expect(emptyRes.passes).toBe(0);

    const j2Res = applySafeAutoFixes(
      'file:///workspace/templates/nginx.conf.j2',
      '{{a+b}}',
      registry,
    );
    expect(j2Res.skippedReason).toBe('template');
    expect(j2Res.changed).toBe(false);

    const forcedTemplate = applySafeAutoFixes(
      'file:///workspace/site.yml',
      validPlaybook,
      registry,
      { formatterOptions: { forcedKind: 'template' } },
    );
    expect(forcedTemplate.skippedReason).toBe('template');

    const excludedCfg = makeProjectConfig({ excludePaths: ['vendor/', 'tests/fixtures/*.yml'] });
    const excludedViaFmt = applySafeAutoFixes(
      'file:///workspace/vendor/role/tasks/main.yml',
      '- name: Ping\n  ansible.builtin.ping:\n',
      registry,
      { formatterOptions: { projectConfig: excludedCfg } },
    );
    expect(excludedViaFmt.skippedReason).toBe('excluded');
    expect(excludedViaFmt.changed).toBe(false);

    const excludedViaLint = applySafeAutoFixes(
      'file:///workspace/tests/fixtures/bad.yml',
      '- name: Ping\n  ansible.builtin.ping:\n',
      registry,
      { lintOptions: { projectConfig: excludedCfg } },
    );
    expect(excludedViaLint.skippedReason).toBe('excluded');

    const k8sManifest = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n';
    expect(
      applySafeAutoFixes('file:///workspace/deploy.yml', k8sManifest, registry, {
        formatterOptions: { hasWorkspaceAnsibleCfg: true },
      }).skippedReason,
    ).toBe('non-ansible');

    const genericYaml = 'feature_enabled: yes\n';
    expect(
      applySafeAutoFixes('file:///workspace/config.yml', genericYaml, registry).skippedReason,
    ).toBe('non-ansible');
    expect(
      applySafeAutoFixes('file:///workspace/config.yml', genericYaml, registry, {
        formatterOptions: { forcedKind: 'unknown' },
      }).skippedReason,
    ).toBe('non-ansible');

    const smartCfgRes = applySafeAutoFixes('file:///workspace/config.yml', genericYaml, registry, {
      formatterOptions: { hasWorkspaceAnsibleCfg: true },
    });
    expect(smartCfgRes.skippedReason).toBeUndefined();
    expect(smartCfgRes.changed).toBe(true);
    expect(smartCfgRes.formattedText).toBe('---\nfeature_enabled: true\n');
    expect(smartCfgRes.appliedRules).toContain('yaml-truthy');
  });

  it('skips with syntax-error on invalid YAML and unquoted Jinja msg: {{ x }} regardless of includeFormatting', () => {
    const brokenCases = [
      '- name: "unclosed quote\n  hosts: all\n',
      '- name: Play\n\thosts: all\n',
      '- name: Play\n  vars:\n    bad: { a: 1\n',
      '- name: Play\n  tasks:\n    - name: Unquoted Jinja\n      ansible.builtin.debug:\n        msg: {{ x }}\n',
      '- name: Play\n  tasks:\n    - name: Unquoted Jinja when\n      ansible.builtin.ping:\n      when: {{ foo }}\n',
    ];

    for (const input of brokenCases) {
      for (const includeFormatting of [true, false]) {
        const res = applySafeAutoFixes('file:///workspace/site.yml', input, registry, {
          includeFormatting,
        });
        expect(res.skippedReason).toBe('syntax-error');
        expect(res.changed).toBe(false);
        expect(res.edits).toEqual([]);
        expect(res.formattedText).toBe(input);
        expect(res.passes).toBe(0);
      }
    }
  });
});

describe('applySafeAutoFixes — unsafe rule isolation with real linter', () => {
  it('never modifies unsafe rule violations (hardcoded-secret, package-latest, risky-file-permissions, no-changed-when, var-naming[no-role-prefix], name-missing, unknown-module)', () => {
    const registry = createDefaultMetadataRegistry();

    const unsafePlaybook = [
      '- hosts: all',
      '  become: yes',
      '  tasks:',
      '    - when: "{{flag}}"',
      '      ansible.builtin.apt:',
      '        name: nginx',
      '        state: latest',
      '      name: Install nginx latest',
      '',
      '    - ansible.builtin.user:',
      '        name: deploy',
      '        password: plaintext_password_123',
      '',
      '    - name: File without mode',
      '      ansible.builtin.file:',
      '        path: /tmp/demo',
      '        state: touch',
      '',
      '    - name: File with 0777 mode',
      '      ansible.builtin.copy:',
      '        src: a',
      '        dest: /tmp/a',
      "        mode: '0777'",
      '',
      '    - name: Run shell without changed_when',
      '      ansible.builtin.command: git status',
      '',
      '    - name: Deprecated and unknown',
      '      ansible.builtin.cpy:',
      '        srcc: a',
      '        dest: /tmp/b',
      '',
      '    - name: Undefined var',
      '      ansible.builtin.debug:',
      '        msg: "{{missing_workspace_var}}"',
      '',
    ].join('\n');

    const res = applySafeAutoFixes('file:///workspace/site.yml', unsafePlaybook, registry);
    expect(res.skippedReason).toBeUndefined();
    expect(res.changed).toBe(true);
    expect(applyTextEdits(unsafePlaybook, res.edits)).toBe(res.formattedText);

    // Safe fixes applied:
    expect(res.formattedText).toContain('become: true');
    expect(res.formattedText).toContain('when: "flag"');
    expect(res.formattedText).toContain('msg: "{{ missing_workspace_var }}"');
    expect(res.formattedText.indexOf('name: Install nginx latest')).toBeLessThan(
      res.formattedText.indexOf('ansible.builtin.apt:'),
    );
    expect(res.appliedRules).toEqual(
      expect.arrayContaining(['yaml-truthy', 'jinja[spacing]', 'key-order', 'no-jinja-when']),
    );

    // Unsafe diagnostics MUST remain untouched:
    expect(res.formattedText).toContain('state: latest');
    expect(res.formattedText).toContain('password: plaintext_password_123');
    expect(res.formattedText).not.toContain('no_log:');
    expect(res.formattedText).not.toContain('vault_password');
    expect(res.formattedText).not.toContain("mode: '0644'");
    expect(res.formattedText).toContain("mode: '0777'");
    expect(res.formattedText).not.toContain('changed_when:');
    expect(res.formattedText).toContain('ansible.builtin.command: git status');
    expect(res.formattedText).toContain('ansible.builtin.cpy:');
    expect(res.formattedText).toContain('srcc: a');
    expect(res.formattedText).not.toContain('name: Run user');
    expect(res.formattedText).toContain('{{ missing_workspace_var }}');

    // Re-running is idempotent
    const second = applySafeAutoFixes('file:///workspace/site.yml', res.formattedText, registry);
    expect(second.changed).toBe(false);
    expect(second.edits).toEqual([]);
    expect(second.passes).toBe(1);

    // var-naming[no-role-prefix] in roles/web/defaults/main.yml must NEVER rename variables
    const roleDefaults = '---\nport: 8080\nenabled: yes\n';
    const roleRes = applySafeAutoFixes(
      'file:///workspace/roles/web/defaults/main.yml',
      roleDefaults,
      registry,
    );
    expect(roleRes.formattedText).toBe('---\nport: 8080\nenabled: true\n');
    expect(roleRes.formattedText).not.toContain('web_port');
    expect(roleRes.appliedRules).toEqual(['yaml-truthy']);
  });
});

describe('applySafeAutoFixes — write_list, write_exclude_list, skip_list, ruleOverrides', () => {
  const registry = createTestMetadataRegistry();

  it('respects write_list: [none] by disabling all rule rewrites while still formatting layout when includeFormatting=true', () => {
    const input = [
      '- when: yes',
      '  hosts:   all',
      '  tasks:',
      '    - name:   Echo',
      '      copy:',
      '        src: a',
      '        dest: b',
      '      when: "{{flag}}"',
      '',
    ].join('\n');

    linterHook.override = (ast) => {
      const copyOffset = ast.text.indexOf('copy');
      const idx = new OffsetIndex(ast.text);
      return [
        {
          ruleId: 'fqcn',
          message: 'Use ansible.builtin.copy',
          severity: 'warning',
          range: idx.rangeAt(copyOffset, copyOffset + 4),
          quickFixes: [
            {
              title: 'Expand to ansible.builtin.copy',
              ruleId: 'fqcn',
              isPreferred: true,
              safety: 'safe',
              edits: [
                {
                  range: idx.rangeAt(copyOffset, copyOffset + 4),
                  newText: 'ansible.builtin.copy',
                },
              ],
            },
          ],
        },
      ];
    };

    const projectConfig = makeProjectConfig({ writeList: ['none'] });
    const res = applySafeAutoFixes('file:///workspace/site.yml', input, registry, {
      formatterOptions: { projectConfig },
    });

    expect(res.changed).toBe(true);
    expect(res.formattedText.startsWith('---\n')).toBe(true);
    expect(res.formattedText).toContain('hosts: all');
    // Rule-based rewrites did NOT happen:
    expect(res.formattedText).toContain('copy:');
    expect(res.formattedText).not.toContain('ansible.builtin.copy');
    expect(res.formattedText).toContain('when: yes');
    expect(res.formattedText).toContain('when: "{{flag}}"');
    expect(res.formattedText.indexOf('- when: yes')).toBeLessThan(
      res.formattedText.indexOf('hosts: all'),
    );
    expect(res.appliedRules).toEqual([]);

    const noFmt = applySafeAutoFixes('file:///workspace/site.yml', input, registry, {
      includeFormatting: false,
      formatterOptions: { projectConfig },
    });
    expect(noFmt.changed).toBe(false);
    expect(noFmt.edits).toEqual([]);
  });

  it('respects write_exclude_list and restricted write_list across semantic and formatting rules', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  become: yes',
      '  tasks:',
      '    - when: "{{flag}}"',
      '      copy:',
      '        src: a',
      '        dest: b',
      '      name: Copy file',
      '',
    ].join('\n');

    linterHook.override = (ast) => {
      const idx = new OffsetIndex(ast.text);
      const copyOffset = ast.text.indexOf('copy');
      if (copyOffset === -1 || ast.text.includes('ansible.builtin.copy')) {
        return [];
      }
      return [
        {
          ruleId: 'fqcn',
          message: 'Use ansible.builtin.copy',
          severity: 'warning',
          range: idx.rangeAt(copyOffset, copyOffset + 4),
          quickFixes: [
            {
              title: 'Expand to ansible.builtin.copy',
              ruleId: 'fqcn',
              isPreferred: true,
              safety: 'safe',
              edits: [
                {
                  range: idx.rangeAt(copyOffset, copyOffset + 4),
                  newText: 'ansible.builtin.copy',
                },
              ],
            },
          ],
        },
      ];
    };

    // Restricted write_list: ['fqcn'] -> ONLY fqcn applies; truthy, key-order, jinja[spacing] are disabled
    const onlyFqcn = applySafeAutoFixes('file:///workspace/site.yml', input, registry, {
      lintOptions: { projectConfig: makeProjectConfig({ writeList: ['fqcn'] }) },
    });
    expect(onlyFqcn.formattedText).toContain('ansible.builtin.copy:');
    expect(onlyFqcn.formattedText).toContain('become: yes');
    expect(onlyFqcn.formattedText).toContain('when: "{{flag}}"');
    expect(onlyFqcn.formattedText.indexOf('when: "{{flag}}"')).toBeLessThan(
      onlyFqcn.formattedText.indexOf('name: Copy file'),
    );
    expect(onlyFqcn.appliedRules).toEqual(['fqcn']);

    // write_exclude_list: ['fqcn', 'yaml[truthy]'] -> key-order & jinja[spacing] run, fqcn & truthy skipped
    const excluded = applySafeAutoFixes('file:///workspace/site.yml', input, registry, {
      formatterOptions: {
        projectConfig: makeProjectConfig({ writeExcludeList: ['fqcn', 'yaml[truthy]'] }),
      },
    });
    expect(excluded.formattedText).toContain('\n      copy:\n');
    expect(excluded.formattedText).toContain('become: yes');
    expect(excluded.formattedText).toContain('when: "{{ flag }}"');
    expect(excluded.formattedText.indexOf('name: Copy file')).toBeLessThan(
      excluded.formattedText.indexOf('copy:'),
    );
    expect(excluded.appliedRules).toEqual(expect.arrayContaining(['jinja[spacing]', 'key-order']));
    expect(excluded.appliedRules).not.toContain('fqcn');
    expect(excluded.appliedRules).not.toContain('yaml-truthy');

    // ruleOverrides & skipList disable rules as well
    const overridden = applySafeAutoFixes('file:///workspace/site.yml', input, registry, {
      lintOptions: {
        ruleOverrides: { 'yaml-truthy': 'off', 'key-order': 'off' },
        projectConfig: makeProjectConfig({ skipList: ['fqcn'] }),
      },
    });
    expect(overridden.formattedText).toContain('\n      copy:\n');
    expect(overridden.formattedText).toContain('become: yes');
    expect(overridden.formattedText).toContain('when: "{{ flag }}"');
    expect(overridden.appliedRules).toEqual(['jinja[spacing]']);
  });
});

describe('applySafeAutoFixes — pragma suppressions (# fmt, # prettier-ignore, # noqa)', () => {
  const registry = createTestMetadataRegistry();

  it('honors # fmt: off..on, # fmt: skip, # prettier-ignore, and # noqa in both semantic and formatting passes', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  tasks:',
      '    # fmt: off',
      '    - name: Inside fmt off',
      '      copy:',
      '        src: a',
      '        dest: b',
      '      when: yes',
      '    # fmt: on',
      '',
      '    - name: Inline fmt skip',
      '      copy: # fmt: skip',
      '        src: a',
      '        dest: b',
      '',
      '    # prettier-ignore',
      '    - name: Prettier ignored task',
      '      copy:',
      '        src: a',
      '        dest: b',
      '      when: yes',
      '',
      '    - name: Task header noqa # noqa: fqcn[action-core]',
      '      copy:',
      '        src: a',
      '        dest: b',
      '',
      '    - name: Unsuppressed task',
      '      copy:',
      '        src: a',
      '        dest: b',
      '      when: yes',
      '',
    ].join('\n');

    linterHook.override = (ast) => {
      const idx = new OffsetIndex(ast.text);
      const diags: LintDiagnostic[] = [];
      let searchFrom = 0;
      while (true) {
        const pos = ast.text.indexOf('copy:', searchFrom);
        if (pos === -1) {
          break;
        }
        searchFrom = pos + 5;
        const prefix = ast.text.slice(Math.max(0, pos - 16), pos);
        if (prefix.endsWith('ansible.builtin.')) {
          continue;
        }
        const range = idx.rangeAt(pos, pos + 4);
        diags.push({
          ruleId: 'fqcn',
          message: 'Use ansible.builtin.copy',
          severity: 'warning',
          range,
          quickFixes: [
            {
              title: 'Expand to ansible.builtin.copy',
              ruleId: 'fqcn',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range, newText: 'ansible.builtin.copy' }],
            },
          ],
        });
      }
      return diags;
    };

    const res = applySafeAutoFixes('file:///workspace/site.yml', input, registry);
    expect(res.skippedReason).toBeUndefined();
    expect(res.changed).toBe(true);
    expect(applyTextEdits(input, res.edits)).toBe(res.formattedText);

    // Only the unsuppressed task gets ansible.builtin.copy and true; the 4 suppressed tasks stay `copy:`
    const fqcnCount = res.formattedText.match(/ansible\.builtin\.copy:/g)?.length ?? 0;
    expect(fqcnCount).toBe(1);
    expect(res.formattedText).toContain('- name: Unsuppressed task\n      ansible.builtin.copy:');
    expect(res.formattedText).toContain('- name: Inside fmt off\n      copy:');
    expect(res.formattedText).toContain('      when: yes\n    # fmt: on');
    expect(res.formattedText).toContain('      copy: # fmt: skip');
    expect(res.formattedText).toContain('- name: Prettier ignored task\n      copy:');
    expect(res.formattedText).toContain(
      '- name: Task header noqa # noqa: fqcn[action-core]\n      copy:',
    );
  });
});

describe('applySafeAutoFixes — strict safety, multi-pass convergence, overlap handling, and rollback', () => {
  const registry = createTestMetadataRegistry();

  it('rejects safety: undefined and safety: unsafe fixes even when isPreferred=true and selects safety: safe', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  tasks:',
      '    - name: Copy task',
      '      copy:',
      '        src: a',
      '        dest: b',
      '',
    ].join('\n');

    linterHook.override = (ast) => {
      const range = rangeForSubstring(ast.text, 'copy');
      const diags: LintDiagnostic[] = [
        {
          ruleId: 'fqcn',
          message: 'Undefined safety must be skipped',
          severity: 'warning',
          range,
          quickFixes: [
            {
              title: 'No safety tag',
              ruleId: 'fqcn',
              isPreferred: true,
              edits: [{ range, newText: 'ansible.builtin.copy' }],
            },
          ],
        },
        {
          // Even if a rogue diagnostic attaches safety: 'safe' to an unlisted rule, SAFE_AUTOFIX_RULE_IDS blocks it
          ruleId: 'unknown-module',
          message: 'Unlisted rule must never be applied',
          severity: 'error',
          range,
          quickFixes: [
            {
              title: 'Rogue safe tag',
              ruleId: 'unknown-module',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range, newText: 'rogue_mod' }],
            },
          ],
        },
      ];
      if (ast.text.includes('src: a')) {
        const srcRange = rangeForSubstring(ast.text, 'src: a');
        diags.push({
          ruleId: 'no-free-form',
          message: 'Unsafe preferred must be skipped in favor of safe fallback',
          severity: 'warning',
          range: srcRange,
          quickFixes: [
            {
              title: 'Unsafe preferred',
              ruleId: 'no-free-form',
              isPreferred: true,
              safety: 'unsafe',
              edits: [{ range: srcRange, newText: 'src: unsafe' }],
            },
            {
              title: 'Safe fallback',
              ruleId: 'no-free-form',
              safety: 'safe',
              edits: [{ range: srcRange, newText: 'src: safe' }],
            },
          ],
        });
      }
      return diags;
    };

    const res = applySafeAutoFixes('file:///workspace/site.yml', input, registry);
    expect(res.formattedText).toContain('copy:');
    expect(res.formattedText).not.toContain('ansible.builtin.copy');
    expect(res.formattedText).not.toContain('rogue_mod');
    expect(res.formattedText).toContain('src: safe');
    expect(res.appliedRules).toEqual(['no-free-form']);
  });

  it('converges across multiple passes when overlapping edits and block/rescue/always key-order interact', () => {
    const input = [
      '- hosts: all',
      '  tasks:',
      '    - when: "{{cond}}"',
      '      block:',
      '        - copy: src=a dest=b force=yes',
      '          name: copy inside block',
      '      always:',
      '        - debug:',
      '            msg: "{{x+1}}"',
      '          name: always task',
      '      rescue:',
      '        - ping:',
      '          name: rescue task',
      '      name: outer block',
      '',
    ].join('\n');

    linterHook.override = (ast) => {
      const diags: LintDiagnostic[] = [];
      if (ast.text.includes('copy: src=a dest=b force=yes')) {
        // Deliberately emit overlapping edits on pass 0 (`copy` and `copy: src=a dest=b force=yes`)
        const modRange = rangeForSubstring(ast.text, 'copy');
        const fullLine = rangeForSubstring(ast.text, 'copy: src=a dest=b force=yes');
        diags.push(
          {
            ruleId: 'fqcn',
            message: 'Use ansible.builtin.copy',
            severity: 'warning',
            range: modRange,
            quickFixes: [
              {
                title: 'Expand to ansible.builtin.copy',
                ruleId: 'fqcn',
                isPreferred: true,
                safety: 'safe',
                edits: [{ range: modRange, newText: 'ansible.builtin.copy' }],
              },
            ],
          },
          {
            ruleId: 'no-free-form',
            message: 'Use structured params',
            severity: 'warning',
            range: fullLine,
            quickFixes: [
              {
                title: 'Expand free-form',
                ruleId: 'no-free-form',
                isPreferred: true,
                safety: 'safe',
                edits: [
                  {
                    range: fullLine,
                    newText:
                      'copy:\n            src: a\n            dest: b\n            force: yes',
                  },
                ],
              },
            ],
          },
        );
      } else if (ast.text.includes('ansible.builtin.copy: src=a dest=b force=yes')) {
        const freeFormArgs = rangeForSubstring(
          ast.text,
          'ansible.builtin.copy: src=a dest=b force=yes',
        );
        diags.push({
          ruleId: 'no-free-form',
          message: 'Use structured params',
          severity: 'warning',
          range: freeFormArgs,
          quickFixes: [
            {
              title: 'Expand free-form',
              ruleId: 'no-free-form',
              isPreferred: true,
              safety: 'safe',
              edits: [
                {
                  range: freeFormArgs,
                  newText:
                    'ansible.builtin.copy:\n            src: a\n            dest: b\n            force: yes',
                },
              ],
            },
          ],
        });
      }
      if (ast.text.includes('debug:')) {
        const debugRange = rangeForSubstring(ast.text, 'debug');
        if (!ast.text.includes('ansible.builtin.debug:')) {
          diags.push({
            ruleId: 'fqcn',
            message: 'Use ansible.builtin.debug',
            severity: 'warning',
            range: debugRange,
            quickFixes: [
              {
                title: 'Expand to ansible.builtin.debug',
                ruleId: 'fqcn',
                isPreferred: true,
                safety: 'safe',
                edits: [{ range: debugRange, newText: 'ansible.builtin.debug' }],
              },
            ],
          });
        }
      }
      if (ast.text.includes('ping:')) {
        const pingRange = rangeForSubstring(ast.text, 'ping');
        if (!ast.text.includes('ansible.builtin.ping:')) {
          diags.push({
            ruleId: 'fqcn',
            message: 'Use ansible.builtin.ping',
            severity: 'warning',
            range: pingRange,
            quickFixes: [
              {
                title: 'Expand to ansible.builtin.ping',
                ruleId: 'fqcn',
                isPreferred: true,
                safety: 'safe',
                edits: [{ range: pingRange, newText: 'ansible.builtin.ping' }],
              },
            ],
          });
        }
      }
      if (ast.text.includes('name: outer block')) {
        const r = rangeForSubstring(ast.text, 'outer block');
        diags.push({
          ruleId: 'name[casing]',
          message: 'Capitalize name',
          severity: 'warning',
          range: r,
          quickFixes: [
            {
              title: 'Capitalize name',
              ruleId: 'name[casing]',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range: r, newText: 'Outer block' }],
            },
          ],
        });
      }
      if (ast.text.includes('when: "{{ cond }}"') || ast.text.includes('when: "{{cond}}"')) {
        const needle = ast.text.includes('when: "{{ cond }}"') ? '"{{ cond }}"' : '"{{cond}}"';
        const r = rangeForSubstring(ast.text, needle);
        diags.push({
          ruleId: 'no-jinja-when',
          message: 'Remove Jinja delimiters in when',
          severity: 'warning',
          range: r,
          quickFixes: [
            {
              title: 'Remove Jinja delimiters',
              ruleId: 'no-jinja-when',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range: r, newText: 'cond' }],
            },
          ],
        });
      }
      return diags;
    };

    const res = applySafeAutoFixes('file:///workspace/site.yml', input, registry);
    expect(res.skippedReason).toBeUndefined();
    expect(res.changed).toBe(true);
    expect(res.passes).toBe(3); // Pass 0: fqcn + name + when + key-order/jinja, Pass 1: no-free-form + truthy(force: true), Pass 2: converged
    expect(applyTextEdits(input, res.edits)).toBe(res.formattedText);

    expect(res.formattedText).toContain('name: Outer block');
    expect(res.formattedText).toContain('when: cond');
    expect(res.formattedText).toContain(
      'ansible.builtin.copy:\n            src: a\n            dest: b\n            force: true',
    );
    expect(res.formattedText).toContain('ansible.builtin.debug:\n            msg: "{{ x + 1 }}"');
    expect(res.formattedText).toContain('ansible.builtin.ping:');
    expect(res.formattedText.indexOf('block:')).toBeLessThan(res.formattedText.indexOf('rescue:'));
    expect(res.formattedText.indexOf('rescue:')).toBeLessThan(res.formattedText.indexOf('always:'));
    expect(res.appliedRules).toEqual(
      expect.arrayContaining([
        'fqcn',
        'no-free-form',
        'name[casing]',
        'no-jinja-when',
        'yaml-truthy',
        'jinja[spacing]',
        'key-order',
      ]),
    );

    // maxPasses: 1 stops after 1 pass
    const capped = applySafeAutoFixes('file:///workspace/site.yml', input, registry, {
      maxPasses: 1,
    });
    expect(capped.passes).toBe(1);
    expect(capped.changed).toBe(true);
    expect(capped.formattedText).toContain('ansible.builtin.copy: src=a dest=b force=yes');
  });

  it('applies yaml-truthy and jinja[spacing] in Step A when includeFormatting=false without reformatting whitespace', () => {
    const input = '- hosts: all\n  become:   yes\n  vars:\n    x: "{{a+b}}"\n';

    linterHook.override = (ast) => {
      const diags: LintDiagnostic[] = [];
      if (ast.text.includes('yes')) {
        const yesRange = rangeForSubstring(ast.text, 'yes');
        diags.push({
          ruleId: 'yaml-truthy',
          message: 'Use true',
          severity: 'warning',
          range: yesRange,
          quickFixes: [
            {
              title: 'Replace yes with true',
              ruleId: 'yaml-truthy',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range: yesRange, newText: 'true' }],
            },
          ],
        });
      }
      if (ast.text.includes('"{{a+b}}"')) {
        const jinjaRange = rangeForSubstring(ast.text, '"{{a+b}}"');
        diags.push({
          ruleId: 'jinja[spacing]',
          message: 'Fix spacing',
          severity: 'warning',
          range: jinjaRange,
          quickFixes: [
            {
              title: 'Fix Jinja spacing',
              ruleId: 'jinja[spacing]',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range: jinjaRange, newText: '"{{ a + b }}"' }],
            },
          ],
        });
      }
      return diags;
    };

    const res = applySafeAutoFixes('file:///workspace/site.yml', input, registry, {
      includeFormatting: false,
    });
    expect(res.changed).toBe(true);
    // Notice `---` was NOT added and `become:   true` kept its 3 spaces because includeFormatting=false
    expect(res.formattedText).toBe(
      '- hosts: all\n  become:   true\n  vars:\n    x: "{{ a + b }}"\n',
    );
    expect(res.appliedRules).toEqual(['yaml-truthy', 'jinja[spacing]']);
  });

  it('rolls back completely when a hypothetical safe fix breaks YAML syntax or drops a # comment', () => {
    const validWithComment =
      '---\n- name: Play # important comment\n  hosts: all\n  tasks:\n    - ping:\n';

    // Case 1: Comment dropped
    linterHook.override = (ast) => {
      if (!ast.text.includes('Play # important comment')) {
        return [];
      }
      const commentLine = rangeForSubstring(ast.text, 'Play # important comment');
      return [
        {
          ruleId: 'name[casing]',
          message: 'Capitalize',
          severity: 'warning',
          range: commentLine,
          quickFixes: [
            {
              title: 'Overwrite line dropping comment',
              ruleId: 'name[casing]',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range: commentLine, newText: 'Play' }],
            },
          ],
        },
      ];
    };

    const droppedComment = applySafeAutoFixes(
      'file:///workspace/site.yml',
      validWithComment,
      registry,
    );
    expect(droppedComment).toEqual({
      formattedText: validWithComment,
      edits: [],
      changed: false,
      appliedRules: [],
      passes: 0,
    });

    // Case 2: Syntax broken
    linterHook.override = (ast) => {
      if (!ast.text.includes('ping:')) {
        return [];
      }
      const pingRange = rangeForSubstring(ast.text, 'ping:');
      return [
        {
          ruleId: 'fqcn',
          message: 'Broken edit',
          severity: 'warning',
          range: pingRange,
          quickFixes: [
            {
              title: 'Introduce unclosed quote',
              ruleId: 'fqcn',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range: pingRange, newText: '"unclosed' }],
            },
          ],
        },
      ];
    };

    const brokenSyntax = applySafeAutoFixes(
      'file:///workspace/site.yml',
      validWithComment,
      registry,
    );
    expect(brokenSyntax).toEqual({
      formattedText: validWithComment,
      edits: [],
      changed: false,
      appliedRules: [],
      passes: 0,
    });

    // Also verify rollback when includeFormatting=false
    const brokenSyntaxNoFmt = applySafeAutoFixes(
      'file:///workspace/site.yml',
      validWithComment,
      registry,
      { includeFormatting: false },
    );
    expect(brokenSyntaxNoFmt).toEqual({
      formattedText: validWithComment,
      edits: [],
      changed: false,
      appliedRules: [],
      passes: 0,
    });

    // Also verify post-loop rollback when maxPasses=1 and includeFormatting=false breaks syntax
    const brokenSyntaxCapped = applySafeAutoFixes(
      'file:///workspace/site.yml',
      validWithComment,
      registry,
      { includeFormatting: false, maxPasses: 1 },
    );
    expect(brokenSyntaxCapped).toEqual({
      formattedText: validWithComment,
      edits: [],
      changed: false,
      appliedRules: [],
      passes: 0,
    });
  });

  it('handles edge-case QuickFix validation, block-map ignores, forcedKind, write_list=all, and alias overrides', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  vars:',
      '    # prettier-ignore',
      '    ignored_map:',
      '      flag: yes',
      '  tasks:',
      '    # prettier-ignore',
      '    - block:',
      '        - copy:',
      '            src: a',
      '            dest: b',
      '    - name: active task',
      '      ping:',
      '      when: yes',
      '',
    ].join('\n');

    linterHook.override = (ast) => {
      const diags: LintDiagnostic[] = [];
      const idx = new OffsetIndex(ast.text);
      if (ast.text.includes('flag: yes')) {
        const flagRange = rangeForSubstring(ast.text, 'yes');
        diags.push({
          ruleId: 'yaml-truthy',
          message: 'Truthy inside ignored block-map',
          severity: 'warning',
          range: flagRange,
          quickFixes: [
            {
              title: 'Replace yes',
              ruleId: 'yaml-truthy',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range: flagRange, newText: 'true' }],
            },
          ],
        });
      }
      if (ast.text.includes('copy:')) {
        const copyRange = rangeForSubstring(ast.text, 'copy');
        diags.push({
          ruleId: 'fqcn',
          message: 'Copy inside ignored block',
          severity: 'warning',
          range: copyRange,
          quickFixes: [
            {
              title: 'Expand copy',
              ruleId: 'fqcn',
              isPreferred: true,
              safety: 'safe',
              edits: [{ range: copyRange, newText: 'ansible.builtin.copy' }],
            },
          ],
        });
      }
      if (ast.text.includes('ping:')) {
        const pingRange = rangeForSubstring(ast.text, 'ping');
        if (!ast.text.includes('ansible.builtin.ping:')) {
          diags.push({
            ruleId: 'fqcn',
            message: 'Expand ping',
            severity: 'warning',
            range: pingRange,
            quickFixes: [
              {
                title: 'Expand ping',
                ruleId: 'fqcn',
                isPreferred: true,
                safety: 'safe',
                edits: [{ range: pingRange, newText: 'ansible.builtin.ping' }],
              },
            ],
          });
        }
      }
      // Invalid offset edit, no-op edit, and internally overlapping multi-edit are safely ignored
      diags.push(
        {
          ruleId: 'name[casing]',
          message: 'Invalid offset',
          severity: 'warning',
          range: idx.rangeAt(0, 1),
          quickFixes: [
            {
              title: 'Bad offset',
              ruleId: 'name[casing]',
              isPreferred: true,
              safety: 'safe',
              edits: [
                {
                  range: {
                    start: { line: 0, column: 0, offset: 99999 },
                    end: { line: 0, column: 0, offset: 100000 },
                  },
                  newText: 'x',
                },
              ],
            },
          ],
        },
        {
          ruleId: 'name[casing]',
          message: 'No-op edit',
          severity: 'warning',
          range: rangeForSubstring(ast.text, 'active task'),
          quickFixes: [
            {
              title: 'Same text',
              ruleId: 'name[casing]',
              isPreferred: true,
              safety: 'safe',
              edits: [
                { range: rangeForSubstring(ast.text, 'active task'), newText: 'active task' },
              ],
            },
          ],
        },
        {
          ruleId: 'no-free-form',
          message: 'Conflicting internal edits',
          severity: 'warning',
          range: rangeForSubstring(ast.text, 'active task'),
          quickFixes: [
            {
              title: 'Overlapping internal edits',
              ruleId: 'no-free-form',
              isPreferred: true,
              safety: 'safe',
              edits: [
                { range: rangeForSubstring(ast.text, 'active task'), newText: 'a' },
                { range: rangeForSubstring(ast.text, 'active'), newText: 'b' },
              ],
            },
          ],
        },
      );
      return diags;
    };

    const projectConfig = makeProjectConfig({
      writeList: ['all'],
      skipList: ['jinja[spacing]', 'key-order'],
    });
    const res = applySafeAutoFixes('file:///workspace/custom.yml', input, registry, {
      formatterOptions: { forcedKind: 'playbook', projectConfig },
      lintOptions: {
        knownVariables: new Set(['my_var']),
        extraVars: ['extra_v'],
        lineLength: 120,
        ruleOverrides: { 'yaml[truthy]': 'off' },
      },
      includeFormatting: false,
    });

    expect(res.changed).toBe(true);
    expect(res.formattedText).toContain('ansible.builtin.ping:');
    // Ignored map, ignored block, and overridden yaml[truthy] were untouched
    expect(res.formattedText).toContain('flag: yes');
    expect(res.formattedText).toContain('\n        - copy:\n');
    expect(res.formattedText).toContain('when: yes');
    expect(res.appliedRules).toEqual(['fqcn']);

    // Generic YAML forced as 'tasks' activates without skipping
    linterHook.override = undefined;
    const forcedTasks = applySafeAutoFixes(
      'file:///workspace/generic.yml',
      'flag: yes\n',
      registry,
      { formatterOptions: { forcedKind: 'tasks' }, lintOptions: { ruleOverrides: {} } },
    );
    expect(forcedTasks.skippedReason).toBeUndefined();
    expect(forcedTasks.formattedText).toBe('---\nflag: true\n');
  });

  it('converges all 7 safe rules cleanly in one applySafeAutoFixes call with zero dropped comments', () => {
    linterHook.override = undefined;
    const registry = createDefaultMetadataRegistry();
    const messy = [
      '# header comment',
      '- hosts:   all',
      '  gather_facts: no',
      '  name: configure web stack',
      '  vars:',
      '    port: 8080',
      '  tasks:',
      '    - debug: msg="{{port}}"',
      '      when: "{{ enable_debug }}"',
      '      name: show configured port # keep inline',
      '    - when: yes',
      '      file: path=/tmp/demo state=directory mode=0755',
      '      name: ensure temp dir',
      '',
    ].join('\n');

    const first = applySafeAutoFixes('file:///workspace/playbook.yml', messy, registry);
    expect(first.skippedReason).toBeUndefined();
    expect(first.changed).toBe(true);
    expect(applyTextEdits(messy, first.edits)).toBe(first.formattedText);
    expect(first.appliedRules).toEqual(
      expect.arrayContaining([
        'fqcn',
        'no-free-form',
        'jinja[spacing]',
        'yaml-truthy',
        'key-order',
        'name[casing]',
        'no-jinja-when',
      ]),
    );
    expect(first.formattedText).toContain('# header comment');
    expect(first.formattedText).toContain('# keep inline');
    expect(first.formattedText).toContain('- name: Configure web stack');
    expect(first.formattedText).toContain('gather_facts: false');
    expect(first.formattedText).toContain('- name: Show configured port # keep inline');
    expect(first.formattedText).toContain('ansible.builtin.debug:');
    expect(first.formattedText).toContain('msg: "{{ port }}"');
    expect(first.formattedText).toContain('when: "enable_debug"');
    expect(first.formattedText).toContain('- name: Ensure temp dir');
    expect(first.formattedText).toContain('ansible.builtin.file:');
    expect(first.formattedText).toContain('mode: "0755"');

    const second = applySafeAutoFixes(
      'file:///workspace/playbook.yml',
      first.formattedText,
      registry,
    );
    expect(second.changed).toBe(false);
    expect(second.edits).toEqual([]);
  });
});
