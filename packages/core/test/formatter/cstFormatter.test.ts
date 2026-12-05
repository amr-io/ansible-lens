import { CST, Parser } from 'yaml';
import { describe, expect, it } from 'vitest';
import type {
  AnsibleProjectConfig,
  FormatterOptions,
  SourceRange,
} from '../../src/contracts/types.js';
import { OffsetIndex } from '../../src/parser/sourceMap.js';
import {
  applyTextEdits,
  computeMinimalTextEdits,
  formatAnsibleDocument,
  formatAnsibleRange,
  formatJinjaSpacingInScalar,
  reorderAnsibleBlockMapItems,
  scanFormattingSuppressions,
} from '../../src/formatter/index.js';

function countYamlComments(text: string): number {
  let count = 0;
  const walk = (node: unknown): void => {
    if (node === null || node === undefined || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }
    const obj = node as Record<string, unknown>;
    if (obj['type'] === 'comment') {
      count += 1;
      return;
    }
    for (const val of Object.values(obj)) {
      if (val !== null && typeof val === 'object') {
        walk(val);
      }
    }
  };
  const tokens = Array.from(new Parser().parse(text));
  walk(tokens);
  return count;
}

function formatAndVerify(uri: string, text: string, options?: FormatterOptions) {
  const res = formatAnsibleDocument(uri, text, options);
  expect(applyTextEdits(text, res.edits)).toBe(res.formattedText);
  expect(res.changed).toBe(res.formattedText !== text);
  if (res.skippedReason === undefined) {
    expect(countYamlComments(res.formattedText)).toBe(countYamlComments(text));
    const second = formatAnsibleDocument(uri, res.formattedText, options);
    expect(second.edits).toEqual([]);
    expect(second.changed).toBe(false);
    expect(second.formattedText).toBe(res.formattedText);
  }
  return res;
}

function lineRange(text: string, startLine: number, endLine: number): SourceRange {
  const lines = text.split('\n');
  const idx = new OffsetIndex(text);
  let startOffset = 0;
  for (let i = 0; i < startLine && i < lines.length; i++) {
    startOffset += (lines[i]?.length ?? 0) + 1;
  }
  let endOffset = 0;
  for (let i = 0; i <= endLine && i < lines.length; i++) {
    if (i < endLine) {
      endOffset += (lines[i]?.length ?? 0) + 1;
    } else {
      endOffset += lines[i]?.length ?? 0;
    }
  }
  return {
    start: idx.positionAt(startOffset),
    end: idx.positionAt(endOffset),
  };
}

describe('formatter barrel exports', () => {
  it('re-exports all formatter engine and helper symbols', () => {
    expect(typeof formatAnsibleDocument).toBe('function');
    expect(typeof formatAnsibleRange).toBe('function');
    expect(typeof reorderAnsibleBlockMapItems).toBe('function');
    expect(typeof formatJinjaSpacingInScalar).toBe('function');
    expect(typeof computeMinimalTextEdits).toBe('function');
    expect(typeof applyTextEdits).toBe('function');
    expect(typeof scanFormattingSuppressions).toBe('function');
  });
});

