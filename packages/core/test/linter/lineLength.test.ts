import { describe, expect, it } from 'vitest';
import { checkLineLength } from '../../src/linter/lineLength.js';

function makeBreakableLine(prefix: string, targetLength: number): string {
  let line = prefix;
  let idx = 1;
  while (line.length < targetLength) {
    const remaining = targetLength - line.length;
    if (remaining <= 6) {
      line += 'x'.repeat(remaining);
    } else {
      line += `w${idx} `;
      idx += 1;
    }
  }
  return line.slice(0, targetLength);
}

describe('checkLineLength — yaml[line-length]', () => {
  it('returns empty array for empty text or non-positive maxLength', () => {
    const longLine = makeBreakableLine('    msg: ', 170);
    expect(checkLineLength('')).toEqual([]);
    expect(checkLineLength(longLine, 0)).toEqual([]);
    expect(checkLineLength(longLine, -10)).toEqual([]);
    expect(checkLineLength(longLine, Number.NaN)).toEqual([]);
  });

  it('allows lines of exact length 160 and flags lines of length 161 at columns [160, 161)', () => {
    const exact160 = makeBreakableLine('    msg: ', 160);
    expect(exact160.length).toBe(160);
    expect(checkLineLength(exact160)).toEqual([]);

    const exact161 = makeBreakableLine('    msg: ', 161);
    expect(exact161.length).toBe(161);
    const diags = checkLineLength(exact161);
    expect(diags).toHaveLength(1);
    expect(diags[0]).toEqual({
      ruleId: 'yaml[line-length]',
      message: 'Line too long (161 > 160 characters).',
      severity: 'warning',
      range: {
        start: { line: 0, column: 160, offset: 160 },
        end: { line: 0, column: 161, offset: 161 },
      },
      quickFixes: [],
    });
  });

  it('handles CRLF (\\r\\n) without counting \\r and computes exact offsets on subsequent lines', () => {
    const line0 = makeBreakableLine('    msg: ', 160);
    expect(checkLineLength(`${line0}\r\n`)).toEqual([]);

    const line1 = makeBreakableLine('    desc: ', 165);
    const doc = `${line0}\r\n${line1}\r\n`;
    const diags = checkLineLength(doc);
    expect(diags).toHaveLength(1);
    const line1StartOffset = line0.length + 2; // +2 for \r\n
    expect(diags[0]).toEqual({
      ruleId: 'yaml[line-length]',
      message: 'Line too long (165 > 160 characters).',
      severity: 'warning',
      range: {
        start: { line: 1, column: 160, offset: line1StartOffset + 160 },
        end: { line: 1, column: 165, offset: line1StartOffset + 165 },
      },
      quickFixes: [],
    });
  });

  it('respects custom maxLength budgets', () => {
    const line80 = makeBreakableLine('  msg: ', 80);
    const line85 = makeBreakableLine('  msg: ', 85);
    expect(checkLineLength(line80, 80)).toEqual([]);
    const diags = checkLineLength(line85, 80);
    expect(diags).toHaveLength(1);
    expect(diags[0]?.message).toBe('Line too long (85 > 80 characters).');
    expect(diags[0]?.range.start).toEqual({ line: 0, column: 80, offset: 80 });
    expect(diags[0]?.range.end).toEqual({ line: 0, column: 85, offset: 85 });
  });

  it('excludes long URLs (http:// and https://) when prefix without URL fits within maxLength', () => {
    const doc = [
      '---',
      '- name: Fetch artifact',
      '  ansible.builtin.get_url:',
      `    url: https://example.com/releases/very/long/path/${'segment/'.repeat(20)}file.tar.gz`,
      `    mirror: "https://mirror.example.com/path/${'a'.repeat(160)}"`,
      `    legacy: http://legacy.example.com/path/${'b'.repeat(160)}`,
      `  # See https://docs.example.com/guide/${'c'.repeat(160)}`,
      `  # Compare https://example.com/${'d'.repeat(85)} and https://example.com/${'e'.repeat(85)}`,
    ].join('\n');

    expect(checkLineLength(doc)).toEqual([]);
  });

  it('still flags lines with spaces past maxLength even when a short URL or late URL appears', () => {
    const shortUrlThenWords = `    msg: "See https://short.example.com and ${makeBreakableLine('', 145)}"`;
    const wordsThenUrl = `${makeBreakableLine('    msg: "', 165)} https://example.com/long"`;
    const plainWords = `${makeBreakableLine('    msg: "', 170)}"`;
    const longCommentWithWords = makeBreakableLine('# This is a long comment with spaces ', 175);

    const doc = [shortUrlThenWords, wordsThenUrl, plainWords, longCommentWithWords].join('\n');
    const diags = checkLineLength(doc);
    expect(diags).toHaveLength(4);
    expect(diags.map((d) => d.range.start.line)).toEqual([0, 1, 2, 3]);
  });

  it('excludes non-breakable single tokens after key:, #, -, or standalone, while flagging breakable lines', () => {
    const excluded = [
      `    token: ${'a'.repeat(170)}`,
      `    "quoted-key": ${'b'.repeat(170)}`,
      `    "escaped \\" key": ${'b'.repeat(170)}`,
      `    'single-key': ${'c'.repeat(170)}`,
      `    'escaped '' key': ${'c'.repeat(170)}`,
      `    - ${'d'.repeat(170)}`,
      `    - - ${'d'.repeat(170)}`,
      `    - token: ${'e'.repeat(170)}`,
      `    # ${'f'.repeat(170)}`,
      `    ## ${'f'.repeat(170)}`,
      `    ${'g'.repeat(170)}`,
      `${'h'.repeat(170)}`,
    ].join('\n');
    expect(checkLineLength(excluded)).toEqual([]);

    const flagged = [
      `    msg: "prefix: ${'x'.repeat(160)}"`,
      `    some prose words before colon: ${'y'.repeat(140)}`,
      `    short_key: short_val${' '.repeat(160)}`,
      `    # word1 ${'z'.repeat(165)}`,
      `    "key_no_colon" ${'k'.repeat(165)}`,
      `    "key":val ${'m'.repeat(165)}`,
      `    unclosed_key:val ${'n'.repeat(165)}`,
      ' '.repeat(170),
    ].join('\n');
    const diags = checkLineLength(flagged);
    expect(diags).toHaveLength(8);
  });

  it('excludes !vault encrypted headers and hex ciphertext lines while still checking lines after the vault block', () => {
    const doc = [
      '---',
      '- name: Deploy secrets',
      '  vars:',
      '    my_secret: !vault |',
      '      $ANSIBLE_VAULT;1.1;AES256',
      `      ${'3163643435363738'.repeat(15)}`,
      `      ${'616263646566'.repeat(18)}`,
      '',
      `      ${'393837363534'.repeat(18)}`,
      `    inline_secret: !vault $ANSIBLE_VAULT;1.1;AES256;${'303132'.repeat(60)}`,
      `    quoted_vault: "$ANSIBLE_VAULT;1.1;AES256;${'303132'.repeat(60)}"`,
      '    empty_vault: !vault |',
      `    ${makeBreakableLine('after_vault: ', 170)}`,
      '    script: |2-',
      `      ${makeBreakableLine('echo ', 170)}`,
      '    non_block_double_chomp: |--',
      `      ${makeBreakableLine('plain ', 170)}`,
      '    non_block_double_digit: |22',
      `      ${makeBreakableLine('plain ', 170)}`,
      '    non_block_bad_char: |x',
      `      ${makeBreakableLine('plain ', 170)}`,
    ].join('\n');

    const diags = checkLineLength(doc);
    expect(diags).toHaveLength(5);
    expect(diags.map((d) => d.range.start.line)).toEqual([12, 14, 16, 18, 20]);
  });

  it('honors # noqa, # noqa: yaml, and # noqa: yaml[line-length] on same line or preceding standalone comment line', () => {
    const doc = [
      '---',
      `${makeBreakableLine('a: ', 170)} # noqa`,
      `${makeBreakableLine('b: ', 170)} # noqa:`,
      `${makeBreakableLine('c: ', 170)} # noqa: yaml`,
      `${makeBreakableLine('d: ', 170)} # noqa: yaml[line-length]`,
      `${makeBreakableLine('e: ', 170)} # noqa yaml[line-length]`,
      `${makeBreakableLine('e2: ', 170)} # fmt: skip # noqa: yaml[line-length]`,
      `${makeBreakableLine('e3: ', 170)} # noqa: fqcn, *`,
      `${makeBreakableLine("e4: don't break ", 170)} # noqa`,
      '# noqa',
      makeBreakableLine('f: ', 170),
      '# noqa: yaml',
      '',
      makeBreakableLine('g: ', 170),
      '# noqa: yaml[line-length]',
      '# explanatory note',
      makeBreakableLine('h: ', 170),
      `${makeBreakableLine('# long comment ', 165)} # noqa: yaml[line-length]`,
    ].join('\n');

    expect(checkLineLength(doc)).toEqual([]);
  });

  it('still reports yaml[line-length] for unrelated # noqa rules, non-pragma #noqa_foo, or # noqa inside string literals', () => {
    const doc = [
      '---',
      `${makeBreakableLine('a: ', 165)} # noqa: fqcn`,
      `${makeBreakableLine('a2: ', 165)} # noqa_not_a_pragma`,
      '# noqa: yaml[truthy]',
      makeBreakableLine('b: ', 165),
      `c: "${makeBreakableLine('escaped \\" # noqa ', 165)} # noqa"`,
      `d: '${makeBreakableLine("single '' # noqa ", 165)} # noqa'`,
      'e: |',
      `  ${makeBreakableLine('echo "# noqa" ', 170)}`,
    ].join('\n');

    const diags = checkLineLength(doc);
    expect(diags.map((d) => d.range.start.line)).toEqual([1, 2, 4, 5, 6, 8]);
  });

  it('honors # yamllint disable-line and disable/enable blocks for rule:line-length', () => {
    const doc = [
      '---',
      `${makeBreakableLine('line1: ', 170)} # yamllint disable-line rule:line-length`,
      '# yamllint disable-line rule:line-length',
      makeBreakableLine('line3: ', 170),
      '# yamllint disable-line',
      makeBreakableLine('line5: ', 170),
      '# yamllint disable-line rule:truthy',
      makeBreakableLine('line7: ', 170),
      '# yamllint disable rule:line-length',
      makeBreakableLine('line9: ', 170),
      '# yamllint enable rule:line-length',
      makeBreakableLine('line11: ', 170),
      '# yamllint disable',
      makeBreakableLine('line13: ', 170),
      '# yamllint enable rule:line-length',
      makeBreakableLine('line15: ', 170),
      '# yamllint disable',
      makeBreakableLine('line17: ', 170),
      '# yamllint enable',
      makeBreakableLine('line19: ', 170),
    ].join('\n');

    const diags = checkLineLength(doc);
    expect(diags.map((d) => d.range.start.line)).toEqual([7, 11, 15, 19]);
  });

  it('honors # yamllint disable-file on the first line and handles multiline quotes & trailing pipe in plain scalars', () => {
    const disabledDoc = ['# yamllint disable-file', makeBreakableLine('a: ', 180)].join('\n');
    expect(checkLineLength(disabledDoc)).toEqual([]);

    const multilineQuotedAndPipe = [
      '---',
      'a: "multiline string',
      `  ${makeBreakableLine('# noqa inside multiline quote ', 170)}"`,
      "a2: 'single multiline",
      `  ${makeBreakableLine('# noqa inside single quote ', 170)}'`,
      `b: ${makeBreakableLine('echo hi |', 170)}`,
      makeBreakableLine('c: ', 170),
    ].join('\n');

    const diags = checkLineLength(multilineQuotedAndPipe);
    expect(diags.map((d) => d.range.start.line)).toEqual([2, 4, 5, 6]);
  });
});
