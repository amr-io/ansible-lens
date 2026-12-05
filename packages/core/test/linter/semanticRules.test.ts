import { performance } from 'node:perf_hooks';
import { CST } from 'yaml';
import { describe, expect, it } from 'vitest';
import type { AnsibleProjectConfig, LintDiagnostic } from '../../src/contracts/types.js';
import { applyTextEdits } from '../../src/formatter/index.js';
import { lintSemanticRules } from '../../src/linter/semanticRules.js';
import { parseYamlCstReadOnly } from '../../src/parser/cstCache.js';
import { parseAnsibleDocument } from '../../src/parser/index.js';
import { createTestMetadataRegistry, makeAst } from '../intelligence/testFixtures.js';

function applyDiagnosticFix(text: string, diag: LintDiagnostic): string {
  expect(diag.quickFixes.length).toBeGreaterThan(0);
  const fix = diag.quickFixes[0]!;
  expect(fix.safety).toBe('safe');
  expect(fix.isPreferred).toBe(true);
  return applyTextEdits(text, fix.edits);
}

describe('lintSemanticRules — no-free-form', () => {
  const registry = createTestMetadataRegistry();

  it('flags free-form action modules and expands them with canonical FQCN, alignment, quoting, and comment preservation', () => {
    const yamlText = [
      '---',
      '- name: Free-form conversion test',
      '  hosts: all',
      '  tasks:',
      '    - name: Create directory',
      '      file: path=/tmp/x state=directory mode=0755',
      '    - name: Debug message with spaces',
      '      debug: msg="hello world" verbosity=1',
      '    - name: Debug single quoted world',
      "      debug: msg='single world'",
      '    - name: Set boolean and special values',
      '      set_fact: \'enabled=true count=1 empty="" colon="a: b" hash="x#1" curly="{{ var }}" list_like="[1]" path=/opt/app user=alice\'',
      '    - copy: src=a.txt dest=/tmp/a.txt # trailing comment',
      '    - copy: # header comment',
      '        src=b.txt dest=/tmp/b.txt',
      '',
    ].join('\n');

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'no-free-form');

    expect(diags).toHaveLength(6);
    for (const d of diags) {
      expect(d.severity).toBe('warning');
      expect(d.quickFixes).toHaveLength(1);
      expect(d.quickFixes[0]?.safety).toBe('safe');
    }

    // 1. file: path=/tmp/x state=directory mode=0755
    const afterFile = applyDiagnosticFix(yamlText, diags[0]!);
    expect(afterFile).toContain(
      [
        '    - name: Create directory',
        '      ansible.builtin.file:',
        '        path: /tmp/x',
        '        state: directory',
        '        mode: "0755"',
      ].join('\n'),
    );

    // 2. debug: msg="hello world" verbosity=1
    const afterDebug = applyDiagnosticFix(yamlText, diags[1]!);
    expect(afterDebug).toContain(
      [
        '    - name: Debug message with spaces',
        '      ansible.builtin.debug:',
        '        msg: "hello world"',
        '        verbosity: "1"',
      ].join('\n'),
    );

    // 3. debug: msg='single world' -> double-quoted "single world"
    const afterSingle = applyDiagnosticFix(yamlText, diags[2]!);
    expect(afterSingle).toContain(
      [
        '    - name: Debug single quoted world',
        '      ansible.builtin.debug:',
        '        msg: "single world"',
      ].join('\n'),
    );

    // 4. set_fact boolean/numeric/special quoting vs safe plain paths/identifiers
    const afterSetFact = applyDiagnosticFix(yamlText, diags[3]!);
    expect(afterSetFact).toContain(
      [
        '      ansible.builtin.set_fact:',
        '        enabled: "true"',
        '        count: "1"',
        '        empty: ""',
        '        colon: "a: b"',
        '        hash: "x#1"',
        '        curly: "{{ var }}"',
        '        list_like: "[1]"',
        '        path: /opt/app',
        '        user: alice',
      ].join('\n'),
    );

    // 5. Inline comment on value preserved
    const afterInline = applyDiagnosticFix(yamlText, diags[4]!);
    expect(afterInline).toContain(
      [
        '    - ansible.builtin.copy:',
        '        src: a.txt',
        '        dest: /tmp/a.txt # trailing comment',
      ].join('\n'),
    );

    // 6. Inline header comment after colon preserved
    const afterHeader = applyDiagnosticFix(yamlText, diags[5]!);
    expect(afterHeader).toContain(
      [
        '    - ansible.builtin.copy: # header comment',
        '        src: b.txt',
        '        dest: /tmp/b.txt',
      ].join('\n'),
    );

    // Applying all 6 non-overlapping edits together keeps valid YAML and clears all no-free-form warnings
    const allEdits = diags.flatMap((d) => d.quickFixes[0]!.edits);
    const fixedAll = applyTextEdits(yamlText, allEdits);
    const reparsed = parseAnsibleDocument('file:///ws/site.yml', fixedAll, 'playbook');
    expect(reparsed.syntaxErrors).toEqual([]);
    expect(
      lintSemanticRules(reparsed, registry).filter((d) => d.ruleId === 'no-free-form'),
    ).toEqual([]);
  });

  it('handles command/shell kwargs vs non-kwarg command strings properly', () => {
    const yamlText = [
      '---',
      '- name: Command and shell tests',
      '  hosts: all',
      '  tasks:',
      '    - name: Flagged command with chdir before command',
      '      command: chdir=/tmp echo hi',
      '    - name: Flagged shell with creates after command',
      '      ansible.builtin.shell: ls -la creates=/tmp/done',
      '    - name: Flagged command with explicit cmd kwarg',
      '      command: chdir=/app cmd="echo ok"',
      '    - name: Exempt plain command',
      '      command: echo hi',
      '    - name: Exempt command with quoted assignment',
      '      command: echo "FOO=bar"',
      '    - name: Exempt shell with env var assignment',
      '      shell: FOO=bar echo hi',
      '    - name: Exempt command with quoted chdir string',
      '      command: echo "chdir=/tmp"',
      '',
    ].join('\n');

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'no-free-form');
    expect(diags).toHaveLength(3);

    const fix0 = applyDiagnosticFix(yamlText, diags[0]!);
    expect(fix0).toContain(
      ['      ansible.builtin.command:', '        chdir: /tmp', '        cmd: "echo hi"'].join(
        '\n',
      ),
    );

    const fix1 = applyDiagnosticFix(yamlText, diags[1]!);
    expect(fix1).toContain(
      ['      ansible.builtin.shell:', '        cmd: "ls -la"', '        creates: /tmp/done'].join(
        '\n',
      ),
    );

    const fix2 = applyDiagnosticFix(yamlText, diags[2]!);
    expect(fix2).toContain(
      ['      ansible.builtin.command:', '        chdir: /app', '        cmd: "echo ok"'].join(
        '\n',
      ),
    );
  });

  it('exempts pure-free-form modules, block scalars, unbalanced quotes, non-kv scalars, and non-task sections', () => {
    const yamlText = [
      '---',
      '- name: Exemptions test',
      '  hosts: all',
      '  vars:',
      '    foo: bar=baz',
      '  tasks:',
      '    - name: Flush handlers',
      '      meta: flush_handlers',
      '    - name: Include tasks',
      '      ansible.builtin.include_tasks: other.yml',
      '    - name: Import tasks',
      '      import_tasks: a=b.yml',
      '    - name: Raw command',
      '      ansible.builtin.raw: key=val echo 1',
      '    - name: Script module',
      '      script: setup.sh opt=1',
      '    - name: Add host',
      '      add_host: name=web groups=webservers',
      '    - name: Group by',
      '      group_by: key=os_family',
      '    - name: Block scalar shell',
      '      ansible.builtin.shell: |',
      '        chdir=/tmp echo hi',
      '    - name: Unbalanced quotes ignored safely',
      '      debug: msg="unclosed',
      '    - name: No key=value tokens',
      '      debug: plain message without assignment',
      '    - name: Jinja expression with ==',
      '      debug: "{{ a == 1 }}"',
      '    - name: Unsafe tagged value skipped',
      '      debug: !unsafe "msg=hello"',
      '    - name: Block container task',
      '      block:',
      '        - name: Inside block',
      '          ping: data=pong',
      '  handlers:',
      '    - name: Handler task',
      '      service: name=nginx state=restarted',
      '',
    ].join('\n');

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'no-free-form');

    // Only `ping: data=pong` inside block and `service: name=nginx state=restarted` in handlers should trigger
    expect(diags).toHaveLength(2);
    expect(applyDiagnosticFix(yamlText, diags[0]!)).toContain(
      ['          ansible.builtin.ping:', '            data: pong'].join('\n'),
    );
    expect(applyDiagnosticFix(yamlText, diags[1]!)).toContain(
      ['      ansible.builtin.service:', '        name: nginx', '        state: restarted'].join(
        '\n',
      ),
    );

    // Non-kv mixed with kv: flags without unsafe quick-fix
    const mixedYaml = [
      '---',
      '- name: Mixed bare and kv',
      '  ansible.builtin.debug: bareword msg=hello',
      '',
    ].join('\n');
    const mixedAst = parseAnsibleDocument('file:///ws/tasks/main.yml', mixedYaml, 'tasks');
    const mixedDiags = lintSemanticRules(mixedAst, registry).filter(
      (d) => d.ruleId === 'no-free-form',
    );
    expect(mixedDiags).toHaveLength(1);
    expect(mixedDiags[0]?.quickFixes).toEqual([]);
  });

  it('resolves non-builtin module FQCN via registry.resolveFqcn', () => {
    registry.registerModule({
      fqcn: 'community.general.ufw',
      shortName: 'ufw',
      collection: 'community.general',
      shortDescription: 'Manage firewall with UFW',
      description: 'Manage firewall with UFW',
      docUrl: 'https://docs.ansible.com/',
      options: {},
      returnFields: {},
    });

    const yamlText = '- name: Allow SSH\n  ufw: rule=allow port=22\n';
    const ast = parseAnsibleDocument('file:///ws/tasks/main.yml', yamlText, 'tasks');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'no-free-form');
    expect(diags).toHaveLength(1);
    expect(applyDiagnosticFix(yamlText, diags[0]!)).toBe(
      '- name: Allow SSH\n  community.general.ufw:\n    rule: allow\n    port: "22"\n',
    );
  });
});

