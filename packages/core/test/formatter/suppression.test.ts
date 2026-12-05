import { describe, expect, it } from 'vitest';
import { scanFormattingSuppressions, type CommentSpan } from '../../src/formatter/suppression.js';

describe('scanFormattingSuppressions', () => {
  it('handles # fmt: off .. # fmt: on and # ansible-lens: fmt-off .. fmt-on ranges', () => {
    const text = [
      '---',
      '- name: Play',
      '  # fmt: off',
      '  vars:',
      '    a:   1',
      '  # fmt: on',
      '  tasks:',
      '    # ansible-lens: fmt-off',
      '    - debug:   msg=hi',
      '    # ansible-lens: fmt-on',
      '    - name: Final',
    ].join('\n');

    const comments: CommentSpan[] = [
      { line: 2, text: '# fmt: off' },
      { line: 5, text: '# fmt: on' },
      { line: 7, text: '# ansible-lens: fmt-off' },
      { line: 9, text: '# ansible-lens: fmt-on' },
    ];

    const info = scanFormattingSuppressions(text, comments);
    expect(info.isLineFmtSuppressed(0)).toBe(false);
    expect(info.isLineFmtSuppressed(1)).toBe(false);
    expect(info.isLineFmtSuppressed(2)).toBe(true);
    expect(info.isLineFmtSuppressed(3)).toBe(true);
    expect(info.isLineFmtSuppressed(4)).toBe(true);
    expect(info.isLineFmtSuppressed(5)).toBe(true);
    expect(info.isLineFmtSuppressed(6)).toBe(false);
    expect(info.isLineFmtSuppressed(7)).toBe(true);
    expect(info.isLineFmtSuppressed(8)).toBe(true);
    expect(info.isLineFmtSuppressed(9)).toBe(true);
    expect(info.isLineFmtSuppressed(10)).toBe(false);
  });

  it('suppresses through EOF when # fmt: off is unclosed and ignores orphan # fmt: on', () => {
    const text = ['---', '# fmt: on', '# fmt: off', 'a: 1', 'b: 2'].join('\n');
    const comments: CommentSpan[] = [
      { line: 1, text: '# fmt: on' },
      { line: 2, text: '# fmt: off' },
    ];
    const info = scanFormattingSuppressions(text, comments);
    expect(info.isLineFmtSuppressed(0)).toBe(false);
    expect(info.isLineFmtSuppressed(1)).toBe(false);
    expect(info.isLineFmtSuppressed(2)).toBe(true);
    expect(info.isLineFmtSuppressed(3)).toBe(true);
    expect(info.isLineFmtSuppressed(4)).toBe(true);
  });

  it('supports # fmt: skip for both end-of-line and standalone comment-only lines', () => {
    const text = [
      '---',
      'inline_val:   1 # fmt: skip',
      'normal_val: 2',
      '# fmt: skip',
      '',
      'skipped_next:   3',
      'after_skipped: 4',
    ].join('\n');

    const comments: CommentSpan[] = [
      { line: 1, text: '# fmt: skip' },
      { line: 3, text: '# fmt: skip' },
    ];
    const info = scanFormattingSuppressions(text, comments);

    expect(info.isLineFmtSuppressed(1)).toBe(true);
    expect(info.isLineFmtSuppressed(2)).toBe(false);
    expect(info.isLineFmtSuppressed(3)).toBe(false);
    expect(info.isLineFmtSuppressed(4)).toBe(false);
    expect(info.isLineFmtSuppressed(5)).toBe(true);
    expect(info.isLineFmtSuppressed(6)).toBe(false);
  });

  it('supports # prettier-ignore and # ansible-lens-ignore on the next non-blank line', () => {
    const text = [
      '---',
      '# prettier-ignore',
      '- name: Ignored task 1',
      '  ansible.builtin.ping:',
      '# ansible-lens-ignore',
      '',
      '- name: Ignored task 2',
    ].join('\n');

    const comments: CommentSpan[] = [
      { line: 1, text: '# prettier-ignore' },
      { line: 4, text: '# ansible-lens-ignore' },
    ];
    const info = scanFormattingSuppressions(text, comments);

    expect(info.isNodeIgnoredAtLine(1)).toBe(false);
    expect(info.isNodeIgnoredAtLine(2)).toBe(true);
    expect(info.isNodeIgnoredAtLine(3)).toBe(false);
    expect(info.isNodeIgnoredAtLine(4)).toBe(false);
    expect(info.isNodeIgnoredAtLine(6)).toBe(true);
  });

  it('splits pragmas on # segments so combined # fmt: skip # noqa: fqcn pragmas both apply', () => {
    const text = [
      '---',
      '    - copy:   src=a dest=b # fmt: skip # noqa: fqcn',
      '    - name: Next',
    ].join('\n');

    const comments: CommentSpan[] = [{ line: 1, text: '# fmt: skip # noqa: fqcn' }];
    const info = scanFormattingSuppressions(text, comments);

    expect(info.isLineFmtSuppressed(1)).toBe(true);
    expect(info.isRuleNoqaSuppressed(1, 'fqcn')).toBe(true);
    expect(info.isRuleNoqaSuppressed(1, 'fqcn[action-core]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(1, 'yaml[truthy]')).toBe(false);
    expect(info.isRuleNoqaSuppressed(2, 'fqcn')).toBe(false);
  });

  it('supports # noqa, # noqa: <rules...>, and # noqa <rules...> with space/comma separators and parent/legacy matching', () => {
    const text = [
      '---',
      'a: yes # noqa',
      'b: yes # noqa: yaml',
      'c: yes # noqa: yaml-truthy',
      'd: yes # noqa: yaml[truthy], name[casing] key-order',
      'e: "{{x}}" # noqa jinja var-naming',
      '# noqa: fqcn name',
      '- copy:',
      '    src: a',
      '# prettier-ignore',
      '# noqa: jinja[spacing]',
      'f: "{{x}}"',
    ].join('\n');

    const comments: CommentSpan[] = [
      { line: 1, text: '# noqa' },
      { line: 2, text: '# noqa: yaml' },
      { line: 3, text: '# noqa: yaml-truthy' },
      { line: 4, text: '# noqa: yaml[truthy], name[casing] key-order' },
      { line: 5, text: '# noqa jinja var-naming' },
      { line: 6, text: '# noqa: fqcn name' },
      { line: 9, text: '# prettier-ignore' },
      { line: 10, text: '# noqa: jinja[spacing]' },
    ];
    const info = scanFormattingSuppressions(text, comments);

    // Line 1: bare # noqa
    expect(info.isRuleNoqaSuppressed(1, 'yaml-truthy')).toBe(true);
    expect(info.isRuleNoqaSuppressed(1, 'fqcn')).toBe(true);

    // Line 2: parent yaml
    expect(info.isRuleNoqaSuppressed(2, 'yaml[truthy]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(2, 'yaml[line-length]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(2, 'yaml-truthy')).toBe(true);
    expect(info.isRuleNoqaSuppressed(2, 'yaml[comments]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(2, 'fqcn')).toBe(false);

    // Line 3: legacy yaml-truthy <-> yaml[truthy]
    expect(info.isRuleNoqaSuppressed(3, 'yaml-truthy')).toBe(true);
    expect(info.isRuleNoqaSuppressed(3, 'yaml[truthy]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(3, 'yaml[line-length]')).toBe(false);

    // Line 4: comma + space separated rules
    expect(info.isRuleNoqaSuppressed(4, 'yaml[truthy]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(4, 'yaml-truthy')).toBe(true);
    expect(info.isRuleNoqaSuppressed(4, 'name[casing]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(4, 'name[missing]')).toBe(false);
    expect(info.isRuleNoqaSuppressed(4, 'key-order[task]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(4, 'key-order[play]')).toBe(true);

    // Line 5: colon-optional parent rules jinja + var-naming
    expect(info.isRuleNoqaSuppressed(5, 'jinja[spacing]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(5, 'var-naming[no-role-prefix]')).toBe(true);

    // Line 6 (ownLine) -> applies to line 7 (`- copy:`)
    expect(info.isRuleNoqaSuppressed(6, 'fqcn')).toBe(false);
    expect(info.isRuleNoqaSuppressed(7, 'fqcn')).toBe(true);
    expect(info.isRuleNoqaSuppressed(7, 'fqcn[action]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(7, 'fqcn[action-core]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(7, 'name[casing]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(7, 'name[missing]')).toBe(true);
    expect(info.isRuleNoqaSuppressed(7, 'name-missing')).toBe(true);

    // Stacked comments (line 9 prettier-ignore + line 10 noqa -> target line 11)
    expect(info.isNodeIgnoredAtLine(11)).toBe(true);
    expect(info.isRuleNoqaSuppressed(11, 'jinja[spacing]')).toBe(true);
  });

  it('handles out-of-bounds, negative lines, CRLF, unsorted spans, and trailing EOF comment spans safely', () => {
    const text = '---\r\n# fmt: skip\r\n';
    const info = scanFormattingSuppressions(text, [{ line: 1, text: '# fmt: skip' }]);
    expect(info.isLineFmtSuppressed(-1)).toBe(false);
    expect(info.isLineFmtSuppressed(99)).toBe(false);
    expect(info.isNodeIgnoredAtLine(-1)).toBe(false);
    expect(info.isRuleNoqaSuppressed(-1, 'fqcn')).toBe(false);

    const mixed = [
      '---',
      'a: 1 # NOQA: FQCN',
      'b: 2 # noqa:',
      'c: 3 # fmt: off # fmt: on',
      'd: 4 # noqa_not_a_pragma',
    ].join('\n');
    const info2 = scanFormattingSuppressions(mixed, [
      { line: 3, text: '# fmt: off # fmt: on' },
      { line: 1, text: '# NOQA: FQCN' },
      { line: 4, text: '# noqa_not_a_pragma' },
      { line: 2, text: '# noqa:' },
    ]);
    expect(info2.isRuleNoqaSuppressed(1, 'fqcn')).toBe(true);
    expect(info2.isRuleNoqaSuppressed(1, 'fqcn[action]')).toBe(true);
    expect(info2.isRuleNoqaSuppressed(2, 'anything')).toBe(true);
    expect(info2.isLineFmtSuppressed(3)).toBe(true);
    expect(info2.isLineFmtSuppressed(4)).toBe(false);
    expect(info2.isRuleNoqaSuppressed(4, 'fqcn')).toBe(false);
  });
});
