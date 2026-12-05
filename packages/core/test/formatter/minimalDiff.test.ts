import { describe, expect, it } from 'vitest';
import { applyTextEdits, computeMinimalTextEdits } from '../../src/formatter/minimalDiff.js';

describe('minimalDiff', () => {
  it('returns an empty edit list when original equals formatted', () => {
    const text = '---\n- name: Play\n  hosts: all\n';
    expect(computeMinimalTextEdits(text, text)).toEqual([]);
    expect(computeMinimalTextEdits('', '')).toEqual([]);
  });

  it('computes exact minimal edits for empty-to-nonempty, nonempty-to-empty, and EOF newline fixes', () => {
    const emptyToText = computeMinimalTextEdits('', '---\n');
    expect(emptyToText).toHaveLength(1);
    expect(emptyToText[0]?.range.start).toEqual({ line: 0, column: 0, offset: 0 });
    expect(emptyToText[0]?.range.end).toEqual({ line: 0, column: 0, offset: 0 });
    expect(applyTextEdits('', emptyToText)).toBe('---\n');

    const textToEmpty = computeMinimalTextEdits('---\n', '');
    expect(textToEmpty).toHaveLength(1);
    expect(applyTextEdits('---\n', textToEmpty)).toBe('');

    const origNoEof = '---\n- hosts: all';
    const fmtEof = '---\n- hosts: all\n';
    const eofEdits = computeMinimalTextEdits(origNoEof, fmtEof);
    expect(eofEdits).toHaveLength(1);
    expect(eofEdits[0]?.range.start.line).toBe(1);
    expect(applyTextEdits(origNoEof, eofEdits)).toBe(fmtEof);
  });

  it('preserves CRLF and mixed line endings accurately with exact OffsetIndex coordinates', () => {
    const orig = '---\r\n- name: Play\r\n  hosts:   all\r\n  tasks:\r\n    - ping:\r\n';
    const fmt = '---\r\n- name: Play\r\n  hosts: all\r\n  tasks:\r\n    - ping:\r\n';
    const edits = computeMinimalTextEdits(orig, fmt);

    expect(edits).toHaveLength(1);
    expect(edits[0]?.range.start).toEqual({
      line: 2,
      column: 0,
      offset: '---\r\n- name: Play\r\n'.length,
    });
    expect(edits[0]?.range.end).toEqual({
      line: 3,
      column: 0,
      offset: '---\r\n- name: Play\r\n  hosts:   all\r\n'.length,
    });
    expect(applyTextEdits(orig, edits)).toBe(fmt);
  });

  it('splits non-adjacent changed lines in a 300-line playbook into separate minimal hunks', () => {
    const origLines: string[] = ['---', '- name: Large playbook', '  hosts: all', '  tasks:'];
    for (let i = 0; i < 296; i++) {
      origLines.push(`    - name: Task ${i}`);
      origLines.push('      ansible.builtin.debug:');
      origLines.push(`        msg: "item ${i}"`);
    }
    const fmtLines = [...origLines];
    // Mutate line 2 (near top) and line 880 (near bottom)
    origLines[2] = '  hosts:   all';
    const targetIdx = origLines.length - 5;
    origLines[targetIdx] = '        msg:   "{{x}}"';
    fmtLines[targetIdx] = '        msg: "{{ x }}"';

    const original = origLines.join('\n') + '\n';
    const formatted = fmtLines.join('\n') + '\n';

    const startMs = performance.now();
    const edits = computeMinimalTextEdits(original, formatted);
    const elapsedMs = performance.now() - startMs;

    expect(edits).toHaveLength(2);
    expect(edits[0]?.range.start.line).toBe(2);
    expect(edits[1]?.range.start.line).toBe(targetIdx);
    expect(edits[0]!.range.end.offset).toBeLessThan(edits[1]!.range.start.offset);
    expect(applyTextEdits(original, edits)).toBe(formatted);
    expect(elapsedMs).toBeLessThan(20);
  });

  it('handles pure insertions, deletions, and key reorder hunks accurately', () => {
    const orig = [
      '---',
      '- hosts: all',
      '  name: Reordered play',
      '  tasks:',
      '    - name: Task 1',
      '',
      '',
      '    - name: Task 2',
      '      ansible.builtin.ping:',
      '',
    ].join('\n');

    const fmt = [
      '---',
      '- name: Reordered play',
      '  hosts: all',
      '  tasks:',
      '    - name: Task 1',
      '',
      '    - name: Task 2',
      '      ansible.builtin.ping:',
      '',
    ].join('\n');

    const edits = computeMinimalTextEdits(orig, fmt);
    expect(edits).toHaveLength(2);
    expect(applyTextEdits(orig, edits)).toBe(fmt);
  });

  it('applyTextEdits applies reverse-ordered and adjacent non-overlapping edits deterministically', () => {
    const text = 'abcdef';
    const applied = applyTextEdits(text, [
      {
        range: {
          start: { line: 0, column: 0, offset: 0 },
          end: { line: 0, column: 2, offset: 2 },
        },
        newText: 'AB',
      },
      {
        range: {
          start: { line: 0, column: 2, offset: 2 },
          end: { line: 0, column: 4, offset: 4 },
        },
        newText: 'CD',
      },
      {
        range: {
          start: { line: 0, column: 6, offset: 6 },
          end: { line: 0, column: 6, offset: 6 },
        },
        newText: '!',
      },
    ]);
    expect(applied).toBe('ABCD' + 'ef!');
  });

  it('applyTextEdits throws on overlapping edits instead of silently corrupting text', () => {
    expect(() =>
      applyTextEdits('abcdef', [
        {
          range: {
            start: { line: 0, column: 1, offset: 1 },
            end: { line: 0, column: 4, offset: 4 },
          },
          newText: 'X',
        },
        {
          range: {
            start: { line: 0, column: 3, offset: 3 },
            end: { line: 0, column: 5, offset: 5 },
          },
          newText: 'Y',
        },
      ]),
    ).toThrow();
  });

  it('splits two large distant changed blocks separated by unique anchors under 20ms', () => {
    const orig: string[] = ['---'];
    const fmt: string[] = ['---'];
    for (let i = 0; i < 600; i++) {
      orig.push(`- name: First block ${i}`);
      fmt.push(`- name: Updated first ${i}`);
    }
    for (let i = 0; i < 100; i++) {
      orig.push(`- name: Stable middle ${i}`);
      fmt.push(`- name: Stable middle ${i}`);
    }
    for (let i = 0; i < 20; i++) {
      orig.push(`- name: Tail block ${i}`);
      fmt.push(`- name: Updated tail ${i}`);
    }
    orig.push('- name: End');
    fmt.push('- name: End');

    const origText = orig.join('\n') + '\n';
    const fmtText = fmt.join('\n') + '\n';

    const t0 = performance.now();
    const edits = computeMinimalTextEdits(origText, fmtText);
    const dt = performance.now() - t0;

    expect(edits).toHaveLength(2);
    expect(applyTextEdits(origText, edits)).toBe(fmtText);
    expect(dt).toBeLessThan(20);
  });

  it('uses Myers diff cleanly when lines are non-unique duplicates and handles out-of-order anchors', () => {
    // Non-unique lines force Myers without unique Patience anchors
    const dupOrig = ['same', 'old_a', 'same', 'same', 'old_b', 'same', ''].join('\n');
    const dupFmt = ['same', 'new_a', 'same', 'same', 'new_b', 'same', ''].join('\n');
    const dupEdits = computeMinimalTextEdits(dupOrig, dupFmt);
    expect(dupEdits).toHaveLength(2);
    expect(applyTextEdits(dupOrig, dupEdits)).toBe(dupFmt);

    // Out-of-order unique anchors exercise Patience LIS binary search
    const reorderOrig = ['hdr', 'u3', 'u1', 'u2', 'x', 'y', 'ftr'].join('\n');
    const reorderFmt = ['hdr', 'u1', 'u2', 'u3', 'x2', 'y', 'ftr'].join('\n');
    const reorderEdits = computeMinimalTextEdits(reorderOrig, reorderFmt);
    expect(applyTextEdits(reorderOrig, reorderEdits)).toBe(reorderFmt);

    // Pure insertion at middle and at EOF
    const insOrig = 'line0\nline2\n';
    const insFmt = 'line0\nline1\nline2\nline3\n';
    const insEdits = computeMinimalTextEdits(insOrig, insFmt);
    expect(insEdits).toHaveLength(2);
    expect(applyTextEdits(insOrig, insEdits)).toBe(insFmt);

    // Pure deletion with identical prefix/suffix
    const delOrig = 'a\ndel1\ndel2\nb\n';
    const delFmt = 'a\nb\n';
    const delEdits = computeMinimalTextEdits(delOrig, delFmt);
    expect(delEdits).toHaveLength(1);
    expect(applyTextEdits(delOrig, delEdits)).toBe(delFmt);
  });

  it('falls back safely when Myers distance exceeds MAX_MYERS_DISTANCE on adversarial repetitive diffs', () => {
    const orig: string[] = [];
    const fmt: string[] = [];
    // Interleave repeating lines so Patience finds 0 unique anchors and Myers exceeds 512
    for (let i = 0; i < 300; i++) {
      orig.push('shared_dup', 'old_dup');
      fmt.push('new_dup_a', 'new_dup_b');
    }
    // Add one shared_dup in fmt so hasAnySharedId is true
    fmt[300] = 'shared_dup';
    const origText = orig.join('\n') + '\n';
    const fmtText = fmt.join('\n') + '\n';

    const edits = computeMinimalTextEdits(origText, fmtText);
    expect(edits.length).toBeGreaterThanOrEqual(1);
    expect(applyTextEdits(origText, edits)).toBe(fmtText);
  });

  it('applyTextEdits handles empty edits and same-offset tie-breaking cleanly', () => {
    expect(applyTextEdits('hello', [])).toBe('hello');
    const zeroPos = { line: 0, column: 2, offset: 2 };
    const endPos = { line: 0, column: 4, offset: 4 };
    expect(
      applyTextEdits('hello!', [
        { range: { start: zeroPos, end: zeroPos }, newText: 'A' },
        { range: { start: zeroPos, end: zeroPos }, newText: 'B' },
        { range: { start: zeroPos, end: endPos }, newText: 'XX' },
      ]),
    ).toBe('heABXXo!');
  });
});