describe('lintSemanticRules — name[casing]', () => {
  const registry = createTestMetadataRegistry();

  it('flags lowercase play, task, handler, and block names with single-char quote-preserving Quick-Fixes', () => {
    const yamlText = [
      '---',
      '- name: lowercase play name',
      '  hosts: all',
      '  roles:',
      '    - name: nginx_role_stays_lower',
      '  vars:',
      '    name: var_stays_lower',
      '  tasks:',
      "    - name: 'single quoted task' # inline comment",
      '      ansible.builtin.apt:',
      '        name: nginx',
      '    - name: "web | install curl"',
      '      ansible.builtin.ping:',
      '    - name: "\\u0061bc escaped lower"',
      '      ansible.builtin.ping:',
      '    - name: block container lower',
      '      block:',
      '        - name: nested block task',
      '          ansible.builtin.ping:',
      '  handlers:',
      '    - name: restart nginx',
      '      ansible.builtin.service:',
      '        name: nginx',
      '        state: restarted',
      '',
    ].join('\n');

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'name[casing]');
    expect(diags).toHaveLength(7);

    const allEdits = diags.flatMap((d) => d.quickFixes[0]!.edits);
    for (const d of diags) {
      expect(d.quickFixes[0]?.safety).toBe('safe');
      expect(d.quickFixes[0]?.isPreferred).toBe(true);
      expect(d.quickFixes[0]?.edits[0]?.newText).toMatch(/^[A-Z]$/);
    }

    const fixed = applyTextEdits(yamlText, allEdits);
    expect(fixed).toContain('- name: Lowercase play name');
    expect(fixed).toContain("- name: 'Single quoted task' # inline comment");
    expect(fixed).toContain('- name: "Web | install curl"');
    expect(fixed).toContain('- name: "Abc escaped lower"');
    expect(fixed).toContain('- name: block container lower'.replace('block', 'Block'));
    expect(fixed).toContain('- name: Nested block task');
    expect(fixed).toContain('- name: Restart nginx');
    // Untouched non-task names
    expect(fixed).toContain('- name: nginx_role_stays_lower');
    expect(fixed).toContain('name: var_stays_lower');
    expect(fixed).toContain('        name: nginx');
  });

  it('exempts uppercase, Jinja, digits, underscore, bracket, empty, block scalar, and !unsafe names', () => {
    const yamlText = [
      '---',
      '- name: Already Uppercase',
      '  hosts: all',
      '  tasks:',
      '    - name: "{{ dynamic_name }}"',
      '      ansible.builtin.ping:',
      '    - name: "{% if prod %}Deploy{% endif %}"',
      '      ansible.builtin.ping:',
      '    - name: "{# comment #} step"',
      '      ansible.builtin.ping:',
      '    - name: 1. First step',
      '      ansible.builtin.ping:',
      '    - name: _internal helper',
      '      ansible.builtin.ping:',
      '    - name: "[deploy] Start service"',
      '      ansible.builtin.ping:',
      '    - name: über non-ascii',
      '      ansible.builtin.ping:',
      '    - name: ""',
      '      ansible.builtin.ping:',
      '    - name: |',
      '        multiline lower',
      '      ansible.builtin.ping:',
      '    - name: !unsafe "lower unsafe"',
      '      ansible.builtin.ping:',
      '',
    ].join('\n');

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'name[casing]');
    expect(diags).toEqual([]);
  });
});