describe('pre-format guards', () => {
  it('skips when disabled, empty, template, excluded, or non-ansible YAML', () => {
    const validPlaybook = '---\n- name: Play\n  hosts: all\n';

    const disabled = formatAnsibleDocument('file:///site.yml', validPlaybook, { enabled: false });
    expect(disabled).toEqual({
      formattedText: validPlaybook,
      edits: [],
      changed: false,
      skippedReason: 'disabled',
    });

    const empty = formatAnsibleDocument('file:///site.yml', '   \n\t \n');
    expect(empty.skippedReason).toBe('empty');
    expect(empty.changed).toBe(false);
    expect(empty.edits).toEqual([]);

    const j2 = formatAnsibleDocument('file:///templates/nginx.conf.j2', '{{a+b}}');
    expect(j2.skippedReason).toBe('template');
    expect(j2.changed).toBe(false);

    const forcedTemplate = formatAnsibleDocument('file:///site.yml', validPlaybook, {
      forcedKind: 'template',
    });
    expect(forcedTemplate.skippedReason).toBe('template');

    const projectConfig: AnsibleProjectConfig = {
      rootDir: '/workspace',
      ansibleLint: {
        skipList: [],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: ['vendor/', 'tests/fixtures/*.yml'],
      },
    };
    const excluded = formatAnsibleDocument(
      'file:///workspace/vendor/role/tasks/main.yml',
      '- name: t\n  ansible.builtin.ping:\n',
      { projectConfig },
    );
    expect(excluded.skippedReason).toBe('excluded');
    expect(excluded.changed).toBe(false);

    const dockerCompose = [
      'services:',
      '  web:',
      '    image:   nginx:latest',
      '    ports:',
      '    - "80:80"',
      '',
    ].join('\n');
    expect(formatAnsibleDocument('file:///docker-compose.yml', dockerCompose).skippedReason).toBe(
      'non-ansible',
    );
    expect(
      formatAnsibleDocument('file:///docker-compose.yml', dockerCompose, {
        hasWorkspaceAnsibleCfg: true,
      }).skippedReason,
    ).toBe('non-ansible');

    const githubWorkflow = [
      'on:',
      '  push:',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '',
    ].join('\n');
    expect(
      formatAnsibleDocument('file:///.github/workflows/ci.yml', githubWorkflow).skippedReason,
    ).toBe('non-ansible');

    const k8sDeployment = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name:   web',
      '',
    ].join('\n');
    expect(
      formatAnsibleDocument('file:///k8s-deployment.yml', k8sDeployment, {
        hasWorkspaceAnsibleCfg: true,
      }).skippedReason,
    ).toBe('non-ansible');

    const genericYaml = 'foo:   bar\nbaz: yes\n';
    expect(formatAnsibleDocument('file:///config.yml', genericYaml).skippedReason).toBe(
      'non-ansible',
    );
    const withCfg = formatAnsibleDocument('file:///config.yml', genericYaml, {
      hasWorkspaceAnsibleCfg: true,
    });
    expect(withCfg.skippedReason).toBeUndefined();
    expect(withCfg.changed).toBe(true);
  });

  it('aborts cleanly with syntax-error on invalid YAML and unquoted Jinja msg: {{ x }}', () => {
    const brokenCases = [
      '- name: "unclosed quote\n  hosts: all\n',
      '- name: Play\n\thosts: all\n',
      '- name: Play\n  vars:\n    bad: { a: 1\n',
      '- name: Play\n  tasks:\n    - name: Unquoted Jinja\n      ansible.builtin.debug:\n        msg: {{ x }}\n',
      '- name: Play\n  tasks:\n    - name: Unquoted Jinja expr\n      ansible.builtin.debug:\n        msg: {{ a + b }}\n',
      '- name: Play\n  tasks:\n    - name: Unquoted Jinja colon\n      ansible.builtin.debug:\n        msg: {{ a }}: {{ b }}\n',
      '- name: Play\n  tasks:\n    - name: Unquoted Jinja when\n      ansible.builtin.ping:\n      when: {{ foo }}\n',
    ];

    for (const input of brokenCases) {
      const res = formatAnsibleDocument('file:///site.yml', input);
      expect(res.skippedReason).toBe('syntax-error');
      expect(res.changed).toBe(false);
      expect(res.edits).toEqual([]);
      expect(res.formattedText).toBe(input);
    }
  });
});

describe('document-start, indentation, sequences, colons, and flow collections', () => {
  it('adds --- above top-of-file header comments and preserves existing --- below header comments', () => {
    const noDashWithHeader = [
      '# Header comment line 1',
      '# Header comment line 2',
      '- name: Play',
      '  hosts: all',
      '',
    ].join('\n');
    const res1 = formatAndVerify('file:///site.yml', noDashWithHeader);
    expect(res1.formattedText).toBe(
      [
        '---',
        '# Header comment line 1',
        '# Header comment line 2',
        '- name: Play',
        '  hosts: all',
        '',
      ].join('\n'),
    );

    const dashBelowHeader = [
      '# Header comment',
      '---',
      '',
      '- name: Play',
      '  hosts: all',
      '',
    ].join('\n');
    const res2 = formatAndVerify('file:///site.yml', dashBelowHeader);
    expect(res2.formattedText).toBe(dashBelowHeader);
    expect(res2.changed).toBe(false);

    const noDashDisabled = formatAndVerify('file:///site.yml', '- name: Play\n  hosts: all\n', {
      documentStart: false,
    });
    expect(noDashDisabled.formattedText).toBe('- name: Play\n  hosts: all\n');
    expect(noDashDisabled.changed).toBe(false);
  });

  it('normalizes indentation, sequence alignment, colons, and flow collections', () => {
    const input = [
      '---   ',
      '  - name:   Play 1',
      '    hosts :  all',
      '    vars :',
      '        nested:',
      '            k1:   v1',
      '            d_tight: {a: 1,b: 2}',
      '            d_extra: {  a :  1 ,  b :  2  }',
      '            d_empty: {   }',
      '            l_spaced: [ a, b ]',
      '            l_nocomma: [a,b]',
      '            l_empty: [  ]',
      '            nested_flow: { k: [1,2], m: { x: 1, y: 2 } }',
      '        flush_list:',
      '        - alpha',
      '        -   beta',
      '    tasks:',
      '    - name: Flush task',
      '      ansible.builtin.debug:',
      '          msg:   hi   ',
      '      when:',
      '      - true',
      '      - 1 == 1',
      '      ansible.builtin.ping :   ',
      '',
    ].join('\n');

    const expected = [
      '---',
      '- name: Play 1',
      '  hosts: all',
      '  vars:',
      '    nested:',
      '      k1: v1',
      '      d_tight: { a: 1, b: 2 }',
      '      d_extra: { a: 1, b: 2 }',
      '      d_empty: {}',
      '      l_spaced: [a, b]',
      '      l_nocomma: [a, b]',
      '      l_empty: []',
      '      nested_flow: { k: [1, 2], m: { x: 1, y: 2 } }',
      '    flush_list:',
      '      - alpha',
      '      - beta',
      '  tasks:',
      '    - name: Flush task',
      '      ansible.builtin.debug:',
      '        msg: hi',
      '      when:',
      '        - true',
      '        - 1 == 1',
      '      ansible.builtin.ping:',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(expected);
  });

  it('respects .yamllint indent-sequences: false and custom flow spacing', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  vars:',
      '    items:',
      '      - one',
      '      - two',
      '    m: { a: 1 }',
      '    l: [1, 2]',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input, {
      indentSequences: false,
      bracesSpacesInside: 0,
      bracketsSpacesInside: 1,
    });
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Play',
        '  hosts: all',
        '  vars:',
        '    items:',
        '    - one',
        '    - two',
        '    m: {a: 1}',
        '    l: [ 1, 2 ]',
        '',
      ].join('\n'),
    );
  });

  it('preserves anchors, aliases, merges, and multi-line flow collections cleanly', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  vars:',
      '    base:   &base_cfg',
      '        a: 1',
      '    derived:',
      '        <<: *base_cfg',
      '        ml_flow: {',
      '            x: 1,',
      '            y: 2',
      '        }',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Play',
        '  hosts: all',
        '  vars:',
        '    base: &base_cfg',
        '      a: 1',
        '    derived:',
        '      <<: *base_cfg',
        '      ml_flow: {',
        '        x: 1,',
        '        y: 2',
        '      }',
        '',
      ].join('\n'),
    );
  });
});

