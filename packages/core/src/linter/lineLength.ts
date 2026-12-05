import type { LintDiagnostic } from '../contracts/types.js';
import { scanFormattingSuppressions, type CommentSpan } from '../formatter/suppression.js';
import { OffsetIndex } from '../parser/sourceMap.js';

const RULE_ID = 'yaml[line-length]';
const DEFAULT_MAX_LINE_LENGTH = 160;

interface SourceLine {
  readonly lineIndex: number;
  readonly text: string;
  readonly startOffset: number;
}

interface LineScanInfo {
  readonly lineIndex: number;
  readonly text: string;
  readonly startOffset: number;
  readonly isInsideVaultBlock: boolean;
  readonly commentText: string | undefined;
  readonly isOwnLineComment: boolean;
}

interface BlockScalarState {
  readonly parentIndent: number;
  contentIndent: number | undefined;
  readonly isVault: boolean;
}

interface WhitespaceToken {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

function isHorizontalWs(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

function skipHorizontalWs(text: string, start: number): number {
  let pos = start;
  while (pos < text.length && isHorizontalWs(text[pos])) {
    pos += 1;
  }
  return pos;
}

function hasHorizontalWs(text: string, start: number): boolean {
  for (let i = start; i < text.length; i++) {
    if (isHorizontalWs(text[i])) {
      return true;
    }
  }
  return false;
}

function countLeadingIndent(text: string): number {
  return skipHorizontalWs(text, 0);
}

function tokenizeByWhitespace(text: string): WhitespaceToken[] {
  const tokens: WhitespaceToken[] = [];
  let tokenStart = -1;
  for (let i = 0; i <= text.length; i++) {
    const ch = i < text.length ? text[i] : ' ';
    if (isHorizontalWs(ch)) {
      if (tokenStart !== -1) {
        tokens.push({
          start: tokenStart,
          end: i,
          text: text.slice(tokenStart, i),
        });
        tokenStart = -1;
      }
    } else if (tokenStart === -1) {
      tokenStart = i;
    }
  }
  return tokens;
}

function splitLinesWithOffsets(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let lineStart = 0;
  let lineIndex = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10 /* \n */) {
      const visibleEnd = i > lineStart && text.charCodeAt(i - 1) === 13 /* \r */ ? i - 1 : i;
      lines.push({
        lineIndex,
        text: text.slice(lineStart, visibleEnd),
        startOffset: lineStart,
      });
      lineStart = i + 1;
      lineIndex += 1;
    }
  }
  return lines;
}

function isBlockScalarIndicatorToken(token: string): boolean {
  if (token.length === 0 || token.length > 3) {
    return false;
  }
  const first = token[0];
  if (first !== '|' && first !== '>') {
    return false;
  }
  let seenChomp = false;
  let seenDigit = false;
  for (let i = 1; i < token.length; i++) {
    const ch = token[i] ?? '';
    if (ch === '+' || ch === '-') {
      if (seenChomp) {
        return false;
      }
      seenChomp = true;
    } else if (ch >= '1' && ch <= '9') {
      if (seenDigit) {
        return false;
      }
      seenDigit = true;
    } else {
      return false;
    }
  }
  return true;
}

function parseBlockScalarHeader(codePart: string): { isBlockScalar: boolean; isVault: boolean } {
  const tokens = tokenizeByWhitespace(codePart);
  const last = tokens[tokens.length - 1];
  if (last === undefined || !isBlockScalarIndicatorToken(last.text)) {
    return { isBlockScalar: false, isVault: false };
  }

  const prev = tokens[tokens.length - 2]?.text;
  const validPrev =
    prev === undefined ||
    prev.endsWith(':') ||
    prev === '-' ||
    prev.startsWith('!') ||
    prev.startsWith('&');
  if (!validPrev) {
    return { isBlockScalar: false, isVault: false };
  }

  let isVault = false;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i]?.text === '!vault') {
      isVault = true;
      break;
    }
  }
  return { isBlockScalar: true, isVault };
}

function isScalarQuoteStart(text: string, index: number): boolean {
  if (index === 0) {
    return true;
  }
  const prev = text[index - 1];
  return (
    prev === ' ' ||
    prev === '\t' ||
    prev === ':' ||
    prev === '-' ||
    prev === '[' ||
    prev === '{' ||
    prev === ','
  );
}

