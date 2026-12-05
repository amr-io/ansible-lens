import { describe, expect, it } from 'vitest';
import type {
  AnsibleProjectConfig,
  FormatterOptions,
  IWorkspaceFs,
} from '../../src/contracts/types.js';
import {
  discoverProjectConfig,
  isPathExcludedByConfig,
  parseAnsibleLintConfig,
  parseYamllintConfig,
  resolveFormatterOptions,
} from '../../src/config/index.js';

function createMemoryFs(
  files: Record<string, string>,
  options?: {
    readonly throwOnRead?: ReadonlySet<string>;
    readonly throwOnExists?: ReadonlySet<string>;
  },
): IWorkspaceFs {
  const fileMap = new Map<string, string>(
    Object.entries(files).map(([k, v]) => [k.replaceAll('\\', '/'), v]),
  );

  return {
    exists(filePath: string): boolean {
      const normalized = filePath.replaceAll('\\', '/');
      if (options?.throwOnExists?.has(normalized)) {
        throw new Error(`EACCES: cannot stat ${normalized}`);
      }
      if (fileMap.has(normalized)) {
        return true;
      }
      const prefix = normalized.endsWith('/') ? normalized : `${normalized}/`;
      for (const key of fileMap.keys()) {
        if (key.startsWith(prefix)) {
          return true;
        }
      }
      return false;
    },
    readFile(filePath: string): string | undefined {
      const normalized = filePath.replaceAll('\\', '/');
      if (options?.throwOnRead?.has(normalized)) {
        throw new Error(`EACCES: permission denied reading ${normalized}`);
      }
      return fileMap.get(normalized);
    },
    listFiles(dirPath: string): readonly string[] {
      const normalized = dirPath.replaceAll('\\', '/').replace(/\/+$/, '');
      const prefix = `${normalized}/`;
      const results: string[] = [];
      for (const key of fileMap.keys()) {
        if (key.startsWith(prefix)) {
          results.push(key);
        }
      }
      return results;
    },
  };
}

describe('parseAnsibleLintConfig', () => {
  it('returns empty arrays and omits optional undefined properties on empty YAML', () => {
    const empty = parseAnsibleLintConfig('');
    expect(empty).toEqual({
      skipList: [],
      warnList: [],
      enableList: [],
      writeList: [],
      writeExcludeList: [],
      excludePaths: [],
    });
    expect('configPath' in empty).toBe(false);
    expect('profile' in empty).toBe(false);
    expect('varNamingPattern' in empty).toBe(false);
    expect('taskNamePrefix' in empty).toBe(false);
    expect('extraVars' in empty).toBe(false);

    const commentsOnly = parseAnsibleLintConfig('# comment only\n---\n');
    expect(commentsOnly.skipList).toEqual([]);
    expect('profile' in commentsOnly).toBe(false);
  });

  it('maps ansible-lint profiles and extracts lists, patterns, and extra_vars', () => {
    expect(parseAnsibleLintConfig('profile: min').profile).toBe('minimal');
    expect(parseAnsibleLintConfig('profile: basic').profile).toBe('basic');
    expect(parseAnsibleLintConfig('profile: moderate').profile).toBe('moderate');
    expect(parseAnsibleLintConfig('profile: safety').profile).toBe('moderate');
    expect(parseAnsibleLintConfig('profile: shared').profile).toBe('moderate');
    expect(parseAnsibleLintConfig('profile: production').profile).toBe('production');
    expect('profile' in parseAnsibleLintConfig('profile: null')).toBe(false);
    expect('profile' in parseAnsibleLintConfig('profile: unknown-tier')).toBe(false);

    const yamlText = [
      '---',
      'profile: production',
      'skip_list:',
      '  - yaml[truthy]',
      '  - fqcn[deep]',
      '  - 42',
      'warn_list:',
      '  - experimental',
      'enable_list:',
      '  - no-same-owner',
      'write_list:',
      '  - all',
      'write_exclude_list:',
      '  - key-order',
      'exclude_paths:',
      '  - .cache/',
      '  - tests/fixtures/',
      'var_naming_pattern: "^[a-z_][a-z0-9_]*$"',
      'task_name_prefix: "{stem} | "',
      'extra_vars:',
      '  env: prod',
      '  retries: 3',
    ].join('\n');

    const parsed = parseAnsibleLintConfig(yamlText, '/repo/.ansible-lint');
    expect(parsed).toEqual({
      configPath: '/repo/.ansible-lint',
      profile: 'production',
      skipList: ['yaml[truthy]', 'fqcn[deep]'],
      warnList: ['experimental'],
      enableList: ['no-same-owner'],
      writeList: ['all'],
      writeExcludeList: ['key-order'],
      excludePaths: ['.cache/', 'tests/fixtures/'],
      varNamingPattern: '^[a-z_][a-z0-9_]*$',
      taskNamePrefix: '{stem} | ',
      extraVars: {
        env: 'prod',
        retries: 3,
      },
    });
  });

  it('never throws on malformed or non-mapping YAML and degrades gracefully', () => {
    const malformedInputs = [
      ':::{not: [valid',
      'profile: basic\nskip_list: [unclosed',
      '- item1\n- item2\n',
      '"just a scalar string"',
      'extra_vars: [not, a, map]\nvar_naming_pattern: 123\nskip_list: nope\n',
      'profile: *missing_anchor\n',
    ];

    for (const input of malformedInputs) {
      expect(() => parseAnsibleLintConfig(input)).not.toThrow();
      const res = parseAnsibleLintConfig(input);
      expect(Array.isArray(res.skipList)).toBe(true);
      expect(Array.isArray(res.excludePaths)).toBe(true);
    }

    const partialRecovery = parseAnsibleLintConfig(
      'profile: basic\nskip_list:\n  - yaml[comments]\nbroken: [unclosed\n',
    );
    expect(partialRecovery.profile).toBe('basic');
    expect(partialRecovery.skipList).toEqual(['yaml[comments]']);
  });
});

