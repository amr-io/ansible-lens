import { Parser } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  applyTextEdits,
  formatAnsibleDocument,
  formatAnsibleRange,
} from '../../src/formatter/index.js';
import { OffsetIndex } from '../../src/parser/sourceMap.js';

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

const FRAGMENTS = [
  '---\n',
  '...\n',
  '- name: ',
  '  hosts: all\n',
  '  tasks:\n',
  '    - when: yes\n',
  '      debug:\n',
  '        msg: "{{x+1}}"\n',
  '        msg: {{ x }}\n',
  '      name: Task\n',
  '    - block:\n',
  '        - ping:\n',
  '      rescue:\n',
  '      always:\n',
  '  vars:\n',
  '    sec: !vault |\n      $ANSIBLE_VAULT;1.1;AES256\n      3132\n',
  '    unsafe_v: !unsafe "{{a+b}}"\n',
  '    m: {a:1,b:2}\n',
  '    l: [ 1, 2 ]\n',
  '    b: yes\n',
  '    q: "unclosed\n',
  '#comment\n',
  '# fmt: off\n',
  '# fmt: on\n',
  '# fmt: skip\n',
  '# prettier-ignore\n',
  '# noqa: key-order\n',
  '\t',
  '\r\n',
  '\n',
  '  ',
  '🚀\n',
  '&anc\n',
  '*anc\n',
  '{{ ',
  ' }}',
  '{% if x %}',
  '{ ',
];

const CURATED_ADVERSARIAL: readonly string[] = [
  '',
  '   \r\n\t  ',
  '# just a comment\n',
  '---\n',
  '...\n',
  '---\r\n- hosts: all\r\n  tasks:\r\n    - ping:\r\n',
  '- name: "unclosed\n  hosts: all\n',
  "- name: 'unclosed single\n",
  '- name: Play\n\thosts: all\n',
  '- name: Play\n  tasks:\n    - debug:\n        msg: {{ x }}\n',
  '- name: Play\n  tasks:\n    - debug:\n        msg: {{ a + b }}\n',
  '- name: Play\n  tasks:\n    - debug:\n        msg: {{ a }}: {{ b }}\n',
  '- name: Play\n  tasks:\n    - debug:\n        msg: [{{ a }}]\n',
  '- name: Play\n  vars:\n    bad: { a: 1\n',
  '- name: Play\n  vars:\n    bad: [1, 2\n',
  '- name: Play\n  vars:\n    bad: : :\n',
  '- name: Unicode 🚀\n  hosts: all\n  vars:\n    greeting: "héllo {{name|upper}} 🌍"\n',
  '\uFEFF---\n- name: BOM play\n  hosts: all\n',
  '- name: Vault\n  hosts: all\n  vars:\n    v: !vault |\n      $ANSIBLE_VAULT;1.1;AES256\n      313233\n',
  '- name: Unsafe\n  hosts: all\n  vars:\n    u: !unsafe "{{a+b}}"\n    um: !unsafe\n      k: yes\n      j: "{{x+1}}"\n',
  '- name: Deep\n  hosts: all\n  tasks:\n    - block:\n        - block:\n            - when: yes\n              name: Inner\n              ping:\n          when: no\n          name: Mid\n      name: Outer\n',
  '- ? when\n  : yes\n  name: Explicit key\n  hosts: all\n',
  '- name: Multi doc\n  hosts: all\n---\n- name: Doc 2\n  hosts: web\n',
  '- name: Empty block scalar\n  hosts: all\n  vars:\n    s: |\n',
  '- name: Keep chomp\n  hosts: all\n  vars:\n    s: |+\n      hi\n\n\n',
  '- name: Broken brace\n  hosts: all\n  vars:\n    x: {{{\n',
  '- name: Dup key\n  hosts: all\n  hosts: web\n',
  '- # c1\n  when: yes # c2\n  # c3\n  name: Comments everywhere # c4\n  hosts: all\n',
  '- ping:\n  # comment after empty val\n  name: After empty\n  hosts: all\n',
  '- debug:\n    msg: hi\n    # inside debug\n  name: After nested\n  hosts: all\n',
];

describe('CST formatter fuzz and resilience suite', () => {
  it('never throws, preserves edits invariant, and is idempotent across 120 deterministic fuzzed YAML+Jinja inputs', () => {
    const rand = mulberry32(20261205);

    for (let i = 0; i < 120; i++) {
      const len = 2 + Math.floor(rand() * 20);
      let doc = '- name: Fuzz\n  hosts: all\n';
      for (let j = 0; j < len; j++) {
        doc += FRAGMENTS[Math.floor(rand() * FRAGMENTS.length)] ?? '';
      }

      const uri = `file:///playbooks/fuzz_${i}.yml`;
      const res = formatAnsibleDocument(uri, doc, { forcedKind: 'playbook' });

      expect(typeof res.formattedText).toBe('string');
      expect(Array.isArray(res.edits)).toBe(true);
      expect(typeof res.changed).toBe('boolean');
      expect(applyTextEdits(doc, res.edits)).toBe(res.formattedText);

      if (res.skippedReason === 'syntax-error') {
        expect(res.changed).toBe(false);
        expect(res.edits).toEqual([]);
        expect(res.formattedText).toBe(doc);
      } else if (res.skippedReason === undefined) {
        expect(countYamlComments(res.formattedText)).toBe(countYamlComments(doc));
        const second = formatAnsibleDocument(uri, res.formattedText, { forcedKind: 'playbook' });
        expect(second.edits).toEqual([]);
        expect(second.changed).toBe(false);
        expect(second.formattedText).toBe(res.formattedText);
      }

      // Also exercise range formatting on arbitrary slices
      const idx = new OffsetIndex(doc);
      const lineCount = doc.split('\n').length;
      const sLine = Math.floor(rand() * lineCount);
      const eLine = Math.min(lineCount - 1, sLine + Math.floor(rand() * 4));
      const rangeRes = formatAnsibleRange(
        uri,
        doc,
        {
          start: { line: sLine, column: 0, offset: 0 },
          end: { line: eLine, column: 0, offset: idx.textLength },
        },
        { forcedKind: 'playbook' },
      );
      expect(applyTextEdits(doc, rangeRes.edits)).toBe(rangeRes.formattedText);
    }
  });

  it('handles 30 curated adversarial edge cases without exception or syntax-error corruption', () => {
    for (let i = 0; i < CURATED_ADVERSARIAL.length; i++) {
      const input = CURATED_ADVERSARIAL[i]!;
      const uri = `file:///playbooks/adversarial_${i}.yml`;
      const res = formatAnsibleDocument(uri, input, { forcedKind: 'playbook' });

      expect(applyTextEdits(input, res.edits)).toBe(res.formattedText);
      if (res.skippedReason === 'syntax-error') {
        expect(res.changed).toBe(false);
        expect(res.edits).toEqual([]);
        expect(res.formattedText).toBe(input);
      } else if (res.skippedReason === undefined) {
        expect(countYamlComments(res.formattedText)).toBe(countYamlComments(input));
        const second = formatAnsibleDocument(uri, res.formattedText, { forcedKind: 'playbook' });
        expect(second.edits).toEqual([]);
        expect(second.changed).toBe(false);
      }
    }
  });
});
