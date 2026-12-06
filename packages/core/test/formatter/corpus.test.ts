import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { LintDiagnostic } from '../../src/contracts/types.js';
import {
  applySafeAutoFixes,
  applyTextEdits,
  extractCommentSpansFromText,
  formatAnsibleDocument,
  SAFE_AUTOFIX_RULE_IDS,
  scanFormattingSuppressions,
} from '../../src/formatter/index.js';
import { lintAnsibleDocument } from '../../src/linter/index.js';
import { createDefaultMetadataRegistry } from '../../src/metadata/index.js';
import { parseAnsibleDocument } from '../../src/parser/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_ROOT = path.resolve(THIS_DIR, '../../../../test/fixtures/formatter-corpus');
const FORMAT_ONLY_DIR = path.join(CORPUS_ROOT, 'format-only');
const FIX_ALL_DIR = path.join(CORPUS_ROOT, 'fix-all');
const NO_TOUCH_DIR = path.join(CORPUS_ROOT, 'no-touch');

function listCorpusFiles(dirPath: string): readonly string[] {
  return fs
    .readdirSync(dirPath, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

function readFixture(
  dirPath: string,
  fileName: string,
): {
  readonly filePath: string;
  readonly uri: string;
  readonly text: string;
} {
  const filePath = path.join(dirPath, fileName);
  return {
    filePath,
    uri: pathToFileURL(filePath).href,
    text: fs.readFileSync(filePath, 'utf8'),
  };
}

function normalizeCommentPayload(rawComment: string): string {
  let idx = 0;
  while (idx < rawComment.length && rawComment[idx] === '#') {
    idx += 1;
  }
  return `${rawComment.slice(0, idx)} ${rawComment.slice(idx).trimStart()}`.trimEnd();
}

function assertCommentsPreserved(beforeText: string, afterText: string): void {
  const beforeComments = extractCommentSpansFromText(beforeText);
  const afterComments = extractCommentSpansFromText(afterText);
  expect(afterComments.length).toBe(beforeComments.length);

  const beforeNormalized = beforeComments.map((c) => normalizeCommentPayload(c.text)).sort();
  const afterNormalized = afterComments.map((c) => normalizeCommentPayload(c.text)).sort();
  expect(afterNormalized).toEqual(beforeNormalized);
}

function isDiagnosticFmtSuppressed(text: string, diag: LintDiagnostic): boolean {
  const spans = extractCommentSpansFromText(text);
  const suppressions = scanFormattingSuppressions(text, spans);
  const startLine = diag.range.start.line;
  const endLine = diag.range.end.line;
  for (let line = startLine; line <= endLine; line++) {
    if (suppressions.isLineFmtSuppressed(line) || suppressions.isNodeIgnoredAtLine(line)) {
      return true;
    }
  }
  return false;
}

const formatOnlyFiles = listCorpusFiles(FORMAT_ONLY_DIR);
const fixAllFiles = listCorpusFiles(FIX_ALL_DIR);
const noTouchFiles = listCorpusFiles(NO_TOUCH_DIR);

describe('Stage 5 formatter torture corpus — format-only', () => {
  it('discovers all 8 clean-room format-only fixtures', () => {
    expect(formatOnlyFiles.length).toBeGreaterThanOrEqual(8);
  });

  it.each(formatOnlyFiles)(
    '%s formats non-trivially, preserves comments, is valid YAML, and is idempotent',
    (fileName) => {
      const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, fileName);
      const res = formatAnsibleDocument(uri, src);

      expect(res.skippedReason).toBeUndefined();
      expect(res.changed).toBe(true);
      expect(res.edits.length).toBeGreaterThan(0);
      expect(applyTextEdits(src, res.edits)).toBe(res.formattedText);

      const second = formatAnsibleDocument(uri, res.formattedText);
      expect(second.skippedReason).toBeUndefined();
      expect(second.changed).toBe(false);
      expect(second.edits).toEqual([]);
      expect(second.formattedText).toBe(res.formattedText);

      const parsed = parseAnsibleDocument(uri, res.formattedText);
      expect(parsed.syntaxErrors).toEqual([]);

      assertCommentsPreserved(src, res.formattedText);
    },
  );

  it('01-indentation-and-docstart.yml adds ---, strips trailing spaces, collapses blank lines, and ensures EOF newline', () => {
    const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, '01-indentation-and-docstart.yml');
    const res = formatAnsibleDocument(uri, src);

    expect(res.formattedText.startsWith('---\n')).toBe(true);
    expect(res.formattedText.endsWith('\n')).toBe(true);
    expect(res.formattedText).not.toMatch(/[ \t]+\n/);
    expect(res.formattedText).not.toContain('\n\n\n');
    expect(res.formattedText).toContain('  vars:\n    service_config:\n      listen_port: 8080\n');
    expect(res.formattedText).toContain('      allowed_hosts:\n        - 127.0.0.1\n');
  });

  it('02-truthy-and-quotes.yml normalizes unquoted truthy values while preserving quotes, keys, and !!str tags', () => {
    const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, '02-truthy-and-quotes.yml');
    const res = formatAnsibleDocument(uri, src);

    expect(res.formattedText).toContain('gather_facts: false');
    expect(res.formattedText).toContain('become: true');
    expect(res.formattedText).toContain('ignore_errors: true');
    expect(res.formattedText).toContain('check_mode: false');
    expect(res.formattedText).toContain('diff: true');
    expect(res.formattedText).toContain('no_log: false');
    expect(res.formattedText).toContain('enabled_upper: true');
    expect(res.formattedText).toContain('disabled_upper: false');
    expect(res.formattedText).toContain('toggle_on: true');
    expect(res.formattedText).toContain('toggle_off: false');
    expect(res.formattedText).toContain('bool_title_true: true');
    expect(res.formattedText).toContain('bool_title_false: false');
    expect(res.formattedText).toContain('quoted_double: "yes"');
    expect(res.formattedText).toContain("quoted_single: 'no'");
    expect(res.formattedText).toContain('tagged_str_yes: !!str yes');
    expect(res.formattedText).toContain('tagged_str_no: !!str no');
    expect(res.formattedText).toContain('on: keep_mapping_key_on');
    expect(res.formattedText).toContain('yes: keep_mapping_key_yes');
    expect(res.formattedText).toContain('flow_truthy: { alpha: true, beta: false, keep_q: "no" }');
    expect(res.formattedText).toContain("list_truthy: [true, false, 'yes']");
  });

  it('03-jinja-spacing-edge-cases.yml normalizes single-line Jinja while protecting ~, numeric dot, raw, comment, collision, and | blocks', () => {
    const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, '03-jinja-spacing-edge-cases.yml');
    const res = formatAnsibleDocument(uri, src);

    expect(res.formattedText).toContain('basic_expr: "{{ var }}"');
    expect(res.formattedText).toContain('trim_expr: "{{- var -}}"');
    expect(res.formattedText).toContain('filter_expr: "{{ app_name | default(\'x\') }}"');
    expect(res.formattedText).toContain(
      'stmt_expr: "{% if count >= 1 and ready %}active{% endif %}"',
    );
    expect(res.formattedText).toContain('tilde_concat: "{{prefix~suffix}}"');
    expect(res.formattedText).toContain('numeric_chain: "{{items.0.name}}"');
    expect(res.formattedText).toContain("dict_collision: \"{{ {'alpha': 'one', 'beta': 2} }}\"");
    expect(res.formattedText).toContain('outer_brace_collision: "{ {{- trimmed -}} }"');
    expect(res.formattedText).toContain('raw_block: "{% raw %}{{raw_unformatted}}{% endraw %}"');
    expect(res.formattedText).toContain('comment_block: "{#keep_comment_verbatim#} {{ x + 1 }}"');
    expect(res.formattedText).toContain('echo "{{unspaced_in_literal}}"');
    expect(res.formattedText).toContain('{%if flag%}');
  });

  it('04-key-order-and-comments.yml reorders play/task/handler/block keys and normalizes #no-space / ##multi-hash', () => {
    const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, '04-key-order-and-comments.yml');
    const res = formatAnsibleDocument(uri, src);

    expect(res.formattedText).toContain(
      '# no-space top comment\n## multi-hash section header\n####\n',
    );
    expect(res.formattedText).toContain(
      '- name: Reorder play, tasks, handlers, and blocks\n  hosts: all # inline-play-hosts',
    );
    expect(res.formattedText).toContain(
      '    # no-space handler name comment\n    - name: Reload app service # inline-handler-name',
    );
    expect(res.formattedText).toContain(
      '    ## multi-hash before task name\n    - name: Copy application configuration # inline-task-name',
    );
    expect(res.formattedText).toContain(
      '    # no-space before block name\n    - name: Manage guarded block',
    );

    const blockPos = res.formattedText.indexOf('      block:');
    const rescuePos = res.formattedText.indexOf('      rescue:');
    const alwaysPos = res.formattedText.indexOf('      always:');
    expect(blockPos).toBeGreaterThan(-1);
    expect(rescuePos).toBeGreaterThan(blockPos);
    expect(alwaysPos).toBeGreaterThan(rescuePos);
  });

  it('05-vault-and-unsafe.yml preserves !vault ciphertext and !unsafe values verbatim', () => {
    const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, '05-vault-and-unsafe.yml');
    const res = formatAnsibleDocument(uri, src);

    expect(res.formattedText).toContain('!vault |\n          $ANSIBLE_VAULT;1.1;AES256');
    expect(res.formattedText).toContain(
      '          3031323334353637383961626364656630313233343536373839616263646566\n',
    );
    expect(res.formattedText).toContain(
      '          6665646362613938373635343332313066656463626139383736353433323130\n          34323432\n',
    );
    expect(res.formattedText).toContain("raw_expr: !unsafe '{{ raw_var }}'");
    expect(res.formattedText).toContain('raw_stmt: !unsafe "{%if a+b%}raw{%endif%}"');
    expect(res.formattedText).toContain('gather_facts: false');
    expect(res.formattedText).toContain('msg: "{{ display_value | default(\'ok\') }}"');
  });

  it('06-flow-collections.yml normalizes flow maps and flow lists cleanly', () => {
    const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, '06-flow-collections.yml');
    const res = formatAnsibleDocument(uri, src);

    expect(res.formattedText).toContain('tight_map: { a: 1, b: 2 }');
    expect(res.formattedText).toContain('spaced_map: { x: 10, y: 20 }');
    expect(res.formattedText).toContain('empty_map: {}');
    expect(res.formattedText).toContain('list_nums: [1, 2, 3]');
    expect(res.formattedText).toContain('list_words: [alpha, beta]');
    expect(res.formattedText).toContain('empty_list: []');
    expect(res.formattedText).toContain(
      'nested_flow: { items: [1, 2, 3], flags: { enabled: true, strict: false } }',
    );
  });

  it('07-fmt-and-prettier-ignore.yml protects # fmt: off..on, # fmt: skip, # prettier-ignore, and # ansible-lens-ignore verbatim', () => {
    const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, '07-fmt-and-prettier-ignore.yml');
    const res = formatAnsibleDocument(uri, src);

    expect(res.formattedText.startsWith('---\n')).toBe(true);
    expect(res.formattedText).toContain('formatted_before: true');
    expect(res.formattedText).toContain('formatted_after: "{{ a + b }}"');
    expect(res.formattedText).toContain('msg: "{{ status | default(\'ok\') }}"');

    // Protected regions stay byte-identical
    expect(res.formattedText).toContain(
      '    # fmt: off\n    fmt_off_truthy:   yes\n    fmt_off_flow:   {a:1,b:2}\n    # fmt: on',
    );
    expect(res.formattedText).toContain(
      '    # prettier-ignore\n    prettier_ignored_map: {  x:   yes , y: "{{a+b}}"  }',
    );
    expect(res.formattedText).toContain(
      '    # ansible-lens-ignore\n    lens_ignored_list: [ 1,2, 3 ]',
    );
    expect(res.formattedText).toContain('    # fmt: skip\n    fmt_skip_own_line:   no');
    expect(res.formattedText).toContain('    fmt_skip_inline:   yes # fmt: skip');
    expect(res.formattedText).toContain('    - copy:   src=a dest=b # fmt: skip # noqa: fqcn');
  });

  it('08-multiline-block-scalars.yml preserves embedded # and Jinja inside | and > scalars verbatim', () => {
    const { uri, text: src } = readFixture(FORMAT_ONLY_DIR, '08-multiline-block-scalars.yml');
    const res = formatAnsibleDocument(uri, src);

    expect(res.formattedText).toContain(
      '# This hash is inside a literal block scalar, not a YAML comment',
    );
    expect(res.formattedText).toContain('echo "{{unspaced_var}}"');
    expect(res.formattedText).toContain('{%if feature_enabled%}');
    expect(res.formattedText).toContain('# Leading hash inside folded scalar text');
    expect(res.formattedText).toContain(
      "Service endpoint {{api_host|default('localhost')}} listens on",
    );
    expect(res.formattedText).toContain('# Keep script comment verbatim');
    expect(res.formattedText).toContain('echo "{{app_env}}"');
  });
});