describe('parseYamllintConfig', () => {
  it('returns empty object with zero undefined properties for empty or non-rule configs', () => {
    const empty = parseYamllintConfig('');
    expect(empty).toEqual({});
    expect(Object.keys(empty)).toEqual([]);

    const noRules = parseYamllintConfig('extends: default\n');
    expect(noRules).toEqual({});
    expect(Object.keys(noRules)).toEqual([]);
  });

  it('parses rule disable/enable flags and all supported rule option objects', () => {
    const yamlText = [
      'extends: default',
      'rules:',
      '  line-length:',
      '    max: 120',
      '    level: warning',
      '  indentation:',
      '    spaces: 4',
      '    indent-sequences: false',
      '  truthy:',
      '    allowed-values:',
      '      - "true"',
      '      - "false"',
      '      - "yes"',
      '    check-keys: false',
      '  document-start:',
      '    present: false',
      '  comments:',
      '    min-spaces-from-content: 2',
      '    require-starting-space: false',
      '  empty-lines:',
      '    max: 2',
      '    max-end: 1',
      '  braces:',
      '    min-spaces-inside: 0',
      '    max-spaces-inside: 1',
      '  brackets:',
      '    min-spaces-inside: 1',
      '    max-spaces-inside: 1',
    ].join('\n');

    const parsed = parseYamllintConfig(yamlText, '/repo/.yamllint');
    expect(parsed).toEqual({
      configPath: '/repo/.yamllint',
      lineLengthMax: 120,
      indentSpaces: 4,
      indentSequences: false,
      truthyAllowedValues: ['true', 'false', 'yes'],
      truthyCheckKeys: false,
      documentStartPresent: false,
      commentsMinSpacesFromContent: 2,
      commentsRequireStartingSpace: false,
      emptyLinesMax: 2,
      emptyLinesMaxEnd: 1,
      bracesMinSpacesInside: 0,
      bracesMaxSpacesInside: 1,
      bracketsMinSpacesInside: 1,
      bracketsMaxSpacesInside: 1,
    });
  });

  it('supports disable/false and enable/true shorthands and indent-sequences variants', () => {
    const disabled = parseYamllintConfig(
      [
        'rules:',
        '  line-length: disable',
        '  truthy: false',
        '  document-start: disable',
        '  comments: false',
        '  indentation:',
        '    spaces: consistent',
        '    indent-sequences: whatever',
      ].join('\n'),
    );
    expect(disabled).toEqual({
      lineLengthDisabled: true,
      truthyDisabled: true,
      documentStartDisabled: true,
      commentsDisabled: true,
      indentSequences: 'whatever',
    });
    expect('indentSpaces' in disabled).toBe(false);

    const enabled = parseYamllintConfig(
      [
        'rules:',
        '  line-length: enable',
        '  truthy: true',
        '  document-start: true',
        '  comments: enable',
        '  indentation:',
        '    spaces: -2',
        '    indent-sequences: consistent',
      ].join('\n'),
    );
    expect(enabled).toEqual({
      lineLengthDisabled: false,
      truthyDisabled: false,
      documentStartDisabled: false,
      commentsDisabled: false,
      indentSequences: 'consistent',
    });
    expect('indentSpaces' in enabled).toBe(false);
  });

  it('handles unquoted booleans in truthy.allowed-values and malformed YAML gracefully', () => {
    const unquotedTruthy = parseYamllintConfig(
      'rules:\n  truthy:\n    allowed-values: [true, false, yes, no]\n',
    );
    expect(unquotedTruthy.truthyAllowedValues).toEqual(['true', 'false', 'yes', 'no']);

    for (const bad of [':::bad[', '- list', 'rules: "str"', 'rules:\n  line-length: null\n']) {
      expect(() => parseYamllintConfig(bad)).not.toThrow();
    }
  });
});