function scanDocumentLines(lines: readonly SourceLine[]): LineScanInfo[] {
  const result: LineScanInfo[] = [];
  let blockScalar: BlockScalarState | undefined;
  let quoteState: '"' | "'" | undefined;

  for (const line of lines) {
    if (blockScalar !== undefined) {
      if (line.text.trim().length === 0) {
        result.push({
          lineIndex: line.lineIndex,
          text: line.text,
          startOffset: line.startOffset,
          isInsideVaultBlock: blockScalar.isVault,
          commentText: undefined,
          isOwnLineComment: false,
        });
        continue;
      }
      const indent = countLeadingIndent(line.text);
      if (blockScalar.contentIndent === undefined) {
        if (indent > blockScalar.parentIndent) {
          blockScalar.contentIndent = indent;
        } else {
          blockScalar = undefined;
        }
      } else if (indent < blockScalar.contentIndent) {
        blockScalar = undefined;
      }

      if (blockScalar !== undefined) {
        result.push({
          lineIndex: line.lineIndex,
          text: line.text,
          startOffset: line.startOffset,
          isInsideVaultBlock: blockScalar.isVault,
          commentText: undefined,
          isOwnLineComment: false,
        });
        continue;
      }
    }

    let commentStart: number | undefined;
    let i = 0;
    while (i < line.text.length) {
      const ch = line.text[i];
      if (quoteState === '"') {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '"') {
          quoteState = undefined;
        }
        i += 1;
        continue;
      }
      if (quoteState === "'") {
        if (ch === "'") {
          if (line.text[i + 1] === "'") {
            i += 2;
            continue;
          }
          quoteState = undefined;
        }
        i += 1;
        continue;
      }

      if (ch === '"' && isScalarQuoteStart(line.text, i)) {
        quoteState = '"';
        i += 1;
        continue;
      }
      if (ch === "'" && isScalarQuoteStart(line.text, i)) {
        quoteState = "'";
        i += 1;
        continue;
      }
      if (ch === '#' && (i === 0 || isHorizontalWs(line.text[i - 1]))) {
        commentStart = i;
        break;
      }
      i += 1;
    }

    const commentText = commentStart !== undefined ? line.text.slice(commentStart) : undefined;
    const isOwnLineComment =
      commentStart !== undefined && skipHorizontalWs(line.text, 0) === commentStart;

    if (quoteState === undefined) {
      const codePart = (
        commentStart !== undefined ? line.text.slice(0, commentStart) : line.text
      ).trimEnd();
      const header = parseBlockScalarHeader(codePart);
      if (header.isBlockScalar) {
        blockScalar = {
          parentIndent: countLeadingIndent(line.text),
          contentIndent: undefined,
          isVault: header.isVault,
        };
      }
    }

    result.push({
      lineIndex: line.lineIndex,
      text: line.text,
      startOffset: line.startOffset,
      isInsideVaultBlock: false,
      commentText,
      isOwnLineComment,
    });
  }

  return result;
}

function doesCommentSegmentSuppressLineLengthNoqa(segment: string): boolean {
  const trimmed = segment.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('noqa')) {
    return false;
  }
  if (trimmed.length === 4) {
    return true;
  }
  const boundary = trimmed[4];
  if (boundary !== ':' && boundary !== ' ' && boundary !== '\t') {
    return false;
  }

  let rest = trimmed.slice(4).trim();
  if (rest.startsWith(':')) {
    rest = rest.slice(1).trim();
  }
  if (rest.length === 0) {
    return true;
  }

  let tokenStart = -1;
  for (let i = 0; i <= rest.length; i++) {
    const ch = i < rest.length ? (rest[i] ?? '') : ' ';
    const isSep = ch === ' ' || ch === '\t' || ch === ',';
    if (isSep) {
      if (tokenStart !== -1) {
        const rule = rest.slice(tokenStart, i).toLowerCase();
        if (rule === '*' || rule === 'yaml' || rule === RULE_ID) {
          return true;
        }
        tokenStart = -1;
      }
    } else if (tokenStart === -1) {
      tokenStart = i;
    }
  }
  return false;
}

function findNextNonCommentNonBlankLine(
  scannedLines: readonly LineScanInfo[],
  startLine: number,
): number | undefined {
  for (let k = startLine + 1; k < scannedLines.length; k++) {
    const line = scannedLines[k];
    if (line === undefined || line.text.trim().length === 0) {
      continue;
    }
    if (line.isOwnLineComment) {
      continue;
    }
    return k;
  }
  return undefined;
}