describe('yaml[truthy], jinja[spacing], comments, and blank lines', () => {
  it('normalizes unquoted truthy values while never touching keys, y/n, or quoted strings', () => {
    const input = [
      '---',
      '- name: Truthy test',
      '  hosts: all',
      '  gather_facts: no',
      '  become: yes',
      '  ignore_errors: Yes',
      '  check_mode: NO',
      '  diff: True',
      '  no_log: False',
      '  any_errors_fatal: FALSE',
      '  vars:',
      '    v_on: on',
      '    v_off: off',
      '    v_on_upper: ON',
      '    v_off_title: Off',
      '    v_true_upper: TRUE',
      '    v_y: y',
      '    v_n: n',
      "    v_sq: 'yes'",
      '    v_dq: "no"',
      '    on: push',
      '    yes: keep_key',
      '    no: keep_key_false',
      '    flow_vals: { a: yes, b: off, on: keep }',
      '    list_vals: [yes, no, "yes"]',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Truthy test',
        '  hosts: all',
        '  gather_facts: false',
        '  become: true',
        '  ignore_errors: true',
        '  check_mode: false',
        '  diff: true',
        '  no_log: false',
        '  any_errors_fatal: false',
        '  vars:',
        '    v_on: true',
        '    v_off: false',
        '    v_on_upper: true',
        '    v_off_title: false',
        '    v_true_upper: true',
        '    v_y: y',
        '    v_n: n',
        "    v_sq: 'yes'",
        '    v_dq: "no"',
        '    on: push',
        '    yes: keep_key',
        '    no: keep_key_false',
        '    flow_vals: { a: true, b: false, on: keep }',
        '    list_vals: [true, false, "yes"]',
        '',
      ].join('\n'),
    );
  });

  it('respects truthyAllowedValues and # noqa: yaml[truthy] / yaml-truthy', () => {
    const input = [
      '---',
      '- name: Truthy overrides',
      '  hosts: all',
      '  gather_facts: yes',
      '  become: on',
      '  ignore_errors: YES # noqa: yaml[truthy]',
      '  # noqa: yaml-truthy',
      '  check_mode: off',
      '  no_log: no # noqa',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input, {
      truthyAllowedValues: ['true', 'false', 'yes', 'no'],
    });
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Truthy overrides',
        '  hosts: all',
        '  gather_facts: yes',
        '  become: true',
        '  ignore_errors: YES # noqa: yaml[truthy]',
        '  # noqa: yaml-truthy',
        '  check_mode: off',
        '  no_log: no # noqa',
        '',
      ].join('\n'),
    );
  });

  it('normalizes Jinja spacing in single-line scalars while respecting ~ and # noqa: jinja', () => {
    const input = [
      '---',
      '- name: Jinja spacing',
      '  hosts: all',
      '  tasks:',
      '    - name: Print',
      '      ansible.builtin.debug:',
      '        msg: "{{var|upper}} {{a+b}} {{-x-}} {%if a==b%}ok{%endif%}"',
      "        sq: '{{foo|default(1)}}'",
      "        dict_lit: \"{{{'k':'v'}}}\"",
      '        tilde_skip: "{{a~b}} {{c+d}}"',
      '        raw_keep: "{% raw %}{{no_touch}}{% endraw %} {#comment#}"',
      '        noqa_jinja: "{{x+y}}" # noqa: jinja[spacing]',
      '        noqa_parent: "{{x+y}}" # noqa: jinja',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Jinja spacing',
        '  hosts: all',
        '  tasks:',
        '    - name: Print',
        '      ansible.builtin.debug:',
        '        msg: "{{ var | upper }} {{ a + b }} {{- x -}} {% if a == b %}ok{% endif %}"',
        "        sq: '{{ foo | default(1) }}'",
        "        dict_lit: \"{{ {'k': 'v'} }}\"",
        '        tilde_skip: "{{a~b}} {{c+d}}"',
        '        raw_keep: "{% raw %}{{no_touch}}{% endraw %} {#comment#}"',
        '        noqa_jinja: "{{x+y}}" # noqa: jinja[spacing]',
        '        noqa_parent: "{{x+y}}" # noqa: jinja',
        '',
      ].join('\n'),
    );
  });

  it('formats comments (#foo -> # foo, ##foo -> ## foo) while preserving #, ####, #!, #cloud-config, and extra spaces after #', () => {
    const input = [
      '#!/usr/bin/env ansible-playbook',
      '#cloud-config',
      '---',
      '#no_space_top',
      '##double_hash_no_space',
      '####',
      '#',
      '- name: Comments   ',
      '  hosts: all',
      '  vars:',
      '    a: 1 #inline_1sp   ',
      '    b: 2    #   preserve_after',
      '  tasks:',
      '    #task_comment',
      '  # misaligned_2sp',
      '      # misaligned_6sp',
      '    - name: Ping',
      '      ansible.builtin.ping:',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(
      [
        '#!/usr/bin/env ansible-playbook',
        '#cloud-config',
        '---',
        '# no_space_top',
        '## double_hash_no_space',
        '####',
        '#',
        '- name: Comments',
        '  hosts: all',
        '  vars:',
        '    a: 1 # inline_1sp',
        '    b: 2 #   preserve_after',
        '  tasks:',
        '    # task_comment',
        '    # misaligned_2sp',
        '    # misaligned_6sp',
        '    - name: Ping',
        '      ansible.builtin.ping:',
        '',
      ].join('\n'),
    );
  });

  it('normalizes CRLF, trailing spaces, blank lines between plays/tasks/flow, and EOF newline', () => {
    const input = [
      '---\r',
      '- name: Play 1\r',
      '  hosts: all\r',
      '  tasks:\r',
      '    - name: T1\r',
      '      ansible.builtin.ping:\r',
      '\r',
      '\r',
      '    - name: T2\r',
      '      ansible.builtin.ping:\r',
      '\r',
      '\r',
      '- name: Play 2\r',
      '  hosts: all\r',
      '  tasks: []\r',
      '\r',
      '- name: Play 3\r',
      '  hosts: all\r',
      '  tasks: []\r',
      '\r',
      '\r',
      '\r',
      '- name: Play 4\r',
      '  hosts: all\r',
      '\r',
      '\r',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Play 1',
        '  hosts: all',
        '  tasks:',
        '    - name: T1',
        '      ansible.builtin.ping:',
        '',
        '    - name: T2',
        '      ansible.builtin.ping:',
        '',
        '',
        '- name: Play 2',
        '  hosts: all',
        '  tasks: []',
        '',
        '- name: Play 3',
        '  hosts: all',
        '  tasks: []',
        '',
        '- name: Play 4',
        '  hosts: all',
        '',
      ].join('\n'),
    );

    const noEofNl = '---\n- name: Play\n  hosts: all';
    expect(formatAndVerify('file:///site.yml', noEofNl).formattedText).toBe(
      '---\n- name: Play\n  hosts: all\n',
    );
  });
});