describe('lintSemanticRules — no-jinja-when', () => {
  const registry = createTestMetadataRegistry();

  it('flags Jinja delimiters in when: scalars and lists while sparing changed_when/failed_when/until and !unsafe', () => {
    const yamlText = [
      '---',
      '- name: Jinja when test',
      '  hosts: all',
      '  when: "{{ play_cond }}"',
      '  tasks:',
      '    - name: Single expression',
      '      ansible.builtin.ping:',
      '      when: "{{ foo }}" # keep inline comment',
      '    - name: Combined expression with single quotes',
      '      ansible.builtin.ping:',
      '      when: "{{ a }} == \'x\' and {{- b -}}"',
      '    - name: Inner double quotes escaped properly',
      '      ansible.builtin.ping:',
      '      when: \'{{ a }} == "x"\'',
      '    - name: Nested braces and string }} inside expression',
      '      ansible.builtin.ping:',
      "      when: \"{{ items | default('a}}b') }} and {{ {'k': 1}.k }}\"",
      '    - name: Block sequence list items',
      '      ansible.builtin.ping:',
      '      when:',
      '        - "{{ cond_one }}"',
      '        - cond_two is defined',
      "        - '{{- cond_three -}}'",
      '    - name: Flow sequence list items',
      '      ansible.builtin.ping:',
      '      when: ["{{ flow_a }}", flow_b, \'{{ flow_c }}\']',
      '    - name: Statement tag cannot auto-unwrap',
      '      ansible.builtin.ping:',
      '      when: "{% if a %}true{% endif %}"',
      '    - name: Exempt directives and tags',
      '      ansible.builtin.command: echo ok',
      '      changed_when: "{{ ok_changed }}"',
      '      failed_when: "{{ ok_failed }}"',
      '      until: "{{ ok_until }}"',
      '      when: !unsafe "{{ unsafe_cond }}"',
      '    - name: Exempt raw tag',
      '      ansible.builtin.ping:',
      '      when: "{% raw %}{{ literal }}{% endraw %}"',
      '',
    ].join('\n');

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'no-jinja-when');

    // 1 play + 4 single + 2 block-seq + 2 flow-seq + 1 statement = 10 diagnostics
    expect(diags).toHaveLength(10);

    // Statement tag diagnostic has quickFixes: []
    const stmtDiag = diags[9]!;
    expect(stmtDiag.quickFixes).toEqual([]);

    const autoFixEdits = diags.slice(0, 9).flatMap((d) => d.quickFixes[0]!.edits);
    const fixed = applyTextEdits(yamlText, autoFixEdits);

    expect(fixed).toContain('  when: "play_cond"');
    expect(fixed).toContain('      when: "foo" # keep inline comment');
    expect(fixed).toContain('      when: "a == \'x\' and b"');
    expect(fixed).toContain('      when: "a == \\"x\\""');
    expect(fixed).toContain("      when: \"items | default('a}}b') and {'k': 1}.k\"");
    expect(fixed).toContain(
      '        - "cond_one"\n        - cond_two is defined\n        - "cond_three"',
    );
    expect(fixed).toContain('      when: ["flow_a", flow_b, "flow_c"]');
    // Exempt directives stay untouched
    expect(fixed).toContain('changed_when: "{{ ok_changed }}"');
    expect(fixed).toContain('failed_when: "{{ ok_failed }}"');
    expect(fixed).toContain('until: "{{ ok_until }}"');
    expect(fixed).toContain('when: !unsafe "{{ unsafe_cond }}"');
    expect(fixed).toContain('when: "{% raw %}{{ literal }}{% endraw %}"');
  });

  it('emits no-jinja-when with quickFixes: [] on unbalanced delimiters', () => {
    const yamlText = '- name: Unbalanced\n  ansible.builtin.ping:\n  when: "{{ broken"\n';
    const ast = parseAnsibleDocument('file:///ws/tasks/main.yml', yamlText, 'tasks');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'no-jinja-when');
    expect(diags).toHaveLength(1);
    expect(diags[0]?.quickFixes).toEqual([]);
  });
});