describe('discoverProjectConfig', () => {
  it('respects exact priority order for .ansible-lint and .yamllint within the same directory', () => {
    const fsAll = createMemoryFs({
      '/repo/.ansible-lint': 'profile: production\n',
      '/repo/.ansible-lint.yml': 'profile: basic\n',
      '/repo/.ansible-lint.yaml': 'profile: min\n',
      '/repo/.config/ansible-lint.yml': 'profile: moderate\n',
      '/repo/.config/ansible-lint.yaml': 'profile: safety\n',
      '/repo/.yamllint': 'rules:\n  line-length:\n    max: 100\n',
      '/repo/.yamllint.yml': 'rules:\n  line-length:\n    max: 120\n',
      '/repo/.yamllint.yaml': 'rules:\n  line-length:\n    max: 140\n',
    });

    const cfg1 = discoverProjectConfig('/repo/playbooks/site.yml', '/repo', fsAll);
    expect(cfg1.rootDir).toBe('/repo');
    expect(cfg1.ansibleLint?.configPath).toBe('/repo/.ansible-lint');
    expect(cfg1.ansibleLint?.profile).toBe('production');
    expect(cfg1.yamllint?.configPath).toBe('/repo/.yamllint');
    expect(cfg1.yamllint?.lineLengthMax).toBe(100);

    const fsConfigDir = createMemoryFs({
      '/repo/.config/ansible-lint.yml': 'profile: moderate\nexclude_paths:\n  - tests/\n',
      '/repo/.config/ansible-lint.yaml': 'profile: basic\n',
      '/repo/.yamllint.yml': 'rules:\n  line-length:\n    max: 120\n',
      '/repo/.yamllint.yaml': 'rules:\n  line-length:\n    max: 140\n',
    });

    const cfg2 = discoverProjectConfig('/repo/roles/web/tasks/main.yml', '/repo', fsConfigDir);
    expect(cfg2.rootDir).toBe('/repo');
    expect(cfg2.ansibleLint?.configPath).toBe('/repo/.config/ansible-lint.yml');
    expect(cfg2.ansibleLint?.profile).toBe('moderate');
    expect(cfg2.yamllint?.configPath).toBe('/repo/.yamllint.yml');
    expect(cfg2.yamllint?.lineLengthMax).toBe(120);
  });

  it('discovers closest .ansible-lint and .yamllint independently and derives rootDir properly', () => {
    const fs1 = createMemoryFs({
      '/repo/.yamllint': 'rules:\n  indentation:\n    spaces: 4\n',
      '/repo/sub/.ansible-lint': 'profile: basic\n',
    });

    const cfg1 = discoverProjectConfig('/repo/sub/tasks/main.yml', '/repo', fs1);
    expect(cfg1.rootDir).toBe('/repo/sub');
    expect(cfg1.ansibleLint?.configPath).toBe('/repo/sub/.ansible-lint');
    expect(cfg1.yamllint?.configPath).toBe('/repo/.yamllint');

    const fs2 = createMemoryFs({
      '/repo/.ansible-lint': 'profile: production\n',
      '/repo/sub/.yamllint.yaml': 'rules:\n  line-length: disable\n',
    });

    const cfg2 = discoverProjectConfig('/repo/sub/tasks/main.yml', '/repo', fs2);
    expect(cfg2.rootDir).toBe('/repo');
    expect(cfg2.ansibleLint?.configPath).toBe('/repo/.ansible-lint');
    expect(cfg2.yamllint?.configPath).toBe('/repo/sub/.yamllint.yaml');

    const fsOnlyYaml = createMemoryFs({
      '/repo/sub/.yamllint': 'rules:\n  line-length:\n    max: 90\n',
    });
    const cfg3 = discoverProjectConfig('/repo/sub/tasks/main.yml', '/repo', fsOnlyYaml);
    expect(cfg3.rootDir).toBe('/repo/sub');
    expect(cfg3.ansibleLint).toBeUndefined();
    expect(cfg3.yamllint?.lineLengthMax).toBe(90);

    const emptyFs = createMemoryFs({});
    const cfg4 = discoverProjectConfig('/repo/sub/tasks/main.yml', '/repo', emptyFs);
    expect(cfg4.rootDir).toBe('/repo');

    const cfgNoWs = discoverProjectConfig('/standalone/sub/site.yml', undefined, emptyFs);
    expect(cfgNoWs.rootDir).toBe('/standalone/sub');
  });

  it('stops at workspaceRoot (inclusive) and limits undefined workspaceRoot walk to 12 parent dirs', () => {
    const fsAboveWs = createMemoryFs({
      '/.ansible-lint': 'profile: min\n',
      '/parent/.yamllint': 'rules:\n  line-length:\n    max: 80\n',
      '/parent/ws/.ansible-lint': 'profile: production\n',
    });

    const inWs = discoverProjectConfig('/parent/ws/a/b/site.yml', '/parent/ws', fsAboveWs);
    expect(inWs.ansibleLint?.profile).toBe('production');
    expect(inWs.yamllint).toBeUndefined();

    // Deep path > 12 inside workspaceRoot still reaches workspaceRoot
    const deepInWs = '/parent/ws/d1/d2/d3/d4/d5/d6/d7/d8/d9/d10/d11/d12/d13/d14/site.yml';
    const cfgDeep = discoverProjectConfig(deepInWs, '/parent/ws', fsAboveWs);
    expect(cfgDeep.ansibleLint?.profile).toBe('production');

    // Without workspaceRoot: config 12 parent dirs up IS reached; config 13 parent dirs up is NOT
    const fsDeepRoot = createMemoryFs({
      '/root/.ansible-lint': 'profile: basic\n',
      '/root/1/2/3/4/5/6/7/8/9/10/11/12/site.yml': '',
      '/root/1/2/3/4/5/6/7/8/9/10/11/12/13/site.yml': '',
    });
    const atLimit = discoverProjectConfig(
      '/root/1/2/3/4/5/6/7/8/9/10/11/12/site.yml',
      undefined,
      fsDeepRoot,
    );
    expect(atLimit.ansibleLint?.profile).toBe('basic');

    const beyondLimit = discoverProjectConfig(
      '/root/1/2/3/4/5/6/7/8/9/10/11/12/13/site.yml',
      undefined,
      fsDeepRoot,
    );
    expect(beyondLimit.ansibleLint).toBeUndefined();
  });

  it('normalizes file:/// URIs, encoded Windows URIs, and Windows backslash paths', () => {
    const fsWin = createMemoryFs({
      'c:/repo/.ansible-lint': 'profile: moderate\n',
      'c:/repo/sub/.yamllint': 'rules:\n  line-length:\n    max: 110\n',
    });

    const fromBackslash = discoverProjectConfig(
      'C:\\repo\\sub\\tasks\\main.yml',
      'C:\\repo',
      fsWin,
    );
    expect(fromBackslash.rootDir).toBe('c:/repo');
    expect(fromBackslash.ansibleLint?.profile).toBe('moderate');
    expect(fromBackslash.yamllint?.lineLengthMax).toBe(110);

    const fromEncodedUri = discoverProjectConfig(
      'file:///c%3A/repo/sub/tasks/main.yml',
      'file:///C:/repo/',
      fsWin,
    );
    expect(fromEncodedUri.rootDir).toBe('c:/repo');
    expect(fromEncodedUri.ansibleLint?.profile).toBe('moderate');
    expect(fromEncodedUri.yamllint?.lineLengthMax).toBe(110);
  });

  it('degrades gracefully when fs.readFile or fs.exists throws or returns undefined', () => {
    const fsThrow = createMemoryFs(
      {
        '/repo/.ansible-lint': 'profile: production\n',
        '/repo/.yamllint': 'rules:\n  line-length:\n    max: 100\n',
      },
      {
        throwOnRead: new Set(['/repo/.ansible-lint']),
        throwOnExists: new Set(['/repo/.yamllint']),
      },
    );

    const cfg = discoverProjectConfig('/repo/site.yml', '/repo', fsThrow);
    expect(cfg.rootDir).toBe('/repo');
    expect(cfg.ansibleLint).toBeUndefined();
    expect(cfg.yamllint).toBeUndefined();

    const fsUndefinedRead: IWorkspaceFs = {
      exists: () => true,
      readFile: () => undefined,
      listFiles: () => [],
    };
    const cfgUndef = discoverProjectConfig('/repo/site.yml', '/repo', fsUndefinedRead);
    expect(cfgUndef.rootDir).toBe('/repo');
    expect(cfgUndef.ansibleLint).toBeUndefined();
    expect(cfgUndef.yamllint).toBeUndefined();
  });
});