describe('keyOrder and comment/blank attachment (Blind-Spot #2)', () => {
  it('reorders play, task, handler, and nested block/rescue/always keys canonically while preserving non-canonical relative order', () => {
    const input = [
      '---',
      '- hosts: all',
      '  gather_facts: false',
      '  name: Play 1',
      '  handlers:',
      '    - listen: restart',
      '      ansible.builtin.service:',
      '        name: nginx',
      '        state: restarted',
      '      name: Restart nginx',
      '  tasks:',
      '    - when: true',
      '      ansible.builtin.copy:',
      '        dest: /tmp/a',
      '        content: hi',
      '        mode: "0644"',
      '      register: copy_res',
      '      name: Copy file',
      '    - always:',
      '        - ansible.builtin.ping:',
      '          name: Always task',
      '      rescue:',
      '        - ansible.builtin.ping:',
      '          name: Rescue task',
      '      block:',
      '        - when: true',
      '          ansible.builtin.ping:',
      '          name: Block task',
      '      tags:',
      '        - btag',
      '      when: true',
      '      name: Outer block',
      '',
    ].join('\n');

    const expected = [
      '---',
      '- name: Play 1',
      '  hosts: all',
      '  gather_facts: false',
      '  handlers:',
      '    - name: Restart nginx',
      '      listen: restart',
      '      ansible.builtin.service:',
      '        name: nginx',
      '        state: restarted',
      '  tasks:',
      '    - name: Copy file',
      '      when: true',
      '      ansible.builtin.copy:',
      '        dest: /tmp/a',
      '        content: hi',
      '        mode: "0644"',
      '      register: copy_res',
      '    - name: Outer block',
      '      tags:',
      '        - btag',
      '      when: true',
      '      block:',
      '        - name: Block task',
      '          when: true',
      '          ansible.builtin.ping:',
      '      rescue:',
      '        - name: Rescue task',
      '          ansible.builtin.ping:',
      '      always:',
      '        - name: Always task',
      '          ansible.builtin.ping:',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(expected);
  });

  it('never reorders vars/module maps and preserves all inline & leading comments when keys reorder', () => {
    const input = [
      '---',
      '- name: Comment preservation',
      '  hosts: all',
      '  vars:',
      '    zebra: 1',
      '    alpha: 2',
      '  tasks:',
      '    - # comment before when',
      '      when: true  # inline on when',
      '',
      '      # comment before module',
      '      ansible.builtin.copy:  # inline on module',
      '        dest: /tmp/x',
      '        content: ok',
      '',
      '      # comment before name',
      '      name: Task 1  # inline on name',
      '    - ansible.builtin.ping:',
      '      # comment attached to name',
      '      name: Task 2',
      '    - ansible.builtin.debug:',
      '        msg: hi',
      '        # comment inside debug',
      '      name: Task 3',
      '    - when: true',
      '      name: Task 4 no eof nl',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(countYamlComments(res.formattedText)).toBe(countYamlComments(input));
    expect(res.formattedText).toContain('# inline on name');
    expect(res.formattedText).toContain('# inline on when');
    expect(res.formattedText).toContain('# inline on module');
    expect(res.formattedText).toContain('# comment before module');
    expect(res.formattedText).toContain('# comment before name');
    expect(res.formattedText).toContain('# comment attached to name');
    expect(res.formattedText).toContain('# comment inside debug');
    expect(res.formattedText).toContain('# comment before when');
    // Must never create invalid `- # comment` followed by `name:` on a separate line when lifted:
    expect(res.formattedText).not.toMatch(/-\s+#/);
    // Must lift leading comment of moved item[0] cleanly before `- name:`:
    expect(res.formattedText).toContain(
      '    # comment before name\n    - name: Task 1 # inline on name',
    );
    expect(res.formattedText).toContain('    # comment attached to name\n    - name: Task 2');
    // Vars map keys must NOT be reordered:
    expect(res.formattedText.indexOf('zebra: 1')).toBeLessThan(
      res.formattedText.indexOf('alpha: 2'),
    );
    // EOF task reordered cleanly:
    expect(res.formattedText).toContain('    - name: Task 4 no eof nl\n      when: true\n');
  });

  it('respects # noqa: key-order, # noqa: key-order[task], and # noqa: key-order[play]', () => {
    const input = [
      '---',
      '- hosts: all # noqa: key-order[play]',
      '  name: Play stays as-is',
      '  tasks:',
      '    - when: true # noqa: key-order[task]',
      '      name: Task 1 stays as-is',
      '    - when: true',
      '      name: Task 2 stays as-is # noqa: key-order',
      '    - when: true',
      '      name: Task 3 reorders',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(
      [
        '---',
        '- hosts: all # noqa: key-order[play]',
        '  name: Play stays as-is',
        '  tasks:',
        '    - when: true # noqa: key-order[task]',
        '      name: Task 1 stays as-is',
        '    - when: true',
        '      name: Task 2 stays as-is # noqa: key-order',
        '    - name: Task 3 reorders',
        '      when: true',
        '',
      ].join('\n'),
    );
  });
});

describe('blind-spot opaque protections and suppressions', () => {
  it('keeps !vault, !unsafe, block scalars, and long lines intact', () => {
    const longText = 'word '.repeat(45).trim();
    const input = [
      '---',
      '- name: Opaque and long lines',
      '  hosts: all',
      '  vars:',
      '    vault_secret: !vault |',
      '      $ANSIBLE_VAULT;1.1;AES256',
      '      313233343536   ',
      '      37383930',
      "    unsafe_str: !unsafe '{{no_touch+1}}'",
      '    unsafe_map: !unsafe {  a: yes , b: "{{no_touch}}"  }',
      '    script_block: |-',
      '      #!/bin/bash',
      '      echo {{no_wrap_here}}   ',
      '    keep_block: |+',
      '      trailing blank kept',
      '',
      '',
      `    very_long: "${longText}"`,
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input, { lineLength: 80 });
    expect(res.formattedText).toBe(input);
    expect(res.changed).toBe(false);
  });

  it('proportionally shifts non-tagged BlockScalar when parent mapping shifts indent', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  tasks:',
      '  - name: Shell script',
      '    ansible.builtin.shell: |',
      '      echo "one"',
      '        echo "two"',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Play',
        '  hosts: all',
        '  tasks:',
        '    - name: Shell script',
        '      ansible.builtin.shell: |',
        '        echo "one"',
        '          echo "two"',
        '',
      ].join('\n'),
    );
  });

  it('honors # fmt: off/on, # fmt: skip, and # prettier-ignore', () => {
    const input = [
      '---',
      '- name: Suppressions',
      '  hosts: all',
      '  vars:',
      '    # fmt: off',
      '    bad_a:   yes',
      '    bad_b:   {a:1,b:2}   ',
      '',
      '',
      '    # fmt: on',
      '    fixed_c:   yes',
      '    skipped_d:   no # fmt: skip',
      '    # fmt: skip',
      '    skipped_e:   yes',
      '    # prettier-ignore',
      '    ignored_map: {  x:   yes , y: "{{a+b}}"  }',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///site.yml', input);
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Suppressions',
        '  hosts: all',
        '  vars:',
        '    # fmt: off',
        '    bad_a:   yes',
        '    bad_b:   {a:1,b:2}   ',
        '',
        '',
        '    # fmt: on',
        '    fixed_c: true',
        '    skipped_d:   no # fmt: skip',
        '    # fmt: skip',
        '    skipped_e:   yes',
        '    # prettier-ignore',
        '    ignored_map: {  x:   yes , y: "{{a+b}}"  }',
        '',
      ].join('\n'),
    );
  });

  it('formats a 300-line playbook in under 20ms', () => {
    const lines: string[] = [
      '# Production web tier deployment',
      '- hosts: webservers',
      '  name: Deploy web application',
      '  become: yes',
      '  vars:',
      '    app_port: 8080',
      '    app_workers: 4',
      '    enabled_modules: [ssl, headers, proxy]',
      '',
      '  tasks:',
    ];
    for (let i = 0; i < 35; i++) {
      if (i % 5 === 0) {
        lines.push('    - when: yes');
        lines.push(`      #Configure script ${i}`);
        lines.push('      ansible.builtin.copy:');
        lines.push(`        dest: /etc/app/service_${i}.conf`);
        lines.push('        content: |');
        lines.push(`          worker_processes {{ worker_${i} }};`);
        lines.push(`          listen {{ port_${i} }};`);
        lines.push('          ssl on;');
        lines.push(`      msg:   "{{worker_${i}+1}}"`);
        lines.push(`      name: Configure service ${i}`);
        lines.push('');
      } else {
        lines.push(`    - name: Ensure package ${i}`);
        lines.push('      ansible.builtin.apt:');
        lines.push(`        name: pkg-${i}`);
        lines.push('        state: present');
        lines.push('      when: true');
        lines.push('');
      }
    }
    lines.push('  handlers:');
    for (let h = 0; h < 9; h++) {
      lines.push(`    - listen: reload svc ${h}`);
      lines.push('      ansible.builtin.service:');
      lines.push(`        name: svc-${h}`);
      lines.push('        state: restarted');
      lines.push(`      name: Restart service ${h}`);
      lines.push('');
    }
    expect(lines.length).toBeGreaterThanOrEqual(300);
    const text = lines.join('\n') + '\n';

    // Warmup passes for V8 JIT stability (including under v8 coverage instrumentation)
    for (let w = 0; w < 10; w++) {
      formatAnsibleDocument('file:///warmup.yml', text);
    }

    const samples: number[] = [];
    let changed = false;
    for (let s = 0; s < 5; s++) {
      const start = performance.now();
      const res = formatAnsibleDocument('file:///large.yml', text);
      samples.push(performance.now() - start);
      changed = res.changed;
    }
    samples.sort((a, b) => a - b);
    const medianMs = samples[Math.floor(samples.length / 2)]!;

    expect(changed).toBe(true);
    expect(medianMs).toBeLessThan(20);
  });
});