describe('lintSemanticRules — jinja[spacing]', () => {
  const registry = createTestMetadataRegistry();

  it('flags unspaced Jinja expressions/statements across scalars & flow collections while respecting exemptions', () => {
    const yamlText = [
      '---',
      '- name: Jinja spacing test',
      '  hosts: all',
      '  vars:',
      '    bad_var: "{{foo|upper}}" # inline',
      "    bad_trim: '{{-a+b-}}'",
      '    bad_stmt: "{%if a==b%}ok{%endif%}"',
      '    flow_list: ["{{x+1}}", "{{ y + 2 }}"]',
      '    flow_map: { "{{key_not_checked}}": "{{val+1}}" }',
      '    raw_skip: "{% raw %}{{no_touch}}{% endraw %}"',
      '    tilde_skip: "{{a~b}}"',
      '    numeric_dot_skip: "{{foo.0.bar}}"',
      '    unsafe_skip: !unsafe "{{no_touch+1}}"',
      '    unsafe_map: !unsafe { inner: "{{no_touch+2}}" }',
      '    vault_skip: !vault |',
      '      $ANSIBLE_VAULT;1.1;AES256',
      '      3031',
      '    block_skip: |',
      '      {{multiline_no_touch}}',
      '    multiline_flow: "line1 {{a+b}}\n      line2"',
      '  tasks:',
      '    - name: Print',
      '      ansible.builtin.debug:',
      '        msg: "{{greeting}}"',
      '',
    ].join('\n');

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'jinja[spacing]');

    expect(diags).toHaveLength(6);
    for (const d of diags) {
      expect(d.quickFixes[0]?.title).toBe('Normalize Jinja2 spacing');
      expect(d.quickFixes[0]?.safety).toBe('safe');
      expect(d.quickFixes[0]?.isPreferred).toBe(true);
    }

    const fixed = applyTextEdits(
      yamlText,
      diags.flatMap((d) => d.quickFixes[0]!.edits),
    );
    expect(fixed).toContain('    bad_var: "{{ foo | upper }}" # inline');
    expect(fixed).toContain("    bad_trim: '{{- a + b -}}'");
    expect(fixed).toContain('    bad_stmt: "{% if a == b %}ok{% endif %}"');
    expect(fixed).toContain('    flow_list: ["{{ x + 1 }}", "{{ y + 2 }}"]');
    // Non-value map key stayed untouched, value fixed
    expect(fixed).toContain('    flow_map: { "{{key_not_checked}}": "{{ val + 1 }}" }');
    expect(fixed).toContain('        msg: "{{ greeting }}"');
    // Exemptions stayed untouched
    expect(fixed).toContain('raw_skip: "{% raw %}{{no_touch}}{% endraw %}"');
    expect(fixed).toContain('tilde_skip: "{{a~b}}"');
    expect(fixed).toContain('numeric_dot_skip: "{{foo.0.bar}}"');
    expect(fixed).toContain('unsafe_skip: !unsafe "{{no_touch+1}}"');
    expect(fixed).toContain('unsafe_map: !unsafe { inner: "{{no_touch+2}}" }');
    expect(fixed).toContain('{{multiline_no_touch}}');
  });

  it('still checks jinja[spacing] inside variable files while skipping task-level rules', () => {
    const varsYaml = [
      '---',
      'name: lowercase var allowed',
      'when: "{{ foo }}"',
      'app_url: "{{host}}:{{port}}"',
      '',
    ].join('\n');
    const ast = parseAnsibleDocument('file:///ws/roles/web/vars/main.yml', varsYaml, 'role-vars');
    const diags = lintSemanticRules(ast, registry);

    expect(diags.map((d) => d.ruleId)).toEqual(['jinja[spacing]']);
    expect(applyDiagnosticFix(varsYaml, diags[0]!)).toContain('app_url: "{{ host }}:{{ port }}"');
  });
});