describe('Stage 5 formatter torture corpus — fix-all', () => {
  const registry = createDefaultMetadataRegistry();

  it('discovers all 7 clean-room fix-all fixtures', () => {
    expect(fixAllFiles.length).toBeGreaterThanOrEqual(7);
  });

  it.each(fixAllFiles)(
    '%s applies safe fixes cleanly, preserves comments, leaves zero unsuppressed safe diagnostics, and is idempotent',
    (fileName) => {
      const { uri, text: src } = readFixture(FIX_ALL_DIR, fileName);
      const res = applySafeAutoFixes(uri, src, registry);

      expect(res.skippedReason).toBeUndefined();
      expect(res.changed).toBe(true);
      expect(res.edits.length).toBeGreaterThan(0);
      expect(applyTextEdits(src, res.edits)).toBe(res.formattedText);

      const second = applySafeAutoFixes(uri, res.formattedText, registry);
      expect(second.skippedReason).toBeUndefined();
      expect(second.changed).toBe(false);
      expect(second.edits).toEqual([]);
      expect(second.formattedText).toBe(res.formattedText);

      const parsed = parseAnsibleDocument(uri, res.formattedText);
      expect(parsed.syntaxErrors).toEqual([]);

      assertCommentsPreserved(src, res.formattedText);

      const remainingDiags = lintAnsibleDocument(parsed, registry, { profile: 'production' });
      const remainingSafeDiags = remainingDiags.filter(
        (diag) =>
          SAFE_AUTOFIX_RULE_IDS.has(diag.ruleId) &&
          !isDiagnosticFmtSuppressed(res.formattedText, diag),
      );
      expect(remainingSafeDiags).toEqual([]);
    },
  );

  it('01-all-seven-safe-rules.yml reports all 7 SAFE_AUTOFIX_RULE_IDS in appliedRules', () => {
    const { uri, text: src } = readFixture(FIX_ALL_DIR, '01-all-seven-safe-rules.yml');
    const res = applySafeAutoFixes(uri, src, registry);

    for (const ruleId of SAFE_AUTOFIX_RULE_IDS) {
      expect(res.appliedRules).toContain(ruleId);
    }
    expect(res.formattedText).toContain('- name: Configure production host\n  hosts: all');
    expect(res.formattedText).toContain('gather_facts: false # inline truthy comment');
    expect(res.formattedText).toContain('- name: Copy application config # inline task comment');
    expect(res.formattedText).toContain('ansible.builtin.copy:');
    expect(res.formattedText).toContain('ansible.builtin.debug:');
    expect(res.formattedText).toContain(
      'ansible.builtin.command: uname -r # noqa: no-changed-when',
    );
    expect(res.formattedText).toContain('msg: "{{ app_env | default(\'prod\') }}"');
  });

  it('02-free-form-and-fqcn.yml converts all short free-form modules to structured FQCN maps', () => {
    const { uri, text: src } = readFixture(FIX_ALL_DIR, '02-free-form-and-fqcn.yml');
    const res = applySafeAutoFixes(uri, src, registry);

    expect(res.formattedText).toContain('ansible.builtin.copy:\n        src: app.conf');
    expect(res.formattedText).toContain('ansible.builtin.file:\n        path: /var/lib/demo');
    expect(res.formattedText).toContain('ansible.builtin.apt:\n        name: nginx');
    expect(res.formattedText).toContain('update_cache: "yes"');
    expect(res.formattedText).toContain('ansible.builtin.service:\n        name: nginx');
    expect(res.formattedText).toContain('enabled: "yes"');
    expect(res.formattedText).toContain('ansible.builtin.template:\n        src: nginx.conf.j2');
    expect(res.formattedText).toContain('ansible.builtin.lineinfile:\n        path: /etc/hosts');
  });

  it('03-no-jinja-when-variants.yml unwraps scalar and list when expressions cleanly', () => {
    const { uri, text: src } = readFixture(FIX_ALL_DIR, '03-no-jinja-when-variants.yml');
    const res = applySafeAutoFixes(uri, src, registry);

    expect(res.formattedText).toContain('when: "deploy_enabled"');
    expect(res.formattedText).toContain('when: "target_env == \'production\'"');
    expect(res.formattedText).toContain('when: "worker_count | int > 1"');
    expect(res.formattedText).toContain('- "deploy_enabled"\n        - "worker_count > 0"');
    expect(res.formattedText).toContain('when: ["allow_reload", "target_env != \'dev\'"]');
  });

  it('04-name-casing-and-prefixes.yml capitalizes names and prefixes while respecting Jinja-leading names', () => {
    const { uri, text: src } = readFixture(FIX_ALL_DIR, '04-name-casing-and-prefixes.yml');
    const res = applySafeAutoFixes(uri, src, registry);

    expect(res.formattedText).toContain('- name: Configure edge worker stack');
    expect(res.formattedText).toContain('- name: Reload edge worker');
    expect(res.formattedText).toContain('- name: Deploy edge configuration file');
    expect(res.formattedText).toContain('- name: Nginx | configure worker processes');
    expect(res.formattedText).toContain('- name: Common | verify runtime directory');
    expect(res.formattedText).toContain(
      '- name: "{{ prefix }} publish status message" # noqa: name[template]',
    );
    expect(res.formattedText).toContain('- name: Safeguard critical worker rollout');
  });

  it('05-noqa-and-fmt-protection.yml preserves suppressed targets while auto-fixing unsuppressed tasks', () => {
    const { uri, text: src } = readFixture(FIX_ALL_DIR, '05-noqa-and-fmt-protection.yml');
    const res = applySafeAutoFixes(uri, src, registry);

    expect(res.formattedText).toContain('fmt_off_flow:   {a:1,b:2}');
    expect(res.formattedText).toContain('ping: # noqa: fqcn');
    expect(res.formattedText).toContain(
      '- when: is_ready # noqa: key-order\n      name: Suppressed key-order stays intact',
    );
    expect(res.formattedText).toContain('msg:   "Kept fmt skip spacing" # fmt: skip');
    expect(res.formattedText).toContain(
      '- name: Unsuppressed sibling task is auto-fixed\n      when: true\n      ansible.builtin.debug:\n        msg: "{{ greeting | upper }}"',
    );
  });

  it('06-handlers-and-blocks.yml orders play sections, nested blocks, and handlers cleanly', () => {
    const { uri, text: src } = readFixture(FIX_ALL_DIR, '06-handlers-and-blocks.yml');
    const res = applySafeAutoFixes(uri, src, registry);

    expect(res.formattedText).toContain(
      '- name: Deploy service with pre, main, post tasks, handlers, and nested blocks',
    );
    expect(res.formattedText).toContain('- name: Restart demo service');
    expect(res.formattedText).toContain('- name: Verify host connectivity before deploy');
    expect(res.formattedText).toContain('- name: Outer deployment block');
    expect(res.formattedText).toContain('- name: Inner deployment block');
    expect(res.formattedText).toContain('when: "verify_post"');
    expect(res.formattedText).toContain('msg: "{{ status_msg | default(\'done\') }}"');
  });

  it('07-unsafe-with-fixes.yml keeps !unsafe scalars verbatim while fixing tasks', () => {
    const { uri, text: src } = readFixture(FIX_ALL_DIR, '07-unsafe-with-fixes.yml');
    const res = applySafeAutoFixes(uri, src, registry);

    expect(res.formattedText).toContain("raw_pattern: !unsafe '{{ raw_template }}'");
    expect(res.formattedText).toContain('raw_snippet: !unsafe "{%if a+b%}keep{%endif%}"');
    expect(res.formattedText).toContain('- name: Preserve unsafe values while auto-fixing tasks');
    expect(res.formattedText).toContain('ansible.builtin.copy:\n        src: worker.cfg');
  });
});

describe('Stage 5 formatter torture corpus — no-touch', () => {
  const registry = createDefaultMetadataRegistry();

  it('discovers all 7 clean-room no-touch fixtures', () => {
    expect(noTouchFiles.length).toBeGreaterThanOrEqual(7);
  });

  it.each(noTouchFiles)(
    '%s returns changed: false, edits: [], and byte-identical text for both formatAnsibleDocument and applySafeAutoFixes',
    (fileName) => {
      const { uri, text: src } = readFixture(NO_TOUCH_DIR, fileName);

      const fmtRes = formatAnsibleDocument(uri, src);
      expect(fmtRes.changed).toBe(false);
      expect(fmtRes.edits).toEqual([]);
      expect(fmtRes.formattedText).toBe(src);
      expect(fmtRes.skippedReason).toBeDefined();

      const fixRes = applySafeAutoFixes(uri, src, registry);
      expect(fixRes.changed).toBe(false);
      expect(fixRes.edits).toEqual([]);
      expect(fixRes.formattedText).toBe(src);
      expect(fixRes.appliedRules).toEqual([]);
      expect(fixRes.passes).toBe(0);
      expect(fixRes.skippedReason).toBeDefined();
    },
  );
});