describe('formatAnsibleRange', () => {
  it('formats and reorders a full task within range while leaving lines outside range untouched', () => {
    const input = [
      '- hosts:   all',
      '  name: Play',
      '  tasks:',
      '    - when: yes',
      '      ansible.builtin.debug:',
      '        msg:   "{{x+1}}"',
      '      name: Task 1',
      '    - when:   no',
      '      name: Task 2',
    ].join('\n');

    // Lines 3..6 are Task 1 completely
    const range = lineRange(input, 3, 6);
    const res = formatAnsibleRange('file:///site.yml', input, range);

    expect(res.changed).toBe(true);
    expect(applyTextEdits(input, res.edits)).toBe(res.formattedText);
    for (const edit of res.edits) {
      expect(edit.range.start.line).toBeGreaterThanOrEqual(3);
      expect(edit.range.start.line).toBeLessThanOrEqual(6);
    }
    expect(res.formattedText).toBe(
      [
        '- hosts:   all',
        '  name: Play',
        '  tasks:',
        '    - name: Task 1',
        '      when: true',
        '      ansible.builtin.debug:',
        '        msg: "{{ x + 1 }}"',
        '    - when:   no',
        '      name: Task 2',
      ].join('\n'),
    );
  });

  it('never reorders keys of a task when only a partial subset of its lines is selected', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  tasks:',
      '    - when: yes',
      '      ansible.builtin.debug:',
      '        msg:   "{{x+1}}"',
      '      name: Partial Task',
      '',
    ].join('\n');

    // Select only lines 5..6 (`ansible.builtin.debug:` and `msg:`)
    const partialRange = lineRange(input, 5, 6);
    const res = formatAnsibleRange('file:///site.yml', input, partialRange);

    expect(res.changed).toBe(true);
    expect(applyTextEdits(input, res.edits)).toBe(res.formattedText);
    expect(res.formattedText).toBe(
      [
        '---',
        '- name: Play',
        '  hosts: all',
        '  tasks:',
        '    - when: yes',
        '      ansible.builtin.debug:',
        '        msg: "{{ x + 1 }}"',
        '      name: Partial Task',
        '',
      ].join('\n'),
    );
  });
});