describe('lintSemanticRules — key-order & CST cache immutability', () => {
  const registry = createTestMetadataRegistry();

  it('flags out-of-order play, task, handler, and block/rescue/always maps with isolated Quick-Fixes and comment preservation', () => {
    const yamlText = [
      '---',
      '- hosts: all',
      '  tasks:',
      '    - # comment on when',
      '      when: true # inline when',
      '      ansible.builtin.shell: echo $$ && echo $&',
      '      # comment before task name',
      '      name: Task one # inline name',
      '    - tags: [a, b]',
      '      when: true',
      '      become: true',
      '      ansible.builtin.ping:',
      '      register: middle_order_ok',
      '    - always:',
      '        - when: true',
      '          ansible.builtin.ping:',
      '          name: Always inner',
      '      rescue:',
      '        - ansible.builtin.ping:',
      '          name: Rescue inner',
      '      block:',
      '        - ansible.builtin.ping:',
      '      when: true',
      '      name: Block container',
      '  vars:',
      '    when: 1',
      '    name: Vars map untouched',
      '  handlers:',
      '    - listen: reload',
      '      ansible.builtin.ping:',
      '      name: Reload handler',
      '  name: Play one',
      '',
    ].join('\n');

    // Snapshot CST cache before running lintSemanticRules
    const cachedBefore = parseYamlCstReadOnly(yamlText);
    const serializedBefore = cachedBefore.cstTokens.map((t) => CST.stringify(t)).join('');
    expect(serializedBefore).toBe(yamlText);

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'key-order');

    // Verify read-only CST cache was NOT mutated!
    const cachedAfter = parseYamlCstReadOnly(yamlText);
    expect(cachedAfter).toBe(cachedBefore);
    expect(cachedAfter.cstTokens.map((t) => CST.stringify(t)).join('')).toBe(yamlText);

    // Violations: Play one (name), Task one (name), Block container (block, first offender), Always inner (name), Rescue inner (name), Reload handler (name)
    // Task two has multiple middle keys in valid rank-1 order -> NO violation!
    // Vars map -> NO violation!
    expect(diags).toHaveLength(6);
    expect(diags[0]?.message).toContain("Key 'name'");
    expect(diags[2]?.message).toContain("Key 'rescue'");

    // Play Quick-Fix reorders ONLY Play one (keeps Task one and $$ intact!)
    const afterPlayOnly = applyDiagnosticFix(yamlText, diags[0]!);
    expect(afterPlayOnly.indexOf('- name: Play one')).toBeLessThan(
      afterPlayOnly.indexOf('  hosts: all'),
    );
    expect(afterPlayOnly).toContain('echo $$ && echo $&');
    expect(afterPlayOnly).toContain('when: true # inline when\n      ansible.builtin.shell');

    // Task one Quick-Fix reorders ONLY Task one (lifts dash & key comments before `- `, keeps inline comments and $$)
    const afterTaskOneOnly = applyDiagnosticFix(yamlText, diags[1]!);
    expect(afterTaskOneOnly).toContain(
      '    # comment on when\n    # comment before task name\n    - name: Task one # inline name\n      when: true # inline when\n      ansible.builtin.shell: echo $$ && echo $&',
    );
    expect(afterTaskOneOnly).toContain('- hosts: all\n  tasks:');

    // Block container Quick-Fix puts name -> when -> block -> rescue -> always
    const afterBlockOnly = applyDiagnosticFix(yamlText, diags[2]!);
    expect(afterBlockOnly.indexOf('    - name: Block container')).toBeLessThan(
      afterBlockOnly.indexOf('      when: true\n      block:'),
    );
    expect(afterBlockOnly.indexOf('      block:')).toBeLessThan(
      afterBlockOnly.indexOf('      rescue:'),
    );
    expect(afterBlockOnly.indexOf('      rescue:')).toBeLessThan(
      afterBlockOnly.indexOf('      always:'),
    );

    // Always inner, Rescue inner, and Reload handler Quick-Fixes each fix ONLY their own map
    const afterAlwaysInner = applyDiagnosticFix(yamlText, diags[3]!);
    expect(afterAlwaysInner).toContain('        - name: Always inner\n          when: true');
    expect(afterAlwaysInner).toContain(
      '      rescue:\n        - ansible.builtin.ping:\n          name: Rescue inner',
    );

    const afterRescueInner = applyDiagnosticFix(yamlText, diags[4]!);
    expect(afterRescueInner).toContain(
      '        - name: Rescue inner\n          ansible.builtin.ping:',
    );

    const afterHandler = applyDiagnosticFix(yamlText, diags[5]!);
    expect(afterHandler).toContain('    - name: Reload handler\n      listen: reload');
  });

  it('handles CRLF documents, EOF without newline, and clean documents with zero key-order diagnostics', () => {
    const crlfDoc =
      '---\r\n- hosts: all\r\n  tasks:\r\n    - when: true\r\n      name: CrLf task\r\n  name: CrLf play';
    const ast = parseAnsibleDocument('file:///ws/site.yml', crlfDoc, 'playbook');
    const diags = lintSemanticRules(ast, registry).filter((d) => d.ruleId === 'key-order');
    expect(diags).toHaveLength(2);

    const fixedPlay = applyDiagnosticFix(crlfDoc, diags[0]!);
    expect(fixedPlay).toContain('- name: CrLf play');

    const fixedTask = applyDiagnosticFix(crlfDoc, diags[1]!);
    expect(fixedTask).toContain('- name: CrLf task');

    const cleanDoc = [
      '---',
      '- name: Clean play',
      '  hosts: all',
      '  tasks:',
      '    - name: Clean task',
      '      when: true',
      '      ansible.builtin.ping:',
      '    - !vault |',
      '      $ANSIBLE_VAULT;1.1;AES256',
      '      3031',
      '',
    ].join('\n');
    const cleanAst = parseAnsibleDocument('file:///ws/site.yml', cleanDoc, 'playbook');
    expect(lintSemanticRules(cleanAst, registry)).toEqual([]);
  });
});