function computeSuppressedLines(
  text: string,
  scannedLines: readonly LineScanInfo[],
): {
  readonly disableFile: boolean;
  isSuppressed(lineIndex: number): boolean;
} {
  const commentSpans: CommentSpan[] = [];
  for (const line of scannedLines) {
    if (line.commentText !== undefined) {
      commentSpans.push({ line: line.lineIndex, text: line.commentText });
    }
  }

  const fmtSuppressions = scanFormattingSuppressions(text, commentSpans);
  const noqaSelfLines = new Set<number>();
  const yamllintDisabledLines = new Set<number>();

  let yamllintLineLengthDisabled = false;
  let disableFile = false;

  for (const line of scannedLines) {
    if (yamllintLineLengthDisabled) {
      yamllintDisabledLines.add(line.lineIndex);
    }

    if (line.commentText === undefined) {
      continue;
    }

    const segments = line.commentText.split('#');
    for (const rawSegment of segments) {
      const segment = rawSegment.trim();
      if (segment.length === 0) {
        continue;
      }

      if (line.isOwnLineComment && doesCommentSegmentSuppressLineLengthNoqa(segment)) {
        noqaSelfLines.add(line.lineIndex);
      }

      const tokens = tokenizeByWhitespace(segment);
      if (tokens[0]?.text.toLowerCase() !== 'yamllint') {
        continue;
      }

      const verb = tokens[1]?.text.toLowerCase();
      const ruleTokens = tokens.slice(2).map((t) => t.text.toLowerCase());
      const targetsLineLength = ruleTokens.length === 0 || ruleTokens.includes('rule:line-length');

      if (verb === 'disable-file' && line.lineIndex === 0) {
        disableFile = true;
      } else if (verb === 'disable' && line.isOwnLineComment) {
        if (targetsLineLength) {
          yamllintLineLengthDisabled = true;
          yamllintDisabledLines.add(line.lineIndex);
        }
      } else if (verb === 'enable' && line.isOwnLineComment) {
        if (targetsLineLength) {
          yamllintLineLengthDisabled = false;
        }
      } else if (verb === 'disable-line' && targetsLineLength) {
        yamllintDisabledLines.add(line.lineIndex);
        if (line.isOwnLineComment) {
          const targetLine = findNextNonCommentNonBlankLine(scannedLines, line.lineIndex);
          if (targetLine !== undefined) {
            yamllintDisabledLines.add(targetLine);
          }
        }
      }
    }
  }

  return {
    disableFile,
    isSuppressed(lineIndex: number): boolean {
      return (
        disableFile ||
        fmtSuppressions.isRuleNoqaSuppressed(lineIndex, RULE_ID) ||
        noqaSelfLines.has(lineIndex) ||
        yamllintDisabledLines.has(lineIndex)
      );
    },
  };
}