describe('projectConfig integration (.ansible-lint + .yamllint)', () => {
  it('applies skip_list and .yamllint rules seamlessly', () => {
    const projectConfig: AnsibleProjectConfig = {
      rootDir: '/proj',
      ansibleLint: {
        skipList: ['key-order[task]', 'key-order[play]'],
        warnList: [],
        enableList: [],
        writeList: [],
        writeExcludeList: [],
        excludePaths: [],
      },
      yamllint: {
        documentStartPresent: false,
        truthyDisabled: true,
        indentSpaces: 4,
      },
    };

    const input = ['- hosts: all', '  name: Play', '  become: yes', '  vars:', '    a: 1', ''].join(
      '\n',
    );

    const res = formatAndVerify('file:///proj/site.yml', input, { projectConfig });
    expect(res.formattedText).toBe(
      ['- hosts: all', '  name: Play', '  become: yes', '  vars:', '      a: 1', ''].join('\n'),
    );
  });
});

describe('keyOrder standalone & CST edge cases', () => {
  it('supports standalone reorderAnsibleBlockMapItems with automatic kind inference and var skipping', () => {
    const playbookInput = [
      '- tasks:',
      '    - when: true',
      '      name: Nested Task',
      '  hosts: all',
      '  name: Play 1',
      '',
    ].join('\n');
    const pbTokens = Array.from(new Parser().parse(playbookInput));
    expect(reorderAnsibleBlockMapItems(pbTokens)).toBe(true);
    const pbOut = pbTokens.map((t) => CST.stringify(t)).join('');
    expect(pbOut).toBe(
      [
        '- name: Play 1',
        '  tasks:',
        '    - name: Nested Task',
        '      when: true',
        '  hosts: all',
        '',
      ].join('\n'),
    );

    const tasksInput = [
      '- # inline comment on dash',
      '  when: true',
      '  # comment above name',
      '  name: Dash comment task',
      '',
      '- tags: [a, b]',
      '  shell: |',
      '    echo hi',
      '  empty_key:',
      '    # trailing own-line comment under empty key',
      '  name: Block scalar task',
      '',
      '',
    ].join('\n');
    const taskTokens = Array.from(new Parser().parse(tasksInput));
    expect(reorderAnsibleBlockMapItems(taskTokens)).toBe(true);
    const taskOut = taskTokens.map((t) => CST.stringify(t)).join('');
    expect(countYamlComments(taskOut)).toBe(countYamlComments(tasksInput));
    expect(taskOut).toContain('# inline comment on dash\n');
    expect(taskOut).toContain('# comment above name\n- name: Dash comment task');
    expect(taskOut).toContain('- name: Block scalar task');

    // Never reorders role-vars or already-ordered maps
    const varsTokens = Array.from(new Parser().parse('when: true\nname: Var\n'));
    expect(reorderAnsibleBlockMapItems(varsTokens, { documentKind: 'role-vars' })).toBe(false);
  });

  it('respects standalone range, # noqa, # fmt: off, and !vault on sequence items', () => {
    const input = [
      '- hosts: all',
      '  tasks:',
      '    - when: true',
      '      block:',
      '        - shell: |',
      '',
      '          when: true',
      '          name: Inner',
      '      rescue:',
      '        - debug:',
      '            msg: err',
      '          name: Rescue',
      '      always:',
      '        - debug:',
      '            msg: done',
      '          name: Always',
      '      name: Block container',
      '    - !vault |',
      '      $ANSIBLE_VAULT;1.1;AES256',
      '    - when: true # fmt: off',
      '      name: Suppressed task',
      '    - when: true # noqa: key-order[task]',
      '      name: Noqa task',
      '',
    ].join('\n');

    const tokens = Array.from(new Parser().parse(input));
    const fullBlockRange = lineRange(input, 2, 16);
    expect(reorderAnsibleBlockMapItems(tokens, { range: fullBlockRange })).toBe(true);
    const out = tokens.map((t) => CST.stringify(t)).join('');
    expect(out.indexOf('name: Block container')).toBeLessThan(out.indexOf('block:'));
    expect(out.indexOf('always:')).toBeGreaterThan(out.indexOf('rescue:'));
    expect(out.indexOf('when: true # fmt: off')).toBeLessThan(out.indexOf('name: Suppressed task'));
    expect(out.indexOf('when: true # noqa: key-order[task]')).toBeLessThan(
      out.indexOf('name: Noqa task'),
    );
  });
});