describe('lintSemanticRules — fast-skips, # noqa, options, resilience, and performance', () => {
  const registry = createTestMetadataRegistry();

  it('fast-skips templates, empty text, YAML syntax errors, and negative-guarded non-Ansible YAML', () => {
    expect(
      lintSemanticRules(makeAst('file:///ws/t.j2', 'template', { text: '{{a+b}}' }), registry),
    ).toEqual([]);
    expect(
      lintSemanticRules(
        makeAst('file:///ws/empty.yml', 'playbook', { text: '   \n\t\n' }),
        registry,
      ),
    ).toEqual([]);
    expect(
      lintSemanticRules(
        makeAst('file:///ws/broken.yml', 'playbook', { text: '- name: "unclosed\n  hosts: all\n' }),
        registry,
      ),
    ).toEqual([]);
    expect(
      lintSemanticRules(
        makeAst('file:///ws/.github/workflows/ci.yml', 'unknown', {
          text: 'on: push\njobs:\n  build:\n    runs-on: ${{matrix.os}}\n',
        }),
        registry,
      ),
    ).toEqual([]);
    expect(
      lintSemanticRules(
        makeAst('file:///ws/k8s.yml', 'unknown', {
          text: 'apiVersion: v1\nkind: ConfigMap\ndata:\n  v: "{{a+b}}"\n',
        }),
        registry,
      ),
    ).toEqual([]);
  });

  it('honors # noqa pragmas, profile levels, ruleOverrides, and projectConfig skipList / excludePaths', () => {
    const yamlText = [
      '---',
      '# noqa: key-order[play]',
      '- hosts: all',
      '  name: lower play # noqa: name[casing]',
      '  tasks:',
      '    # noqa: key-order[task] no-free-form[raw]',
      '    - when: "{{ cond }}" # noqa: no-jinja-when',
      '      copy: src=a dest=b',
      '      name: Task 1',
      '    - name: Task 2',
      '      ansible.builtin.debug:',
      '        msg: "{{a+b}}" # noqa: jinja',
      '    - name: lowercase unmasked',
      '      ansible.builtin.ping:',
      '',
    ].join('\n');

    const ast = parseAnsibleDocument('file:///ws/site.yml', yamlText, 'playbook');
    const diags = lintSemanticRules(ast, registry);
    expect(diags).toHaveLength(1);
    expect(diags[0]?.ruleId).toBe('name[casing]');
    expect(diags[0]?.message).toContain('lowercase unmasked');

    // Profile & ruleOverrides
    expect(lintSemanticRules(ast, registry, { profile: 'minimal' })).toEqual([]);
    const prod = lintSemanticRules(ast, registry, { profile: 'production' });
    expect(prod[0]?.severity).toBe('error');
    expect(lintSemanticRules(ast, registry, { ruleOverrides: { 'name[casing]': 'off' } })).toEqual(
      [],
    );

    // ProjectConfig skipList & excludePaths
    const cfgSkip: AnsibleProjectConfig = {
      rootDir: '/ws',
      ansibleLint: {
        skipList: ['name[casing]'],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: ['vendor/'],
      },
    };
    expect(lintSemanticRules(ast, registry, { projectConfig: cfgSkip })).toEqual([]);
    expect(
      lintSemanticRules(
        makeAst('file:///ws/vendor/site.yml', 'playbook', { text: '- name: bad\n  hosts: all\n' }),
        registry,
        { projectConfig: cfgSkip },
      ),
    ).toEqual([]);
  });

  it('evaluates 300-line clean and 50-violation playbooks within the < 20ms performance budget', () => {
    const cleanLines = ['- name: Large clean playbook', '  hosts: webservers', '  tasks:'];
    const dirtyLines = ['- hosts: webservers', '  name: Large dirty playbook', '  tasks:'];

    for (let i = 0; i < 60; i++) {
      cleanLines.push(
        `    - name: Clean task ${i}`,
        '      ansible.builtin.copy:',
        '        src: app.conf',
        `        dest: /etc/app-${i}.conf`,
        `        mode: "0644"`,
      );
    }
    for (let i = 0; i < 49; i++) {
      dirtyLines.push(
        '    - when: app_port == 8080',
        '      ansible.builtin.copy:',
        `        content: "PORT={{app_port}} UNIT=${i}"`,
        `        dest: /etc/app-${i}.conf`,
        '        mode: "0644"',
        `      name: Dirty task ${i}`,
      );
    }

    const cleanText = `${cleanLines.join('\n')}\n`;
    const dirtyText = `${dirtyLines.join('\n')}\n`;
    const cleanAst = parseAnsibleDocument('file:///ws/clean.yml', cleanText, 'playbook');
    const dirtyAst = parseAnsibleDocument('file:///ws/dirty.yml', dirtyText, 'playbook');

    for (let w = 0; w < 5; w++) {
      lintSemanticRules(cleanAst, registry);
      lintSemanticRules(dirtyAst, registry);
    }

    const cleanRuns: number[] = [];
    let cleanDiags: readonly LintDiagnostic[] = [];
    for (let s = 0; s < 5; s++) {
      const tClean = performance.now();
      cleanDiags = lintSemanticRules(cleanAst, registry);
      cleanRuns.push(performance.now() - tClean);
    }
    cleanRuns.sort((a, b) => a - b);
    expect(cleanDiags).toEqual([]);
    expect(cleanRuns[2] ?? 999).toBeLessThan(20);

    const dirtyRuns: number[] = [];
    let dirtyDiags: readonly LintDiagnostic[] = [];
    for (let s = 0; s < 5; s++) {
      const tDirty = performance.now();
      dirtyDiags = lintSemanticRules(dirtyAst, registry);
      dirtyRuns.push(performance.now() - tDirty);
    }
    dirtyRuns.sort((a, b) => a - b);
    expect(dirtyDiags.filter((d) => d.ruleId === 'key-order')).toHaveLength(50);
    expect(dirtyDiags.filter((d) => d.ruleId === 'jinja[spacing]')).toHaveLength(49);
    expect(dirtyRuns[2] ?? 999).toBeLessThan(20);
  });

  it('covers edge cases: escapes, special values, legacy exemptions, unknown kind, multi-play, trailing blanks, and skipList/warnList scopes', () => {
    const edgeRegistry = createTestMetadataRegistry();
    edgeRegistry.registerModule({
      fqcn: 'custom_direct_mod',
      shortName: 'custom_direct_mod',
      collection: 'custom',
      shortDescription: 'Direct custom module',
      description: 'Direct custom module',
      docUrl: 'https://example.com',
      options: {},
      returnFields: {},
    });

    // 1. Free-form escapes, Jinja args inside free-form, special YAML values, command unbalanced, legacy exempt
    const ffYaml = [
      '---',
      '- name: plain lowercase',
      '  tasks:',
      '    - name: "\\x61bc hex escape"',
      '      debug: \'msg="say \\"hi\\" $x" path=/tmp/my\\ dir extra={{ fn("a b", {\'\'k\'\': 1}) }}\'',
      '    - name: "\\U00000061bc U escape"',
      "      file: 'path=--- dest=.inf mode=1e5 state=dash-dash dash=- quote=\"a''b\"'",
      '    - name: "\\nstarts with newline"',
      '      custom_direct_mod: a=1',
      '    - name: Unknown short module kept as-is',
      '      totally_unknown_short: x=1',
      '    - name: Legacy raw exempt',
      '      ansible.legacy.raw: key=val echo 1',
      '    - name: Legacy meta exempt',
      '      ansible.legacy.meta: flush_handlers',
      '    - name: Command with unbalanced quote ignored',
      '      command: chdir="/unclosed echo hi',
      '    - name: Command with explicit cmd and extra token flags without quickfix',
      '      command: cmd="echo 1" extra',
      '    - name: Jinja in when edge cases',
      '      ansible.builtin.ping:',
      '      when:',
      '        - "{%- raw -%}{{ ok }}{%- endraw -%}"',
      '        - "{{ a }} }}"',
      '        - "{{ }}"',
      '        - "{# comment #}"',
      "        - \"{{ {'a': {'b': 1}}.a }}\"",
      "        - \"{{ 'a\\\\'b' }}\"",
      '        - "{{ val_ctrl }}"',
      '',
    ].join('\n');

    const safeFfYaml = ffYaml;
    const ffAst = parseAnsibleDocument('file:///ws/unknown.yml', safeFfYaml, 'unknown');
    const ffDiags = lintSemanticRules(ffAst, edgeRegistry);

    const nff = ffDiags.filter((d) => d.ruleId === 'no-free-form');
    expect(nff.length).toBeGreaterThanOrEqual(4);
    expect(applyDiagnosticFix(safeFfYaml, nff[0]!)).toContain('path: "/tmp/my dir"');
    expect(applyDiagnosticFix(safeFfYaml, nff[1]!)).toContain('path: "---"');
    expect(applyDiagnosticFix(safeFfYaml, nff[1]!)).toContain('dash: "-"');
    expect(applyDiagnosticFix(safeFfYaml, nff[2]!)).toContain('custom_direct_mod:\n        a: "1"');
    expect(applyDiagnosticFix(safeFfYaml, nff[3]!)).toContain(
      'totally_unknown_short:\n        x: "1"',
    );

    const casing = ffDiags.filter((d) => d.ruleId === 'name[casing]');
    expect(casing).toHaveLength(3);
    expect(applyDiagnosticFix(safeFfYaml, casing[0]!)).toContain('- name: Plain lowercase');
    expect(applyDiagnosticFix(safeFfYaml, casing[1]!)).toContain('- name: "Abc hex escape"');
    expect(applyDiagnosticFix(safeFfYaml, casing[2]!)).toContain('- name: "Abc U escape"');

    // 2. Multi-play key-order where tasks: moves to end, nested complex value types, placeholder collision, trailing blank lines
    const complexOrderYaml = [
      '---',
      '- hosts: all',
      '  tasks:',
      '    - when: true',
      '      tags:',
      '        - t1',
      '      vars: &anc',
      '        a: 1',
      '      extra_alias: *anc',
      '      flow_obj: { a: "{{x+1}}" }',
      '      shell: |',
      '        echo __ANSIBLE_LENS_KO_PH__',
      '      ping:',
      '      name: Complex task',
      '    - always:',
      '        - ansible.builtin.ping:',
      '      block:',
      '        - when: true',
      '          name: Inner block task',
      '      name: Block with blank tail',
      '',
      '  name: Play moving after tasks',
      '- hosts: db',
      '  name: Play two',
      '',
    ].join('\n');
    const complexAst = parseAnsibleDocument('file:///ws/site.yml', complexOrderYaml, 'playbook');
    const koDiags = lintSemanticRules(complexAst, edgeRegistry).filter(
      (d) => d.ruleId === 'key-order',
    );
    expect(koDiags).toHaveLength(5);
    expect(applyDiagnosticFix(complexOrderYaml, koDiags[0]!)).toContain(
      '- name: Play moving after tasks\n  hosts: all\n  tasks:',
    );
    expect(applyDiagnosticFix(complexOrderYaml, koDiags[1]!)).toContain(
      '    - name: Complex task\n      when: true',
    );
    expect(applyDiagnosticFix(complexOrderYaml, koDiags[2]!)).toContain(
      '    - name: Block with blank tail\n      block:',
    );

    // 3. skipList key-order[play] vs key-order[task], warnList + production, ruleOverrides info
    const scopedPlaySkip: AnsibleProjectConfig = {
      rootDir: '/ws',
      ansibleLint: {
        skipList: ['key-order[play]'],
        warnList: ['name[casing]'],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: [],
      },
    };
    const scopedDiags = lintSemanticRules(complexAst, edgeRegistry, {
      profile: 'production',
      projectConfig: scopedPlaySkip,
      ruleOverrides: { 'jinja[spacing]': 'info' },
    });
    expect(scopedDiags.filter((d) => d.ruleId === 'key-order')).toHaveLength(3);
    expect(scopedDiags.find((d) => d.ruleId === 'jinja[spacing]')?.severity).toBe('info');
    expect(scopedDiags.find((d) => d.ruleId === 'key-order')?.severity).toBe('error');

    const scopedTaskSkip: AnsibleProjectConfig = {
      rootDir: '/ws',
      ansibleLint: {
        skipList: ['key-order[task]'],
        warnList: ['key-order'],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: [],
      },
    };
    const taskSkippedDiags = lintSemanticRules(complexAst, edgeRegistry, {
      profile: 'production',
      projectConfig: scopedTaskSkip,
    });
    expect(taskSkippedDiags.filter((d) => d.ruleId === 'key-order')).toHaveLength(2);
    expect(taskSkippedDiags.find((d) => d.ruleId === 'key-order')?.severity).toBe('warning');

    // 4. Standalone handlers file & unknown tasks file & control-char YAML quoting in when
    const handlersAst = parseAnsibleDocument(
      'file:///ws/handlers/main.yml',
      '- when: "{{ h_cond }}"\n  name: restart app\n  ansible.builtin.ping:\n',
      'handlers',
    );
    const handlerDiags = lintSemanticRules(handlersAst, edgeRegistry);
    expect(handlerDiags.map((d) => d.ruleId).sort()).toEqual([
      'key-order',
      'name[casing]',
      'no-jinja-when',
    ]);

    const unknownTasksAst = makeAst('file:///ws/other.yml', 'unknown', {
      text: '- when: true\n  name: unknown kind task\n',
    });
    const unknownTasksDiags = lintSemanticRules(unknownTasksAst, edgeRegistry);
    expect(unknownTasksDiags.map((d) => d.ruleId).sort()).toEqual(['key-order', 'name[casing]']);
  });
});