function findMappingColonAfterKey(lineText: string, keyStart: number): number {
  const first = lineText[keyStart];
  if (first === '"' || first === "'") {
    let i = keyStart + 1;
    while (i < lineText.length) {
      const ch = lineText[i];
      if (first === '"') {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === '"') {
          i += 1;
          break;
        }
      } else {
        if (ch === "'") {
          if (lineText[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
      }
      i += 1;
    }
    return lineText[i] === ':' ? i : -1;
  }

  for (let i = keyStart; i < lineText.length; i++) {
    const ch = lineText[i];
    if (isHorizontalWs(ch)) {
      return -1;
    }
    if (ch === ':' && isHorizontalWs(lineText[i + 1])) {
      return i;
    }
  }
  return -1;
}

function isLineExcluded(info: LineScanInfo, maxLength: number): boolean {
  const lineText = info.text;

  // 1. `!vault |` block ciphertext headers and unbroken hex lines
  if (info.isInsideVaultBlock) {
    const trimmed = lineText.trim();
    if (trimmed.startsWith('$ANSIBLE_VAULT;') || !hasHorizontalWs(trimmed, 0)) {
      return true;
    }
  }

  // 2. Inline `!vault $ANSIBLE_VAULT;...` single-line encrypted payload
  const vaultIdx = lineText.indexOf('$ANSIBLE_VAULT;');
  if (vaultIdx !== -1) {
    let tokStart = vaultIdx;
    while (tokStart > 0 && !isHorizontalWs(lineText[tokStart - 1])) {
      tokStart -= 1;
    }
    let tokEnd = vaultIdx + '$ANSIBLE_VAULT;'.length;
    while (tokEnd < lineText.length && !isHorizontalWs(lineText[tokEnd])) {
      tokEnd += 1;
    }
    if (tokStart <= maxLength && lineText.slice(tokEnd).trim().length === 0) {
      return true;
    }
  }

  // 3. URL tokens (`http://` / `https://`) where non-URL content is within `maxLength`
  const lower = lineText.toLowerCase();
  if (lower.includes('http://') || lower.includes('https://')) {
    const tokens = tokenizeByWhitespace(lineText);
    let urlChars = 0;
    let hasUrlCrossingMax = false;
    for (const token of tokens) {
      const tokLower = token.text.toLowerCase();
      if (tokLower.includes('http://') || tokLower.includes('https://')) {
        urlChars += token.end - token.start;
        if (token.start <= maxLength && token.end > maxLength) {
          hasUrlCrossingMax = true;
        }
      }
    }
    if (hasUrlCrossingMax && lineText.length - urlChars <= maxLength) {
      return true;
    }
  }

  // 4. Single unbreakable token (standalone, after `- `, after `# `, or after `key: `)
  let pos = skipHorizontalWs(lineText, 0);
  if (pos >= lineText.length) {
    return false;
  }

  if (pos <= maxLength && !hasHorizontalWs(lineText, pos)) {
    return true;
  }

  while (lineText[pos] === '-' && isHorizontalWs(lineText[pos + 1])) {
    pos = skipHorizontalWs(lineText, pos + 1);
  }
  if (pos < lineText.length && pos <= maxLength && !hasHorizontalWs(lineText, pos)) {
    return true;
  }

  if (lineText[pos] === '#') {
    while (pos < lineText.length && lineText[pos] === '#') {
      pos += 1;
    }
    if (isHorizontalWs(lineText[pos])) {
      pos = skipHorizontalWs(lineText, pos);
      if (pos < lineText.length && pos <= maxLength && !hasHorizontalWs(lineText, pos)) {
        return true;
      }
    }
    return false;
  }

  const colonIdx = findMappingColonAfterKey(lineText, pos);
  if (colonIdx !== -1 && isHorizontalWs(lineText[colonIdx + 1])) {
    const valStart = skipHorizontalWs(lineText, colonIdx + 1);
    if (
      valStart < lineText.length &&
      valStart <= maxLength &&
      !hasHorizontalWs(lineText, valStart)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Checks every line of `text` against `maxLength` and emits `yaml[line-length]` warnings
 * for lines exceeding the threshold.
 *
 * Handles both LF (`\n`) and CRLF (`\r\n`) line endings without counting trailing line-break
 * characters, skips URLs and single unbreakable tokens (`allow-non-breakable-words`), excludes
 * `!vault` ciphertext lines, and honors `# noqa` and `# yamllint` suppression pragmas.
 * Never emits line-wrapping quick fixes.
 *
 * @param text Full YAML document text.
 * @param maxLength Maximum permitted line length (default `160`; `<= 0` disables the rule).
 * @returns Read-only array of `yaml[line-length]` diagnostics.
 */
export function checkLineLength(
  text: string,
  maxLength: number = DEFAULT_MAX_LINE_LENGTH,
): readonly LintDiagnostic[] {
  if (!Number.isFinite(maxLength) || maxLength <= 0 || text.length === 0) {
    return [];
  }

  const rawLines = splitLinesWithOffsets(text);
  const scannedLines = scanDocumentLines(rawLines);
  const suppressions = computeSuppressedLines(text, scannedLines);
  if (suppressions.disableFile) {
    return [];
  }

  const index = new OffsetIndex(text);
  const diagnostics: LintDiagnostic[] = [];

  for (const line of scannedLines) {
    if (line.text.length <= maxLength) {
      continue;
    }
    if (suppressions.isSuppressed(line.lineIndex)) {
      continue;
    }
    if (isLineExcluded(line, maxLength)) {
      continue;
    }

    diagnostics.push({
      ruleId: RULE_ID,
      message: `Line too long (${line.text.length} > ${maxLength} characters).`,
      severity: 'warning',
      range: index.rangeAt(line.startOffset + maxLength, line.startOffset + line.text.length),
      quickFixes: [],
    });
  }

  return diagnostics;
}