describe('additional CST edge cases & options', () => {
  it('handles multi-doc streams, %YAML directive, #!, #cloud-config, doc-end (...), and emptyLinesMax', () => {
    const shebangInput = [
      '#!/usr/bin/env ansible-playbook',
      '',
      '- name: Shebang play',
      '  hosts: all',
      '...',
    ].join('\n');
    const shebangRes = formatAndVerify('file:///pb.yml', shebangInput);
    expect(shebangRes.formattedText).toBe(
      [
        '#!/usr/bin/env ansible-playbook',
        '---',
        '- name: Shebang play',
        '  hosts: all',
        '...',
        '',
      ].join('\n'),
    );

    const cloudInput = ['#cloud-config', '- name: Cloud', '  hosts: all', ''].join('\n');
    const cloudRes = formatAndVerify('file:///pb.yml', cloudInput);
    expect(cloudRes.formattedText).toBe(
      ['#cloud-config', '---', '- name: Cloud', '  hosts: all', ''].join('\n'),
    );

    const directiveInput = [
      '%YAML 1.2',
      '---',
      '- hosts:   all',
      '  name: First doc',
      '...',
      '---',
      '- hosts: localhost',
      '  name: Second doc',
    ].join('\n');
    const dirRes = formatAndVerify('file:///pb.yml', directiveInput, {
      documentStart: true,
      emptyLinesMax: 0,
    });
    expect(dirRes.formattedText).toContain('%YAML 1.2\n---');
    expect(dirRes.formattedText.endsWith('\n')).toBe(true);
  });

  it('handles block-scalar left shifts, tagged !vault indent safety, empty block scalars, and sequences', () => {
    const input = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  tasks:',
      '      - #dash-comment',
      '        name: Script task',
      '        ansible.builtin.shell: |',
      '            echo one',
      '            echo two',
      '        ansible.builtin.debug:',
      '          msg: |',
      '        nested_list:',
      '            -   [a , b ]',
      '            -   |',
      '                  inside seq',
      '            -   a: 1',
      '        secret: !vault |',
      '              $ANSIBLE_VAULT;1.1;AES256',
      '              3031',
      '      # prettier-ignore',
      '      - when:   yes',
      '        name:   Ignored seq item',
      '',
      '',
      '',
      '- name: Play two',
      '  hosts: localhost',
      '',
      '',
      '- name: Play three',
      '  hosts: localhost',
      '',
    ].join('\n');

    const res = formatAndVerify('file:///tasks/main.yml', input, {
      commentsRequireSpace: true,
      commentsMinSpacesFromContent: 2,
    });
    expect(res.formattedText).toContain('    -  # dash-comment\n      name: Script task');
    expect(res.formattedText).toContain('          echo one\n          echo two');
    expect(res.formattedText).toContain(
      'secret: !vault |\n              $ANSIBLE_VAULT;1.1;AES256',
    );
    expect(res.formattedText).toContain('# prettier-ignore\n      - when:   yes');
    // 3 blank lines before Play two collapse to 1, while exactly 2 blank lines before Play three remain 2
    expect(res.formattedText).toContain('Ignored seq item\n\n- name: Play two');
    expect(res.formattedText).toContain('hosts: localhost\n\n\n- name: Play three');

    // Right-shifted parent mapping that would collide with tagged !vault shifts payload safely
    const vaultShiftInput = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  tasks:',
      '  - name: Vault task',
      '    secret: !vault |',
      '     $ANSIBLE_VAULT;1.1;AES256',
      '',
    ].join('\n');
    const vaultShiftRes = formatAndVerify('file:///pb.yml', vaultShiftInput);
    expect(vaultShiftRes.formattedText).toContain(
      '      secret: !vault |\n       $ANSIBLE_VAULT;1.1;AES256',
    );
  });

  it('handles explicit keys, root flow/scalar/block-scalar, reversed range, and disabled comment spacing', () => {
    const explicitInput = [
      '---',
      '- name: Play',
      '  hosts: all',
      '  vars:',
      '    ? foo',
      '    : bar',
      '    #fmt-off stays unspaced when disabled',
      '    items: [1, 2]',
    ].join('\n');
    const explicitRes = formatAndVerify('file:///site.yml', explicitInput, {
      commentsRequireSpace: false,
    });
    expect(explicitRes.formattedText).toContain('#fmt-off stays unspaced when disabled');
    expect(explicitRes.formattedText).toContain('? foo');

    // Reversed range returns unchanged
    const revRes = formatAnsibleRange('file:///site.yml', explicitInput, {
      start: { line: 4, column: 0, offset: 0 },
      end: { line: 2, column: 0, offset: 0 },
    });
    expect(revRes.changed).toBe(false);

    // Root flow-collection & root block-scalar & root scalar with forcedKind
    const rootFlow = formatAndVerify('file:///site.yml', '{  a:  yes  }', {
      forcedKind: 'playbook',
      documentStart: false,
    });
    expect(rootFlow.formattedText).toBe('{ a: true }\n');

    const rootScalar = formatAndVerify('file:///site.yml', 'yes', {
      forcedKind: 'playbook',
      documentStart: false,
    });
    expect(rootScalar.formattedText).toBe('true\n');

    const rootBlock = formatAndVerify('file:///site.yml', '|\n  hello\n', {
      forcedKind: 'playbook',
      documentStart: false,
    });
    expect(rootBlock.formattedText).toBe('|\n  hello\n');
  });
});