describe('isPathExcludedByConfig', () => {
  const makeConfig = (
    excludePaths: readonly string[],
    rootDir = '/repo',
  ): AnsibleProjectConfig => ({
    rootDir,
    ansibleLint: {
      skipList: [],
      warnList: [],
      enableList: [],
      writeList: [],
      writeExcludeList: [],
      excludePaths,
    },
  });

  it('returns false when excludePaths or ansibleLint is absent', () => {
    expect(isPathExcludedByConfig('/repo/site.yml', { rootDir: '/repo' })).toBe(false);
    expect(isPathExcludedByConfig('/repo/site.yml', makeConfig([]))).toBe(false);
  });

  it('supports trailing slash directory prefixes without prefix-boundary false positives', () => {
    const cfg = makeConfig(['.cache/', 'tests/fixtures/']);

    expect(isPathExcludedByConfig('/repo/.cache/roles/a.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/sub/.cache/a.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/.cache-old/a.yml', cfg)).toBe(false);

    expect(isPathExcludedByConfig('/repo/tests/fixtures/bad.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/tests/fixtures/deep/bad.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/tests/fixtures_old/bad.yml', cfg)).toBe(false);
    expect(isPathExcludedByConfig('/repo/other/tests/fixtures/bad.yml', cfg)).toBe(false);
  });

  it('supports bare directory/file names and root-anchored paths', () => {
    const cfg = makeConfig(['molecule', 'roles/legacy', 'ignored.yml', './root-only.yml']);

    expect(isPathExcludedByConfig('/repo/molecule/default/converge.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/roles/web/molecule/default/converge.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/molecule2/default/converge.yml', cfg)).toBe(false);

    expect(isPathExcludedByConfig('/repo/roles/legacy/tasks/main.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/other/roles/legacy/tasks/main.yml', cfg)).toBe(false);

    expect(isPathExcludedByConfig('/repo/ignored.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/sub/ignored.yml', cfg)).toBe(true);

    expect(isPathExcludedByConfig('/repo/root-only.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/sub/root-only.yml', cfg)).toBe(false);
  });

  it('supports * and ** glob patterns without polynomial backtracking', () => {
    const cfg = makeConfig([
      '*.vault.yml',
      'playbooks/*.yml',
      'roles/*/tests/**',
      'generated/**/*.yaml',
    ]);

    expect(isPathExcludedByConfig('/repo/secrets.vault.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/group_vars/prod.vault.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/group_vars/prod.yml', cfg)).toBe(false);

    expect(isPathExcludedByConfig('/repo/playbooks/site.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/playbooks/nested/site.yml', cfg)).toBe(false);

    expect(isPathExcludedByConfig('/repo/roles/web/tests/verify.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/roles/web/tests/sub/verify.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/roles/web/tasks/main.yml', cfg)).toBe(false);

    expect(isPathExcludedByConfig('/repo/generated/site.yaml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/generated/a/b/c/site.yaml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('/repo/generated/a/b/site.yml', cfg)).toBe(false);

    // Adversarial wildcard stress test (ReDoS-immune linear/polynomial-safe execution)
    const stressCfg = makeConfig(['a*a*a*a*a*a*a*a*a*a*b', '**/a/**/b/**/c/**/d']);
    const start = performance.now();
    expect(isPathExcludedByConfig(`/repo/${'a'.repeat(80)}c`, stressCfg)).toBe(false);
    expect(isPathExcludedByConfig('/repo/x/a/y/a/b/z/b/c/w/e', stressCfg)).toBe(false);
    expect(performance.now() - start).toBeLessThan(50);
  });

  it('normalizes Windows paths and file URIs and ignores files outside rootDir', () => {
    const cfg = makeConfig(['tests/fixtures/'], 'C:\\repo');

    expect(isPathExcludedByConfig('file:///C:/repo/tests/fixtures/bad.yml', cfg)).toBe(true);
    expect(isPathExcludedByConfig('c:\\repo\\playbooks\\site.yml', cfg)).toBe(false);
    expect(isPathExcludedByConfig('D:/other/tests/fixtures/bad.yml', cfg)).toBe(false);
  });
});

describe('resolveFormatterOptions', () => {
  it('returns documented base defaults when neither projectConfig nor userSettings is given', () => {
    const resolved = resolveFormatterOptions(undefined);
    expect(resolved).toEqual({
      indentSize: 2,
      indentSequences: true,
      documentStart: true,
      keyOrder: true,
      jinjaSpacing: true,
      truthy: true,
      truthyAllowedValues: ['true', 'false'],
      commentsRequireSpace: true,
      commentsMinSpacesFromContent: 1,
      bracesSpacesInside: 1,
      bracketsSpacesInside: 0,
      emptyLinesMax: 1,
      lineLength: 160,
    });
    expect('enabled' in resolved).toBe(false);
    expect('projectConfig' in resolved).toBe(false);
    expect('forcedKind' in resolved).toBe(false);
  });

  it('applies userSettings as fallbacks and preserves control fields', () => {
    const userSettings: Partial<FormatterOptions> = {
      enabled: false,
      indentSize: 4,
      keyOrder: false,
      hasWorkspaceAnsibleCfg: true,
      forcedKind: 'tasks',
      range: {
        start: { line: 0, column: 0, offset: 0 },
        end: { line: 2, column: 0, offset: 20 },
      },
    };

    const resolved = resolveFormatterOptions(undefined, userSettings);
    expect(resolved.enabled).toBe(false);
    expect(resolved.indentSize).toBe(4);
    expect(resolved.keyOrder).toBe(false);
    expect(resolved.hasWorkspaceAnsibleCfg).toBe(true);
    expect(resolved.forcedKind).toBe('tasks');
    expect(resolved.range).toEqual(userSettings.range);
    expect(resolved.lineLength).toBe(160);
  });

  it('applies .yamllint overrides over userSettings fallbacks', () => {
    const projectConfig: AnsibleProjectConfig = {
      rootDir: '/repo',
      yamllint: {
        lineLengthMax: 120,
        indentSpaces: 4,
        indentSequences: false,
        truthyDisabled: true,
        truthyAllowedValues: ['true', 'false', 'yes', 'no'],
        documentStartPresent: false,
        commentsRequireStartingSpace: false,
        commentsMinSpacesFromContent: 2,
        emptyLinesMax: 2,
        bracesMaxSpacesInside: 0,
        bracketsMaxSpacesInside: 1,
      },
    };

    const resolved = resolveFormatterOptions(projectConfig, {
      indentSize: 2,
      lineLength: 160,
      documentStart: true,
      bracesSpacesInside: 1,
      bracketsSpacesInside: 0,
    });

    expect(resolved.lineLength).toBe(120);
    expect(resolved.indentSize).toBe(4);
    expect(resolved.indentSequences).toBe(false);
    expect(resolved.truthy).toBe(false);
    expect(resolved.truthyAllowedValues).toEqual(['true', 'false', 'yes', 'no']);
    expect(resolved.documentStart).toBe(false);
    expect(resolved.commentsRequireSpace).toBe(false);
    expect(resolved.commentsMinSpacesFromContent).toBe(2);
    expect(resolved.emptyLinesMax).toBe(2);
    expect(resolved.bracesSpacesInside).toBe(0);
    expect(resolved.bracketsSpacesInside).toBe(1);
    expect(resolved.projectConfig).toBe(projectConfig);
  });

  it('handles lineLengthDisabled, indentSequences consistent/whatever, documentStartDisabled, and braces clamping', () => {
    const cfg: AnsibleProjectConfig = {
      rootDir: '/repo',
      yamllint: {
        lineLengthDisabled: true,
        indentSequences: 'consistent',
        documentStartDisabled: true,
        commentsDisabled: true,
        bracesMaxSpacesInside: 2,
      },
    };

    const resolved = resolveFormatterOptions(cfg);
    expect(resolved.lineLength).toBe(0);
    expect(resolved.indentSequences).toBe(true);
    expect(resolved.documentStart).toBe(false);
    expect(resolved.commentsRequireSpace).toBe(false);
    expect(resolved.bracesSpacesInside).toBe(1);

    const whateverCfg: AnsibleProjectConfig = {
      rootDir: '/repo',
      yamllint: {
        indentSequences: 'whatever',
        documentStartDisabled: false,
      },
    };
    const resolved2 = resolveFormatterOptions(whateverCfg, { documentStart: false });
    expect(resolved2.indentSequences).toBe(true);
    expect(resolved2.documentStart).toBe(true);
  });

  it('applies .ansible-lint skipList overrides matching upstream #5177 and rule toggles', () => {
    const skipAllYaml: AnsibleProjectConfig = {
      rootDir: '/repo',
      ansibleLint: {
        skipList: ['yaml', 'key-order', 'jinja'],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: [],
      },
    };
    const r1 = resolveFormatterOptions(skipAllYaml);
    expect(r1.commentsRequireSpace).toBe(false);
    expect(r1.truthy).toBe(false);
    expect(r1.documentStart).toBe(false);
    expect(r1.keyOrder).toBe(false);
    expect(r1.jinjaSpacing).toBe(false);

    const skipSubrules: AnsibleProjectConfig = {
      rootDir: '/repo',
      yamllint: {
        commentsRequireStartingSpace: true,
        documentStartPresent: true,
        truthyDisabled: false,
      },
      ansibleLint: {
        skipList: [
          'yaml[comments]',
          'yaml[truthy]',
          'yaml[document-start]',
          'key-order[task]',
          'key-order[play]',
          'jinja[spacing]',
        ],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: [],
      },
    };
    const r2 = resolveFormatterOptions(skipSubrules);
    expect(r2.commentsRequireSpace).toBe(false);
    expect(r2.truthy).toBe(false);
    expect(r2.documentStart).toBe(false);
    expect(r2.keyOrder).toBe(false);
    expect(r2.jinjaSpacing).toBe(false);

    // Skipping only key-order[task] does not disable keyOrder completely
    const partialKeyOrder: AnsibleProjectConfig = {
      rootDir: '/repo',
      ansibleLint: {
        skipList: ['key-order[task]'],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: [],
      },
    };
    expect(resolveFormatterOptions(partialKeyOrder).keyOrder).toBe(true);
  });

  it('handles commentsDisabled false, truthyDisabled false, min-spaces-inside, bracketsMaxSpacesInside 0, and userSettings.projectConfig', () => {
    const cfg: AnsibleProjectConfig = {
      rootDir: '/repo',
      yamllint: {
        commentsDisabled: false,
        truthyDisabled: false,
        bracesMinSpacesInside: 1,
        bracketsMinSpacesInside: 1,
      },
    };
    const r1 = resolveFormatterOptions(undefined, {
      projectConfig: cfg,
      commentsRequireSpace: false,
      truthy: false,
      bracesSpacesInside: 0,
      bracketsSpacesInside: 0,
    });
    expect(r1.commentsRequireSpace).toBe(true);
    expect(r1.truthy).toBe(true);
    expect(r1.bracesSpacesInside).toBe(1);
    expect(r1.bracketsSpacesInside).toBe(1);
    expect(r1.projectConfig).toBe(cfg);

    const r2 = resolveFormatterOptions({
      rootDir: '/repo',
      yamllint: {
        bracketsMaxSpacesInside: 0,
      },
    });
    expect(r2.bracketsSpacesInside).toBe(0);
  });
});

describe('additional path normalization and YAML edge cases', () => {
  it('supports file://localhost URIs, UNC paths, relative paths, drive roots, and invalid percent encodings', () => {
    const fs = createMemoryFs({
      '/repo/.ansible-lint': 'profile: basic\n',
      '//server/share/repo/.ansible-lint': 'profile: production\n',
      'c:/.ansible-lint': 'profile: min\n',
    });

    expect(
      discoverProjectConfig('file://localhost/repo/playbooks/../site.yml', '/repo', fs).ansibleLint
        ?.profile,
    ).toBe('basic');

    const uncCfg = discoverProjectConfig(
      '\\\\server\\share\\repo\\tasks\\main.yml',
      '//server/share',
      fs,
    );
    expect(uncCfg.rootDir).toBe('//server/share/repo');
    expect(uncCfg.ansibleLint?.profile).toBe('production');

    const relWithWs = discoverProjectConfig('roles/web/tasks/main.yml', '/repo', fs);
    expect(relWithWs.ansibleLint?.profile).toBe('basic');

    const relNoWs = discoverProjectConfig('site.yml', undefined, fs);
    expect(relNoWs.rootDir).toBe('.');

    const badPct = discoverProjectConfig('file:///repo/%ZZ/site.yml', '/repo', fs);
    expect(badPct.ansibleLint?.profile).toBe('basic');

    const driveRoot = discoverProjectConfig('C:\\site.yml', 'C:\\', fs);
    expect(driveRoot.rootDir).toBe('c:/');
    expect(driveRoot.ansibleLint?.profile).toBe('minimal');

    const outsideWs = discoverProjectConfig('/outside/dir/site.yml', '/repo', fs);
    expect(outsideWs.rootDir).toBe('/repo');
    expect(outsideWs.ansibleLint).toBeUndefined();
  });

  it('handles root-level exclude configs, relative document paths, and absolute exclude entries', () => {
    const posixRootCfg: AnsibleProjectConfig = {
      rootDir: '/',
      ansibleLint: {
        skipList: [],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: ['', '/', './', '/var/ignored/', 'C:\\other\\x.yml', 'tests/bad.yml'],
      },
    };
    expect(isPathExcludedByConfig('', posixRootCfg)).toBe(false);
    expect(isPathExcludedByConfig('/', posixRootCfg)).toBe(false);
    expect(isPathExcludedByConfig('/var/ignored/a.yml', posixRootCfg)).toBe(true);
    expect(isPathExcludedByConfig('/tests/bad.yml', posixRootCfg)).toBe(true);
    expect(isPathExcludedByConfig('tests/bad.yml', posixRootCfg)).toBe(true);
    expect(isPathExcludedByConfig('c:/repo/tests/bad.yml', posixRootCfg)).toBe(false);

    const driveRootCfg: AnsibleProjectConfig = {
      rootDir: 'C:\\',
      ansibleLint: {
        skipList: [],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: ['c:\\tmp\\', '/root-file.yml'],
      },
    };
    expect(isPathExcludedByConfig('C:\\tmp\\foo.yml', driveRootCfg)).toBe(true);
    expect(isPathExcludedByConfig('c:/root-file.yml', driveRootCfg)).toBe(true);
    expect(isPathExcludedByConfig('D:/tmp/foo.yml', driveRootCfg)).toBe(false);

    const repoCfg: AnsibleProjectConfig = {
      rootDir: 'C:\\repo',
      ansibleLint: {
        skipList: [],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: ['C:\\repo\\sub\\a.yml', 'D:\\external\\'],
      },
    };
    expect(isPathExcludedByConfig('c:/repo', repoCfg)).toBe(false);
    expect(isPathExcludedByConfig('c:/repo/sub/a.yml', repoCfg)).toBe(true);
    expect(isPathExcludedByConfig('c:/repo/other.yml', repoCfg)).toBe(false);
  });

  it('resolves YAML anchors in .ansible-lint and handles empty task_name_prefix', () => {
    const anchored = parseAnsibleLintConfig(
      [
        'x-defaults: &shared_skips',
        '  - yaml[comments]',
        'skip_list: *shared_skips',
        'task_name_prefix: ""',
      ].join('\n'),
    );
    expect(anchored.skipList).toEqual(['yaml[comments]']);
    expect(anchored.taskNamePrefix).toBe('');
  });
});
