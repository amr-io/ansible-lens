import { CST } from 'yaml';
import type {
  AnsibleDocumentKind,
  FormatDocumentResult,
  FormatSkipReason,
  FormatterOptions,
  SourceRange,
} from '../contracts/types.js';
import { isPathExcludedByConfig, resolveFormatterOptions } from '../config/projectConfig.js';
import { takeYamlCstForFormatting } from '../parser/cstCache.js';
import { isOpaqueAnsibleTag } from '../parser/customTags.js';
import { detectAnsibleDocument } from '../parser/heuristics.js';
import type { OffsetIndex } from '../parser/sourceMap.js';
import { formatJinjaSpacingInScalar } from './jinjaSpacing.js';
import { normalizeBlockItemBoundaries, reorderAnsibleBlockMapItems } from './keyOrder.js';
import { applyTextEdits, computeMinimalTextEdits } from './minimalDiff.js';
import {
  scanFormattingSuppressions,
  type CommentSpan,
  type FormattingSuppressionInfo,
} from './suppression.js';

const TRUTHY_TO_TRUE = new Set(['yes', 'Yes', 'YES', 'on', 'On', 'ON', 'True', 'TRUE']);
const TRUTHY_TO_FALSE = new Set(['no', 'No', 'NO', 'off', 'Off', 'OFF', 'False', 'FALSE']);

const PLAY_DISCRIMINATOR_KEYS = new Set([
  'hosts',
  'tasks',
  'pre_tasks',
  'post_tasks',
  'roles',
  'handlers',
  'import_playbook',
  'gather_facts',
]);

interface FormatContext {
  readonly index: OffsetIndex;
  readonly effective: FormatterOptions;
  readonly suppressions: FormattingSuppressionInfo;
  readonly range: SourceRange | undefined;
  readonly indentSize: number;
  readonly indentSequences: boolean;
  readonly emptyLinesMax: number;
  readonly commentsRequireSpace: boolean;
  readonly commentsMinSpaces: number;
  readonly bracesSpacesInside: number;
  readonly bracketsSpacesInside: number;
  readonly hasLineProtections: boolean;
  readonly hasNodeIgnores: boolean;
  readonly hasNoqa: boolean;
  readonly truthyAllowedSet: ReadonlySet<string>;
  readonly opaqueContainers: Set<object>;
  readonly playBoundaryArrays: Set<CST.SourceToken[]>;
}

const SPACE_CACHE: readonly string[] = Array.from({ length: 33 }, (_, i) => ' '.repeat(i));

function getSpaces(count: number): string {
  if (count <= 0) {
    return '';
  }
  return count < SPACE_CACHE.length ? SPACE_CACHE[count]! : ' '.repeat(count);
}

function makeSyntheticToken(
  type: CST.SourceToken['type'],
  source: string,
  indent = 0,
): CST.SourceToken {
  return { type, offset: -1, indent, source };
}

function skippedResult(text: string, skippedReason: FormatSkipReason): FormatDocumentResult {
  return {
    formattedText: text,
    edits: [],
    changed: false,
    skippedReason,
  };
}

function getOriginalLine(tok: CST.Token, index: OffsetIndex): number | undefined {
  if ('offset' in tok && typeof tok.offset === 'number' && tok.offset >= 0) {
    return index.positionAt(tok.offset).line;
  }
  return undefined;
}

function isLineProtected(line: number | undefined, ctx: FormatContext): boolean {
  if (!ctx.hasLineProtections || line === undefined) {
    return false;
  }
  if (ctx.suppressions.isLineFmtSuppressed(line)) {
    return true;
  }
  if (ctx.range !== undefined) {
    if (line < ctx.range.start.line || line > ctx.range.end.line) {
      return true;
    }
  }
  return false;
}

function hasOpaqueTag(tokens: readonly CST.SourceToken[] | undefined): boolean {
  if (tokens === undefined) {
    return false;
  }
  for (const tok of tokens) {
    if (tok.type === 'tag' && isOpaqueAnsibleTag(tok.source)) {
      return true;
    }
  }
  return false;
}

function hasAnyYamlTag(tokens: readonly CST.SourceToken[] | undefined): boolean {
  if (tokens === undefined) {
    return false;
  }
  for (const tok of tokens) {
    if (tok.type === 'tag') {
      return true;
    }
  }
  return false;
}

function hasMapValueIndicator(sep: readonly CST.SourceToken[] | undefined): boolean {
  if (sep === undefined) {
    return false;
  }
  for (const tok of sep) {
    if (tok.type === 'map-value-ind') {
      return true;
    }
  }
  return false;
}

interface CstInspectionResult {
  readonly hasError: boolean;
  readonly spans: CommentSpan[];
  readonly hasFmtOrIgnore: boolean;
  readonly hasNoqa: boolean;
  readonly totalComments: number;
}

/**
 * Single-pass CST validator & comment collector: detects CST `error` tokens, `flow-error-end`,
 * and unquoted Jinja brace-colon patterns (e.g., `msg: {{ x }}`, `msg: [{{ a }}]`), while
 * extracting comment spans, total comment count, and pragma presence flags in one traversal.
 */
function inspectCstSyntaxAndComments(
  tokens: readonly CST.Token[],
  index: OffsetIndex,
): CstInspectionResult {
  let hasError = false;
  const spans: CommentSpan[] = [];
  let hasFmtOrIgnore = false;
  let hasNoqa = false;
  let totalComments = 0;

  const recordComment = (tok: CST.SourceToken): void => {
    totalComments += 1;
    if (tok.offset >= 0) {
      spans.push({ line: index.positionAt(tok.offset).line, text: tok.source });
      if (!hasFmtOrIgnore || !hasNoqa) {
        const lower = tok.source.toLowerCase();
        if (
          !hasFmtOrIgnore &&
          (lower.includes('fmt') ||
            lower.includes('prettier-ignore') ||
            lower.includes('ansible-lens-ignore'))
        ) {
          hasFmtOrIgnore = true;
        }
        if (!hasNoqa && lower.includes('noqa')) {
          hasNoqa = true;
        }
      }
    }
  };

  const inspectArr = (arr: readonly CST.Token[] | undefined): void => {
    if (arr === undefined || hasError) {
      return;
    }
    for (let i = 0; i < arr.length; i++) {
      const st = arr[i]!;
      if (st.type === 'error' || st.type === 'flow-error-end') {
        hasError = true;
        return;
      }
      if (st.type === 'comment') {
        recordComment(st);
      }
    }
  };

  const inspectToken = (tok: CST.Token | null | undefined): void => {
    if (hasError || tok === null || tok === undefined) {
      return;
    }
    switch (tok.type) {
      case 'error':
      case 'flow-error-end':
        hasError = true;
        return;
      case 'comment':
        recordComment(tok);
        break;
      case 'document':
        inspectArr(tok.start);
        inspectToken(tok.value);
        inspectArr(tok.end);
        break;
      case 'doc-end':
        inspectArr(tok.end);
        break;
      case 'scalar':
      case 'single-quoted-scalar':
      case 'double-quoted-scalar':
      case 'alias':
        inspectArr(tok.end);
        break;
      case 'block-scalar':
        inspectArr(tok.props);
        break;
      case 'block-map':
      case 'block-seq':
        for (let i = 0; i < tok.items.length; i++) {
          const item = tok.items[i]!;
          inspectArr(item.start);
          if ('key' in item) inspectToken(item.key);
          if ('sep' in item) inspectArr(item.sep);
          inspectToken(item.value);
          if (hasError) return;
        }
        break;
      case 'flow-collection': {
        const isFlowMap = tok.start.source === '{';
        for (let i = 0; i < tok.items.length; i++) {
          const item = tok.items[i]!;
          if (
            isFlowMap &&
            item.key !== null &&
            item.key !== undefined &&
            item.key.type === 'flow-collection' &&
            item.key.start.source === '{' &&
            (!hasMapValueIndicator(item.sep) || item.start.length === 0)
          ) {
            hasError = true;
            return;
          }
          inspectArr(item.start);
          inspectToken(item.key);
          inspectArr(item.sep);
          inspectToken(item.value);
          if (hasError) return;
        }
        inspectArr(tok.end);
        break;
      }
      default:
        break;
    }
  };

  for (let i = 0; i < tokens.length; i++) {
    inspectToken(tokens[i]);
    if (hasError) {
      return { hasError: true, spans, hasFmtOrIgnore, hasNoqa, totalComments };
    }
  }

  return { hasError: false, spans, hasFmtOrIgnore, hasNoqa, totalComments };
}

function inferKindFromCst(
  tokens: readonly CST.Token[],
  detected: AnsibleDocumentKind,
): AnsibleDocumentKind {
  if (detected !== 'unknown') {
    return detected;
  }
  for (const tok of tokens) {
    if (tok.type === 'document' && tok.value?.type === 'block-seq') {
      for (const item of tok.value.items) {
        if (item.value?.type === 'block-map') {
          for (const entry of item.value.items) {
            if ('sep' in entry && entry.sep !== undefined && entry.key && CST.isScalar(entry.key)) {
              const keyVal = CST.resolveAsScalar(entry.key)?.value;
              if (keyVal !== undefined && PLAY_DISCRIMINATOR_KEYS.has(keyVal)) {
                return 'playbook';
              }
            }
          }
        }
      }
      return 'tasks';
    }
  }
  return detected;
}

function trimHorizontalEnd(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (ch !== ' ' && ch !== '\t') {
      break;
    }
    end -= 1;
  }
  return text.slice(0, end);
}

function formatCommentSource(rawComment: string, requireSpace: boolean): string {
  const trimmed = trimHorizontalEnd(rawComment);
  if (!requireSpace || trimmed.length === 0) {
    return trimmed;
  }

  // Exempt shebang (`#!`) and `#cloud-config`
  if (trimmed.startsWith('#!')) {
    return trimmed;
  }
  if (
    trimmed === '#cloud-config' ||
    trimmed.startsWith('#cloud-config ') ||
    trimmed.startsWith('#cloud-config\t')
  ) {
    return trimmed;
  }

  let hashEnd = 0;
  while (hashEnd < trimmed.length && trimmed[hashEnd] === '#') {
    hashEnd += 1;
  }
  // Bare `#`, `##`, `####` banners (all hashes) stay untouched
  if (hashEnd === 0 || hashEnd === trimmed.length) {
    return trimmed;
  }

  const afterHashes = trimmed.slice(hashEnd);
  if (afterHashes[0] === ' ' || afterHashes[0] === '\t') {
    return trimmed;
  }

  return `${trimmed.slice(0, hashEnd)} ${afterHashes}`;
}

interface TokenLineGroup {
  readonly tokens: CST.SourceToken[];
  readonly origLine: number | undefined;
}

function splitSourceTokensIntoLines(
  tokens: readonly CST.SourceToken[],
  index: OffsetIndex,
  fallbackLine: number | undefined,
): TokenLineGroup[] {
  const groups: TokenLineGroup[] = [];
  let current: CST.SourceToken[] = [];
  let currentLine: number | undefined;

  for (const tok of tokens) {
    const tokLine = getOriginalLine(tok, index);
    if (currentLine === undefined && tokLine !== undefined) {
      currentLine = tokLine;
    }
    current.push(tok);
    if (tok.type === 'newline') {
      groups.push({ tokens: current, origLine: currentLine ?? fallbackLine });
      current = [];
      currentLine = undefined;
    }
  }

  if (current.length > 0) {
    groups.push({ tokens: current, origLine: currentLine ?? fallbackLine });
  }

  return groups;
}

/**
 * Formats line-level spaces and `#` comments inside a `SourceToken[]` array line-by-line,
 * leaving any line protected by `# fmt`, `# prettier-ignore`, or out-of-range untouched.
 */
function formatCommentLinesInArray(
  tokens: CST.SourceToken[],
  commentIndent: number,
  trailingIndent: number | undefined,
  ctx: FormatContext,
  fallbackLine: number | undefined,
  stripTrailingSpacesOnEmptyLines = true,
  skipFirstLineIndent = false,
): void {
  const groups = splitSourceTokensIntoLines(tokens, ctx.index, fallbackLine);
  if (groups.length === 0) {
    if (trailingIndent !== undefined && trailingIndent > 0 && !isLineProtected(fallbackLine, ctx)) {
      tokens.push(makeSyntheticToken('space', ' '.repeat(trailingIndent)));
    }
    return;
  }

  const rebuilt: CST.SourceToken[] = [];
  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx]!;
    const isLast = gIdx === groups.length - 1;
    const hasNewline = group.tokens.some((t) => t.type === 'newline');

    if (isLineProtected(group.origLine, ctx)) {
      rebuilt.push(...group.tokens);
      continue;
    }

    // Trailing horizontal indent line after last newline (before child node)
    if (isLast && !hasNewline && group.tokens.every((t) => t.type === 'space')) {
      if (trailingIndent !== undefined) {
        if (trailingIndent > 0 && !(skipFirstLineIndent && gIdx === 0)) {
          rebuilt.push(makeSyntheticToken('space', ' '.repeat(trailingIndent)));
        }
      } else {
        rebuilt.push(...group.tokens);
      }
      continue;
    }

    // Standalone comment line (optional space + comment + optional space + newline)
    const nonSpace = group.tokens.filter((t) => t.type !== 'space' && t.type !== 'newline');
    if (nonSpace.length === 1 && nonSpace[0]!.type === 'comment') {
      const cTok = nonSpace[0]!;
      cTok.source = formatCommentSource(cTok.source, ctx.commentsRequireSpace);
      if (commentIndent > 0 && !(skipFirstLineIndent && gIdx === 0)) {
        rebuilt.push(makeSyntheticToken('space', ' '.repeat(commentIndent)));
      }
      rebuilt.push(cTok);
      if (hasNewline) {
        rebuilt.push(makeSyntheticToken('newline', '\n'));
      }
      continue;
    }

    // Empty / whitespace-only line ending in newline
    if (nonSpace.length === 0 && hasNewline) {
      if (!stripTrailingSpacesOnEmptyLines) {
        rebuilt.push(...group.tokens);
      } else {
        rebuilt.push(makeSyntheticToken('newline', '\n'));
      }
      continue;
    }

    // Other line inside array: normalize inline comments & strip trailing spaces
    const lineOut: CST.SourceToken[] = [];
    for (let i = 0; i < group.tokens.length; i++) {
      const tok = group.tokens[i]!;
      if (tok.type === 'comment') {
        tok.source = formatCommentSource(tok.source, ctx.commentsRequireSpace);
        if (lineOut.length > 0) {
          while (lineOut.length > 0 && lineOut[lineOut.length - 1]!.type === 'space') {
            lineOut.pop();
          }
          if (lineOut.length > 0) {
            const minSpaces = Math.max(1, ctx.commentsMinSpaces);
            lineOut.push(makeSyntheticToken('space', ' '.repeat(minSpaces)));
          } else if (commentIndent > 0) {
            lineOut.push(makeSyntheticToken('space', ' '.repeat(commentIndent)));
          }
        }
        lineOut.push(tok);
      } else if (tok.type === 'newline') {
        while (lineOut.length > 0 && lineOut[lineOut.length - 1]!.type === 'space') {
          lineOut.pop();
        }
        lineOut.push(makeSyntheticToken('newline', '\n'));
      } else {
        lineOut.push(tok);
      }
    }
    rebuilt.push(...lineOut);
  }

  tokens.splice(0, tokens.length, ...rebuilt);
}

function getFirstContentLineOfTokens(
  tokens: readonly CST.Token[] | undefined,
  index: OffsetIndex,
): number | undefined {
  if (tokens === undefined) {
    return undefined;
  }
  for (const tok of tokens) {
    if (tok.type !== 'space' && tok.type !== 'newline' && tok.type !== 'comment') {
      const l = getOriginalLine(tok, index);
      if (l !== undefined) {
        return l;
      }
    }
  }
  return undefined;
}

function getTokenStartLine(
  tok: CST.Token | null | undefined,
  index: OffsetIndex,
): number | undefined {
  if (tok === null || tok === undefined) {
    return undefined;
  }
  if ('offset' in tok && typeof tok.offset === 'number' && tok.offset >= 0) {
    return index.positionAt(tok.offset).line;
  }
  return undefined;
}

function ensureDocumentStartMarker(tokens: CST.Token[], ctx: FormatContext): void {
  if (ctx.effective.documentStart === false) {
    return;
  }

  const firstDocIdx = tokens.findIndex((t) => t.type === 'document');
  const firstDoc = firstDocIdx !== -1 ? (tokens[firstDocIdx] as CST.Document) : undefined;

  if (firstDoc !== undefined) {
    const docStartTok = firstDoc.start.find((t) => t.type === 'doc-start');
    if (docStartTok !== undefined) {
      const docStartLine = getOriginalLine(docStartTok, ctx.index);
      if (!isLineProtected(docStartLine, ctx)) {
        // Normalize spaces on the `---` line
        const dsIdx = firstDoc.start.indexOf(docStartTok);
        let nlIdx = firstDoc.start.findIndex((t, i) => i > dsIdx && t.type === 'newline');
        if (nlIdx === -1) {
          nlIdx = firstDoc.start.length;
        }
        const beforeDs = firstDoc.start.slice(0, dsIdx);
        // Strip leading spaces before `---` on the same line
        while (beforeDs.length > 0 && beforeDs[beforeDs.length - 1]!.type === 'space') {
          beforeDs.pop();
        }
        const onDsLineAfter = firstDoc.start.slice(dsIdx + 1, nlIdx);
        const afterLine = firstDoc.start.slice(nlIdx);
        const commentTok = onDsLineAfter.find((t) => t.type === 'comment');
        const rebuiltDsLine: CST.SourceToken[] = [docStartTok];
        if (commentTok !== undefined) {
          commentTok.source = formatCommentSource(commentTok.source, ctx.commentsRequireSpace);
          rebuiltDsLine.push(
            makeSyntheticToken('space', ' '.repeat(Math.max(1, ctx.commentsMinSpaces))),
            commentTok,
          );
        }
        if (afterLine.length === 0 || afterLine[0]!.type !== 'newline') {
          rebuiltDsLine.push(makeSyntheticToken('newline', '\n'));
        }
        firstDoc.start = [...beforeDs, ...rebuiltDsLine, ...afterLine];
      }
      return;
    }
  }

  // No `doc-start` exists yet; do not insert if range doesn't include line 0 or line 0 is suppressed
  if (ctx.range !== undefined && ctx.range.start.line > 0) {
    return;
  }
  if (ctx.suppressions.isLineFmtSuppressed(0) || ctx.suppressions.isNodeIgnoredAtLine(0)) {
    return;
  }

  // Find insertion point at stream level: after BOM, directives, and leading `#!` shebang,
  // but BEFORE top-of-file header comments (`# Header` -> `---\n# Header`).
  let insertAt = 0;
  while (insertAt < tokens.length) {
    const t = tokens[insertAt]!;
    if (t.type === 'byte-order-mark' || t.type === 'directive') {
      insertAt += 1;
      if (tokens[insertAt]?.type === 'newline') {
        insertAt += 1;
      }
      continue;
    }
    if (t.type === 'comment' && t.source.startsWith('#!')) {
      insertAt += 1;
      if (tokens[insertAt]?.type === 'newline') {
        insertAt += 1;
      }
      continue;
    }
    if (
      t.type === 'comment' &&
      (t.source === '#cloud-config' || t.source.startsWith('#cloud-config '))
    ) {
      insertAt += 1;
      if (tokens[insertAt]?.type === 'newline') {
        insertAt += 1;
      }
      continue;
    }
    break;
  }

  // Drop leading blank lines right at insertion point
  while (
    insertAt < tokens.length &&
    (tokens[insertAt]!.type === 'newline' || tokens[insertAt]!.type === 'space')
  ) {
    const l = getOriginalLine(tokens[insertAt]!, ctx.index);
    if (isLineProtected(l, ctx)) {
      break;
    }
    tokens.splice(insertAt, 1);
  }

  const hasLeadingStreamComments =
    firstDocIdx !== -1 && tokens.slice(insertAt, firstDocIdx).some((t) => t.type === 'comment');

  if (firstDoc !== undefined && !hasLeadingStreamComments) {
    // Strip leading blank lines inside doc.start before doc.value if doc had no comments
    while (
      firstDoc.start.length > 0 &&
      (firstDoc.start[0]!.type === 'newline' || firstDoc.start[0]!.type === 'space')
    ) {
      const l = getOriginalLine(firstDoc.start[0]!, ctx.index);
      if (isLineProtected(l, ctx)) {
        break;
      }
      firstDoc.start.shift();
    }
    firstDoc.start.unshift(
      makeSyntheticToken('doc-start', '---'),
      makeSyntheticToken('newline', '\n'),
    );
  } else {
    tokens.splice(
      insertAt,
      0,
      makeSyntheticToken('doc-start', '---'),
      makeSyntheticToken('newline', '\n'),
    );
  }
}

function formatScalarEndArray(
  end: CST.SourceToken[] | undefined,
  commentIndent: number,
  ctx: FormatContext,
  fallbackLine: number | undefined,
): void {
  if (end === undefined || end.length === 0) {
    return;
  }
  if (!ctx.hasLineProtections) {
    if (end.length === 1 && end[0]!.type === 'newline') {
      if (end[0]!.source !== '\n') {
        end[0]!.source = '\n';
      }
      return;
    }
    if (end.length === 2 && end[0]!.type === 'space' && end[1]!.type === 'newline') {
      end.shift();
      if (end[0]!.source !== '\n') {
        end[0]!.source = '\n';
      }
      return;
    }
  }
  const groups = splitSourceTokensIntoLines(end, ctx.index, fallbackLine);
  const rebuilt: CST.SourceToken[] = [];
  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx]!;
    if (isLineProtected(group.origLine, ctx)) {
      rebuilt.push(...group.tokens);
      continue;
    }
    const hasNewline = group.tokens.some((t) => t.type === 'newline');
    const nonSpace = group.tokens.filter((t) => t.type !== 'space' && t.type !== 'newline');

    if (gIdx === 0) {
      // Same line as scalar value: optional space + inline comment + newline
      const cTok = nonSpace.find((t) => t.type === 'comment');
      if (cTok !== undefined) {
        cTok.source = formatCommentSource(cTok.source, ctx.commentsRequireSpace);
        rebuilt.push(
          makeSyntheticToken('space', getSpaces(Math.max(1, ctx.commentsMinSpaces))),
          cTok,
        );
        if (hasNewline) {
          rebuilt.push(makeSyntheticToken('newline', '\n'));
        }
      } else if (hasNewline) {
        rebuilt.push(makeSyntheticToken('newline', '\n'));
      }
    } else if (nonSpace.length === 1 && nonSpace[0]!.type === 'comment') {
      const cTok = nonSpace[0]!;
      cTok.source = formatCommentSource(cTok.source, ctx.commentsRequireSpace);
      if (commentIndent > 0) {
        rebuilt.push(makeSyntheticToken('space', getSpaces(commentIndent)));
      }
      rebuilt.push(cTok);
      if (hasNewline) {
        rebuilt.push(makeSyntheticToken('newline', '\n'));
      }
    } else if (nonSpace.length === 0 && hasNewline) {
      rebuilt.push(makeSyntheticToken('newline', '\n'));
    } else {
      rebuilt.push(...group.tokens);
    }
  }
  end.splice(0, end.length, ...rebuilt);
}

function formatFlowScalarValue(
  scalar: CST.FlowScalar,
  isValuePosition: boolean,
  isOpaque: boolean,
  commentIndent: number,
  ctx: FormatContext,
  hasExplicitTag = false,
): void {
  const line =
    ctx.hasLineProtections || ctx.hasNoqa ? getOriginalLine(scalar, ctx.index) : undefined;

  if (!isOpaque && isValuePosition && !isLineProtected(line, ctx)) {
    // 1. yaml[truthy] on untagged plain scalar values ONLY
    if (!hasExplicitTag && scalar.type === 'scalar' && ctx.effective.truthy !== false) {
      const src = scalar.source;
      const toTrue = TRUTHY_TO_TRUE.has(src);
      const toFalse = !toTrue && TRUTHY_TO_FALSE.has(src);
      if (
        (toTrue || toFalse) &&
        !ctx.truthyAllowedSet.has(src) &&
        (!ctx.hasNoqa ||
          line === undefined ||
          !ctx.suppressions.isRuleNoqaSuppressed(line, 'yaml[truthy]'))
      ) {
        scalar.source = toTrue ? 'true' : 'false';
      }
    }

    // 2. jinja[spacing] on single-line scalar values (plain, single-quoted, double-quoted)
    if (
      scalar.type !== 'alias' &&
      ctx.effective.jinjaSpacing !== false &&
      scalar.source.includes('{') &&
      !scalar.source.includes('\n') &&
      !scalar.source.includes('\r') &&
      (!ctx.hasNoqa ||
        line === undefined ||
        !ctx.suppressions.isRuleNoqaSuppressed(line, 'jinja[spacing]'))
    ) {
      scalar.source = formatJinjaSpacingInScalar(scalar.source);
    }
  }

  if (!isOpaque && scalar.end !== undefined) {
    formatScalarEndArray(scalar.end, commentIndent, ctx, line);
  } else if (isOpaque && scalar.end !== undefined) {
    ctx.opaqueContainers.add(scalar.end);
  }
}

function isBlockScalarOutsideRange(
  val: CST.BlockScalar,
  headerLine: number | undefined,
  ctx: FormatContext,
): boolean {
  if (ctx.range === undefined || headerLine === undefined) {
    return false;
  }
  if (headerLine < ctx.range.start.line || headerLine > ctx.range.end.line) {
    return true;
  }
  const source = val.source;
  const endsWithNl = source.endsWith('\n');
  const trimmed = endsWithNl ? source.slice(0, -1) : source;
  const contentLineCount = trimmed.length === 0 ? 0 : trimmed.split('\n').length;
  const bodyEndLine = headerLine + contentLineCount;
  return bodyEndLine > ctx.range.end.line;
}

function containsBlockScalarOutsideRange(
  tok: CST.Token | null | undefined,
  ctx: FormatContext,
): boolean {
  if (ctx.range === undefined || tok === null || tok === undefined) {
    return false;
  }
  const stack: CST.Token[] = [tok];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === undefined) {
      continue;
    }
    if (cur.type === 'block-scalar') {
      const headerLine = getOriginalLine(cur.props[0] ?? cur, ctx.index);
      if (isBlockScalarOutsideRange(cur, headerLine, ctx)) {
        return true;
      }
      continue;
    }
    if (cur.type === 'block-map' || cur.type === 'block-seq') {
      for (const item of cur.items) {
        if (item.value !== undefined) {
          stack.push(item.value);
        }
      }
    }
  }
  return false;
}

function shiftBlockScalarLines(
  scalar: CST.BlockScalar,
  deltaIndent: number,
  newParentIndent: number,
  isTaggedOpaque: boolean,
): void {
  const lines = scalar.source.split('\n');
  const endsWithNl = scalar.source.endsWith('\n');
  const contentLines = endsWithNl ? lines.slice(0, -1) : lines;

  let minLeading = Number.POSITIVE_INFINITY;
  for (const line of contentLines) {
    if (line.trim().length === 0) {
      continue;
    }
    let spaces = 0;
    while (spaces < line.length && line[spaces] === ' ') {
      spaces += 1;
    }
    if (spaces < minLeading) {
      minLeading = spaces;
    }
  }

  if (minLeading === Number.POSITIVE_INFINITY) {
    scalar.indent = newParentIndent;
    return;
  }

  if (isTaggedOpaque) {
    // Tagged !vault / !unsafe payloads stay 100% verbatim unless shifting parent right
    // would make `minLeading <= newParentIndent` (which would become invalid YAML).
    if (deltaIndent <= 0 || minLeading > newParentIndent) {
      return;
    }
  }

  if (deltaIndent === 0) {
    scalar.indent = newParentIndent;
    return;
  }

  if (deltaIndent > 0) {
    const pad = ' '.repeat(deltaIndent);
    const shifted = contentLines.map((line) => (line.length === 0 ? '' : `${pad}${line}`));
    scalar.source = endsWithNl ? `${shifted.join('\n')}\n` : shifted.join('\n');
    scalar.indent = newParentIndent;
    return;
  }

  const leftShift = -deltaIndent;
  if (minLeading - leftShift > newParentIndent && minLeading >= leftShift) {
    const shifted = contentLines.map((line) => {
      if (line.length === 0) {
        return '';
      }
      if (line.trim().length === 0) {
        return line.length >= leftShift ? line.slice(leftShift) : '';
      }
      return line.slice(leftShift);
    });
    scalar.source = endsWithNl ? `${shifted.join('\n')}\n` : shifted.join('\n');
  }
  scalar.indent = newParentIndent;
}

function stripTrailingSpacesInTokenEnd(tok: CST.Token | null | undefined): void {
  if (tok === null || tok === undefined) {
    return;
  }
  if (
    tok.type === 'scalar' ||
    tok.type === 'single-quoted-scalar' ||
    tok.type === 'double-quoted-scalar' ||
    tok.type === 'alias'
  ) {
    if (tok.end) {
      while (tok.end.length > 0 && tok.end[tok.end.length - 1]!.type === 'space') {
        tok.end.pop();
      }
    }
  } else if (tok.type === 'flow-collection') {
    while (tok.end.length > 0 && tok.end[tok.end.length - 1]!.type === 'space') {
      tok.end.pop();
    }
  }
}

function setTrailingSpaceOnFlowItem(item: CST.CollectionItem, pad: string): void {
  const targetTok = item.value ?? (item.sep && item.sep.length > 0 ? undefined : item.key);
  if (targetTok !== undefined && targetTok !== null) {
    if (
      targetTok.type === 'scalar' ||
      targetTok.type === 'single-quoted-scalar' ||
      targetTok.type === 'double-quoted-scalar' ||
      targetTok.type === 'alias'
    ) {
      if (targetTok.end === undefined) {
        targetTok.end = [];
      }
      while (
        targetTok.end.length > 0 &&
        targetTok.end[targetTok.end.length - 1]!.type === 'space'
      ) {
        targetTok.end.pop();
      }
      if (pad.length > 0) {
        targetTok.end.push(makeSyntheticToken('space', pad));
      }
      return;
    }
    if (targetTok.type === 'flow-collection') {
      while (
        targetTok.end.length > 0 &&
        targetTok.end[targetTok.end.length - 1]!.type === 'space'
      ) {
        targetTok.end.pop();
      }
      if (pad.length > 0) {
        targetTok.end.push(makeSyntheticToken('space', pad));
      }
      return;
    }
  }
  if (item.sep !== undefined) {
    while (item.sep.length > 0 && item.sep[item.sep.length - 1]!.type === 'space') {
      item.sep.pop();
    }
    if (pad.length > 0) {
      item.sep.push(makeSyntheticToken('space', pad));
    }
  }
}

function isFlowCollectionSingleLine(flowCol: CST.FlowCollection): boolean {
  const hasNl = (arr: readonly CST.Token[] | undefined): boolean => {
    if (!arr) return false;
    return arr.some((t) => t.type === 'newline');
  };
  for (const item of flowCol.items) {
    if (hasNl(item.start) || hasNl(item.sep)) {
      return false;
    }
    if (item.key && item.key.type === 'flow-collection' && !isFlowCollectionSingleLine(item.key)) {
      return false;
    }
    if (
      item.value &&
      item.value.type === 'flow-collection' &&
      !isFlowCollectionSingleLine(item.value)
    ) {
      return false;
    }
    if (
      item.value &&
      (item.value.type === 'scalar' ||
        item.value.type === 'single-quoted-scalar' ||
        item.value.type === 'double-quoted-scalar' ||
        item.value.type === 'alias') &&
      hasNl(item.value.end)
    ) {
      return false;
    }
  }
  const closeIdx = flowCol.end.findIndex(
    (t) => t.type === 'flow-map-end' || t.type === 'flow-seq-end',
  );
  const beforeClose = closeIdx !== -1 ? flowCol.end.slice(0, closeIdx) : flowCol.end;
  return !hasNl(beforeClose);
}

function markSubtreeOpaque(tok: CST.Token | null | undefined, ctx: FormatContext): void {
  if (tok === null || tok === undefined) {
    return;
  }
  ctx.opaqueContainers.add(tok);
  switch (tok.type) {
    case 'document':
      ctx.opaqueContainers.add(tok.start);
      markSubtreeOpaque(tok.value, ctx);
      if (tok.end) ctx.opaqueContainers.add(tok.end);
      break;
    case 'doc-end':
      if (tok.end) ctx.opaqueContainers.add(tok.end);
      break;
    case 'scalar':
    case 'single-quoted-scalar':
    case 'double-quoted-scalar':
    case 'alias':
      if (tok.end) ctx.opaqueContainers.add(tok.end);
      break;
    case 'block-scalar':
      ctx.opaqueContainers.add(tok.props);
      break;
    case 'block-map':
    case 'block-seq':
      for (const item of tok.items) {
        ctx.opaqueContainers.add(item.start);
        if ('key' in item) markSubtreeOpaque(item.key, ctx);
        if ('sep' in item && item.sep !== undefined) ctx.opaqueContainers.add(item.sep);
        markSubtreeOpaque(item.value, ctx);
      }
      break;
    case 'flow-collection':
      for (const item of tok.items) {
        ctx.opaqueContainers.add(item.start);
        markSubtreeOpaque(item.key, ctx);
        if (item.sep) ctx.opaqueContainers.add(item.sep);
        markSubtreeOpaque(item.value, ctx);
      }
      ctx.opaqueContainers.add(tok.end);
      break;
    default:
      break;
  }
}

function formatFlowCollection(
  flowCol: CST.FlowCollection,
  targetIndent: number,
  isValuePosition: boolean,
  isOpaque: boolean,
  ctx: FormatContext,
): void {
  if (isOpaque) {
    markSubtreeOpaque(flowCol, ctx);
    return;
  }

  const startLine = getOriginalLine(flowCol.start, ctx.index);
  if (startLine !== undefined && ctx.suppressions.isNodeIgnoredAtLine(startLine)) {
    markSubtreeOpaque(flowCol, ctx);
    return;
  }

  const singleLine = isFlowCollectionSingleLine(flowCol);

  if (singleLine) {
    if (isLineProtected(startLine, ctx)) {
      // Keep the entire single-line flow collection untouched
      return;
    }

    const isFlowMap = flowCol.start.source === '{';
    const innerPad = isFlowMap
      ? ' '.repeat(ctx.bracesSpacesInside)
      : ' '.repeat(ctx.bracketsSpacesInside);

    const nonEmptyItems = flowCol.items.filter(
      (it) =>
        (it.key !== undefined && it.key !== null) ||
        it.value !== undefined ||
        it.start.some(
          (t) =>
            t.type === 'comma' || t.type === 'comment' || t.type === 'tag' || t.type === 'anchor',
        ),
    );

    const closeIdx = flowCol.end.findIndex(
      (t) => t.type === 'flow-map-end' || t.type === 'flow-seq-end',
    );
    const hasCommentsInside =
      flowCol.items.some(
        (it) =>
          it.start.some((t) => t.type === 'comment') || it.sep?.some((t) => t.type === 'comment'),
      ) ||
      (closeIdx > 0 && flowCol.end.slice(0, closeIdx).some((t) => t.type === 'comment'));

    if (!hasCommentsInside && nonEmptyItems.length === 0) {
      flowCol.items = [];
      if (closeIdx > 0) {
        flowCol.end.splice(0, closeIdx);
      }
    } else if (!hasCommentsInside) {
      flowCol.items = nonEmptyItems;
      if (closeIdx > 0) {
        // Strip spaces immediately before closing delimiter; padding lives on last item
        flowCol.end.splice(0, closeIdx);
      }

      for (let i = 0; i < flowCol.items.length; i++) {
        const item = flowCol.items[i]!;
        const itemOpaque = hasOpaqueTag(item.start) || hasOpaqueTag(item.sep);
        const isTrailingCommaOnly =
          (item.key === undefined || item.key === null) && item.value === undefined;

        // Normalize item.start
        const tagsAnchors = item.start.filter((t) => t.type === 'tag' || t.type === 'anchor');
        if (i === 0) {
          const rebuiltStart: CST.SourceToken[] = [];
          if (innerPad.length > 0) {
            rebuiltStart.push(makeSyntheticToken('space', innerPad));
          }
          for (const ta of tagsAnchors) {
            rebuiltStart.push(ta, makeSyntheticToken('space', ' '));
          }
          item.start = rebuiltStart;
        } else {
          const prev = flowCol.items[i - 1]!;
          stripTrailingSpacesInTokenEnd(prev.value);
          stripTrailingSpacesInTokenEnd(prev.key);
          if (prev.sep && prev.value === undefined) {
            while (prev.sep.length > 0 && prev.sep[prev.sep.length - 1]!.type === 'space') {
              prev.sep.pop();
            }
          }
          const commaTok = item.start.find((t) => t.type === 'comma');
          const rebuiltStart: CST.SourceToken[] = [];
          if (commaTok !== undefined) {
            rebuiltStart.push(commaTok);
          }
          if (isTrailingCommaOnly) {
            if (innerPad.length > 0) {
              rebuiltStart.push(makeSyntheticToken('space', innerPad));
            }
          } else {
            rebuiltStart.push(makeSyntheticToken('space', ' '));
            for (const ta of tagsAnchors) {
              rebuiltStart.push(ta, makeSyntheticToken('space', ' '));
            }
          }
          item.start = rebuiltStart;
        }

        // Format item.key (if map entry)
        if (item.key !== undefined && item.key !== null) {
          if (item.key.type === 'flow-collection') {
            formatFlowCollection(
              item.key,
              targetIndent,
              false,
              itemOpaque && hasOpaqueTag(item.start),
              ctx,
            );
          } else if (
            item.key.type === 'scalar' ||
            item.key.type === 'single-quoted-scalar' ||
            item.key.type === 'double-quoted-scalar' ||
            item.key.type === 'alias'
          ) {
            stripTrailingSpacesInTokenEnd(item.key);
          }
        }

        // Normalize item.sep (`:` in flow map)
        if (item.sep !== undefined && item.sep.length > 0) {
          const colonIdx = item.sep.findIndex((t) => t.type === 'map-value-ind');
          if (colonIdx !== -1) {
            const sepTagsAnchors = item.sep.filter((t) => t.type === 'tag' || t.type === 'anchor');
            const rebuiltSep: CST.SourceToken[] = [item.sep[colonIdx]!];
            if (item.value !== undefined || sepTagsAnchors.length > 0) {
              rebuiltSep.push(makeSyntheticToken('space', ' '));
              for (const ta of sepTagsAnchors) {
                rebuiltSep.push(ta, makeSyntheticToken('space', ' '));
              }
            }
            item.sep = rebuiltSep;
          }
        }

        // Format item.value
        if (item.value !== undefined) {
          if (item.value.type === 'flow-collection') {
            formatFlowCollection(item.value, targetIndent, isValuePosition, itemOpaque, ctx);
          } else if (
            item.value.type === 'scalar' ||
            item.value.type === 'single-quoted-scalar' ||
            item.value.type === 'double-quoted-scalar' ||
            item.value.type === 'alias'
          ) {
            const valTagged =
              item.key !== undefined && item.key !== null
                ? hasAnyYamlTag(item.sep)
                : hasAnyYamlTag(item.start);
            formatFlowScalarValue(item.value, true, itemOpaque, targetIndent, ctx, valTagged);
          }
        }
      }

      const lastItem = flowCol.items[flowCol.items.length - 1]!;
      const lastIsTrailingCommaOnly =
        (lastItem.key === undefined || lastItem.key === null) && lastItem.value === undefined;
      if (!lastIsTrailingCommaOnly) {
        setTrailingSpaceOnFlowItem(lastItem, innerPad);
      }
    }

    // Format flowCol.end AFTER closing `}` / `]`
    const postCloseIdx = flowCol.end.findIndex(
      (t) => t.type === 'flow-map-end' || t.type === 'flow-seq-end',
    );
    if (postCloseIdx !== -1) {
      const prefix = flowCol.end.slice(0, postCloseIdx + 1);
      const tail = flowCol.end.slice(postCloseIdx + 1);
      formatScalarEndArray(tail, targetIndent, ctx, startLine);
      flowCol.end = [...prefix, ...tail];
    }
    flowCol.indent = targetIndent;
    return;
  }

  // Multi-line FlowCollection
  const childIndent = targetIndent + ctx.indentSize;
  for (let i = 0; i < flowCol.items.length; i++) {
    const item = flowCol.items[i]!;
    const itemStartLine =
      getFirstContentLineOfTokens(item.start, ctx.index) ??
      getTokenStartLine(item.key ?? item.value, ctx.index);
    const itemIgnored =
      itemStartLine !== undefined && ctx.suppressions.isNodeIgnoredAtLine(itemStartLine);
    const itemOpaque = itemIgnored || hasOpaqueTag(item.start) || hasOpaqueTag(item.sep);

    if (!itemIgnored) {
      const startFallback = getOriginalLine(item.start[0] ?? flowCol.start, ctx.index);
      const hasComma = item.start.some((t) => t.type === 'comma');
      const hasEntry =
        (item.key !== undefined && item.key !== null) || item.value !== undefined || hasComma;
      const trailingIndentForStart = item.start.some((t) => t.type === 'newline')
        ? hasEntry
          ? childIndent
          : targetIndent
        : undefined;
      formatCommentLinesInArray(
        item.start,
        childIndent,
        trailingIndentForStart,
        ctx,
        startFallback,
      );
      if (i > 0 && hasComma) {
        const prev = flowCol.items[i - 1]!;
        const prevLine = getTokenStartLine(prev.value ?? prev.key, ctx.index);
        if (!isLineProtected(prevLine, ctx)) {
          stripTrailingSpacesInTokenEnd(prev.value);
        }
      }
    } else {
      ctx.opaqueContainers.add(item.start);
    }

    if (item.key !== undefined && item.key !== null) {
      if (item.key.type === 'flow-collection') {
        formatFlowCollection(item.key, childIndent, false, itemOpaque, ctx);
      }
    }

    if (item.sep !== undefined && item.sep.length > 0 && !itemOpaque) {
      const sepLine = getOriginalLine(item.sep[0]!, ctx.index);
      if (!isLineProtected(sepLine, ctx)) {
        const colonIdx = item.sep.findIndex((t) => t.type === 'map-value-ind');
        if (colonIdx !== -1 && !item.sep.some((t) => t.type === 'newline')) {
          const sepTags = item.sep.filter((t) => t.type === 'tag' || t.type === 'anchor');
          const rebuilt: CST.SourceToken[] = [item.sep[colonIdx]!];
          if (item.value !== undefined || sepTags.length > 0) {
            rebuilt.push(makeSyntheticToken('space', ' '));
            for (const ta of sepTags) {
              rebuilt.push(ta, makeSyntheticToken('space', ' '));
            }
          }
          item.sep = rebuilt;
        }
      }
    } else if (item.sep !== undefined && itemOpaque) {
      ctx.opaqueContainers.add(item.sep);
    }

    if (item.value !== undefined) {
      if (item.value.type === 'flow-collection') {
        formatFlowCollection(item.value, childIndent, isValuePosition, itemOpaque, ctx);
      } else if (
        item.value.type === 'scalar' ||
        item.value.type === 'single-quoted-scalar' ||
        item.value.type === 'double-quoted-scalar' ||
        item.value.type === 'alias'
      ) {
        const valTagged =
          item.key !== undefined && item.key !== null
            ? hasAnyYamlTag(item.sep)
            : hasAnyYamlTag(item.start);
        formatFlowScalarValue(item.value, true, itemOpaque, childIndent, ctx, valTagged);
      }
    }
  }

  // Format closing line of multi-line flowCol
  const closeIdx = flowCol.end.findIndex(
    (t) => t.type === 'flow-map-end' || t.type === 'flow-seq-end',
  );
  if (closeIdx !== -1) {
    const closeTok = flowCol.end[closeIdx]!;
    const closeLine = getOriginalLine(closeTok, ctx.index);
    const beforeClose = flowCol.end.slice(0, closeIdx);
    const afterClose = flowCol.end.slice(closeIdx + 1);
    if (!isLineProtected(closeLine, ctx)) {
      const hasNlBefore = beforeClose.some((t) => t.type === 'newline');
      if (hasNlBefore) {
        formatCommentLinesInArray(beforeClose, childIndent, targetIndent, ctx, closeLine);
      } else {
        // Check if previous item was a trailing-space-only item after newline on closing line
        const lastItem = flowCol.items[flowCol.items.length - 1];
        if (
          lastItem &&
          (lastItem.key === undefined || lastItem.key === null) &&
          lastItem.value === undefined &&
          !lastItem.start.some((t) => t.type === 'comma') &&
          lastItem.start.every((t) => t.type === 'space')
        ) {
          lastItem.start =
            targetIndent > 0 ? [makeSyntheticToken('space', ' '.repeat(targetIndent))] : [];
        }
      }
      formatScalarEndArray(afterClose, targetIndent, ctx, closeLine);
      flowCol.end = [...beforeClose, closeTok, ...afterClose];
    }
  }
  flowCol.indent = targetIndent;
}

function formatCollectionItemSep(
  item: Extract<CST.BlockMap['items'][number], { sep: CST.SourceToken[] }>,
  mapIndent: number,
  childIndent: number,
  isOpaque: boolean,
  ctx: FormatContext,
): void {
  if (isOpaque) {
    ctx.opaqueContainers.add(item.sep);
    return;
  }
  const sep = item.sep;
  if (sep.length === 0) {
    return;
  }

  if (!ctx.hasLineProtections && sep[0]!.type === 'map-value-ind') {
    if (sep.length === 2 && sep[1]!.type === 'space' && item.value !== undefined) {
      if (sep[1]!.source !== ' ') {
        sep[1]!.source = ' ';
      }
      return;
    }
    if (
      sep.length === 3 &&
      sep[1]!.type === 'newline' &&
      sep[2]!.type === 'space' &&
      item.value !== undefined
    ) {
      sep[1]!.source = '\n';
      if (childIndent === 0) {
        sep.pop();
      } else {
        const expected = getSpaces(childIndent);
        if (sep[2]!.source !== expected) {
          sep[2]!.source = expected;
        }
      }
      return;
    }
    if (sep.length === 2 && sep[1]!.type === 'newline') {
      sep[1]!.source = '\n';
      if (item.value !== undefined && childIndent > 0) {
        sep.push(makeSyntheticToken('space', getSpaces(childIndent)));
      }
      return;
    }
  }

  const colonIdx = sep.findIndex((t) => t.type === 'map-value-ind');
  if (colonIdx === -1) {
    return;
  }

  const colonLine = ctx.hasLineProtections ? getOriginalLine(sep[colonIdx]!, ctx.index) : undefined;
  const firstNlIdx = sep.findIndex((t, idx) => idx > colonIdx && t.type === 'newline');

  // 1. Format before and on the `:` line
  const beforeColon = sep.slice(0, colonIdx);
  const colonAndSameLine =
    firstNlIdx === -1 ? sep.slice(colonIdx) : sep.slice(colonIdx, firstNlIdx + 1);
  const afterFirstNl = firstNlIdx === -1 ? [] : sep.slice(firstNlIdx + 1);

  const rebuiltBefore: CST.SourceToken[] = [];
  if (beforeColon.length > 0) {
    if (item.explicitKey && beforeColon.some((t) => t.type === 'newline')) {
      rebuiltBefore.push(...beforeColon);
      formatCommentLinesInArray(rebuiltBefore, mapIndent, mapIndent, ctx, colonLine);
    } else if (isLineProtected(colonLine, ctx)) {
      rebuiltBefore.push(...beforeColon);
    }
    // For implicit keys, drop spaces immediately before `:` (`key : val` -> `key: val`)
  }

  let rebuiltSameLine: CST.SourceToken[];
  if (isLineProtected(colonLine, ctx)) {
    rebuiltSameLine = [...colonAndSameLine];
  } else {
    const colonTok = sep[colonIdx]!;
    const restOnLine = colonAndSameLine.slice(1);
    const hasNl = restOnLine.some((t) => t.type === 'newline');
    const tagsAnchors = restOnLine.filter((t) => t.type === 'tag' || t.type === 'anchor');
    const commentTok = restOnLine.find((t) => t.type === 'comment');
    const hasValueOnSameLine = item.value !== undefined && firstNlIdx === -1;

    rebuiltSameLine = [colonTok];
    for (const ta of tagsAnchors) {
      rebuiltSameLine.push(makeSyntheticToken('space', ' '), ta);
    }

    if (commentTok !== undefined) {
      commentTok.source = formatCommentSource(commentTok.source, ctx.commentsRequireSpace);
      const minSp = Math.max(1, ctx.commentsMinSpaces);
      rebuiltSameLine.push(makeSyntheticToken('space', getSpaces(minSp)), commentTok);
    } else if (hasValueOnSameLine || (tagsAnchors.length > 0 && !hasNl)) {
      rebuiltSameLine.push(makeSyntheticToken('space', ' '));
    }

    if (hasNl) {
      rebuiltSameLine.push(makeSyntheticToken('newline', '\n'));
    }
  }

  // 2. Format after the first newline (own-line comments & trailing indent before nested child)
  if (afterFirstNl.length > 0) {
    const hasChildOnNextLine = item.value !== undefined;
    let effectiveChildIndent = childIndent;
    if (
      ctx.range !== undefined &&
      item.value !== undefined &&
      ((item.value.type === 'block-map' &&
        item.value.indent !== childIndent &&
        containsBlockScalarOutsideRange(item.value, ctx)) ||
        (item.value.type === 'block-seq' &&
          item.value.indent !== childIndent &&
          containsBlockScalarOutsideRange(item.value.items[0]?.value, ctx)))
    ) {
      effectiveChildIndent = item.value.indent;
    }
    formatCommentLinesInArray(
      afterFirstNl,
      effectiveChildIndent,
      hasChildOnNextLine ? effectiveChildIndent : undefined,
      ctx,
      colonLine !== undefined ? colonLine + 1 : undefined,
    );
  }

  item.sep = [...rebuiltBefore, ...rebuiltSameLine, ...afterFirstNl];
}

function formatBlockMap(
  mapNode: CST.BlockMap,
  targetIndent: number,
  isFirstItemInline: boolean,
  isOpaque: boolean,
  ctx: FormatContext,
): void {
  const oldMapIndent = mapNode.indent;
  if (
    ctx.range !== undefined &&
    targetIndent !== oldMapIndent &&
    containsBlockScalarOutsideRange(mapNode, ctx)
  ) {
    targetIndent = oldMapIndent;
  }

  for (let i = 0; i < mapNode.items.length; i++) {
    const item = mapNode.items[i]!;

    if (!('sep' in item) || item.sep === undefined) {
      if (isOpaque) {
        ctx.opaqueContainers.add(item.start);
      } else {
        const fallback = getOriginalLine(item.start[0] ?? mapNode, ctx.index);
        formatCommentLinesInArray(item.start, targetIndent, undefined, ctx, fallback);
      }
      continue;
    }

    const keyLine =
      ctx.hasNodeIgnores || ctx.hasLineProtections
        ? (getTokenStartLine(item.key, ctx.index) ??
          getFirstContentLineOfTokens(item.start, ctx.index) ??
          getOriginalLine(
            item.sep.find((t) => t.type === 'map-value-ind')!,
            ctx.index,
          ))
        : undefined;
    const nodeIgnored =
      ctx.hasNodeIgnores && keyLine !== undefined && ctx.suppressions.isNodeIgnoredAtLine(keyLine);
    const keyOpaque =
      isOpaque || nodeIgnored || (item.start.length > 0 && hasOpaqueTag(item.start));
    const valOpaque = keyOpaque || (item.sep.length > 1 && hasOpaqueTag(item.sep));

    // Format item.start (leading comments, blank lines, key-line indentation)
    if (isOpaque || nodeIgnored) {
      if (nodeIgnored && keyLine !== undefined) {
        // Format comment lines strictly BEFORE keyLine (e.g. `# prettier-ignore`), leave keyLine untouched
        const groups = splitSourceTokensIntoLines(item.start, ctx.index, keyLine);
        const rebuilt: CST.SourceToken[] = [];
        for (const g of groups) {
          if (g.origLine !== undefined && g.origLine >= keyLine) {
            rebuilt.push(...g.tokens);
          } else {
            const sub = [...g.tokens];
            formatCommentLinesInArray(sub, targetIndent, undefined, ctx, g.origLine);
            rebuilt.push(...sub);
          }
        }
        item.start = rebuilt;
      } else {
        ctx.opaqueContainers.add(item.start);
      }
    } else if (!ctx.hasLineProtections && item.start.length === 0) {
      if (!(i === 0 && isFirstItemInline) && targetIndent > 0) {
        item.start = [makeSyntheticToken('space', getSpaces(targetIndent))];
      }
    } else if (
      !ctx.hasLineProtections &&
      item.start.length === 1 &&
      item.start[0]!.type === 'space'
    ) {
      if (i === 0 && isFirstItemInline) {
        item.start = [];
      } else if (targetIndent === 0) {
        item.start = [];
      } else {
        const expected = getSpaces(targetIndent);
        if (item.start[0]!.source !== expected) {
          item.start[0]!.source = expected;
        }
      }
    } else if (
      !ctx.hasLineProtections &&
      item.start.length === 1 &&
      item.start[0]!.type === 'newline'
    ) {
      item.start[0]!.source = '\n';
      if (targetIndent > 0) {
        item.start.push(makeSyntheticToken('space', getSpaces(targetIndent)));
      }
    } else {
      const hasNlInStart = item.start.some((t) => t.type === 'newline');
      const isOwnedByParentPrefix = i === 0 && isFirstItemInline && !hasNlInStart;
      if (!isOwnedByParentPrefix) {
        const startFallback = ctx.hasLineProtections
          ? getOriginalLine(item.start[0] ?? item.key ?? item.sep[0]!, ctx.index)
          : undefined;
        const groups = splitSourceTokensIntoLines(item.start, ctx.index, startFallback);
        if (groups.length === 0) {
          if (!isLineProtected(keyLine, ctx) && targetIndent > 0) {
            item.start = [makeSyntheticToken('space', getSpaces(targetIndent))];
          }
        } else {
          const lastGroup = groups[groups.length - 1]!;
          const lastHasNl = lastGroup.tokens.some((t) => t.type === 'newline');
          if (!lastHasNl) {
            const leadingTokens = groups.slice(0, -1).flatMap((g) => g.tokens);
            formatCommentLinesInArray(leadingTokens, targetIndent, undefined, ctx, startFallback);
            const lastLine = lastGroup.origLine ?? keyLine;
            let rebuiltLast: CST.SourceToken[];
            if (isLineProtected(lastLine, ctx)) {
              rebuiltLast = [...lastGroup.tokens];
            } else {
              let firstNonSpace = 0;
              while (
                firstNonSpace < lastGroup.tokens.length &&
                lastGroup.tokens[firstNonSpace]!.type === 'space'
              ) {
                firstNonSpace += 1;
              }
              const afterSpaces = lastGroup.tokens.slice(firstNonSpace);
              rebuiltLast =
                targetIndent > 0
                  ? [makeSyntheticToken('space', getSpaces(targetIndent)), ...afterSpaces]
                  : [...afterSpaces];
            }
            item.start = [...leadingTokens, ...rebuiltLast];
          } else {
            formatCommentLinesInArray(item.start, targetIndent, targetIndent, ctx, startFallback);
          }
        }
      }
    }

    // Format item.key (only structural flow-collection if ever present; NEVER truthy/jinja!)
    if (item.key !== null && item.key !== undefined) {
      if (item.key.type === 'flow-collection') {
        formatFlowCollection(item.key, targetIndent, false, keyOpaque, ctx);
      } else if (
        (item.key.type === 'scalar' ||
          item.key.type === 'single-quoted-scalar' ||
          item.key.type === 'double-quoted-scalar' ||
          item.key.type === 'alias') &&
        item.key.end !== undefined
      ) {
        if (keyOpaque) {
          ctx.opaqueContainers.add(item.key.end);
        } else {
          formatScalarEndArray(item.key.end, targetIndent, ctx, keyLine);
        }
      }
    }

    // Compute child indent for nested value
    const childIndent =
      item.value?.type === 'block-seq'
        ? targetIndent + (ctx.indentSequences ? ctx.indentSize : 0)
        : targetIndent + ctx.indentSize;

    // Format item.sep
    formatCollectionItemSep(item, targetIndent, childIndent, valOpaque, ctx);

    // Format item.value
    if (item.value !== undefined) {
      const val = item.value;
      if (val.type === 'block-map' || val.type === 'block-seq' || val.type === 'flow-collection') {
        let valOnNextLine = false;
        for (let k = 0; k < item.sep.length; k++) {
          if (item.sep[k]!.type === 'newline') {
            valOnNextLine = true;
            break;
          }
        }
        if (val.type === 'block-map') {
          formatBlockMap(val, childIndent, valOnNextLine, valOpaque, ctx);
        } else if (val.type === 'block-seq') {
          formatBlockSequence(val, childIndent, false, valOnNextLine, valOpaque, ctx);
        } else {
          formatFlowCollection(
            val,
            valOnNextLine ? childIndent : targetIndent,
            true,
            valOpaque,
            ctx,
          );
        }
      } else if (val.type === 'block-scalar') {
        const headerLine = ctx.hasLineProtections
          ? getOriginalLine(val.props[0] ?? val, ctx.index)
          : undefined;
        const blockOutsideRange = isBlockScalarOutsideRange(val, headerLine, ctx);
        if (!valOpaque && !isLineProtected(headerLine, ctx) && !blockOutsideRange) {
          formatCommentLinesInArray(
            val.props as CST.SourceToken[],
            childIndent,
            undefined,
            ctx,
            headerLine,
          );
          const delta = targetIndent - oldMapIndent;
          shiftBlockScalarLines(val, delta, targetIndent, false);
        } else {
          ctx.opaqueContainers.add(val.props);
          const delta = targetIndent - oldMapIndent;
          if (!blockOutsideRange && valOpaque && hasOpaqueTag(item.sep)) {
            shiftBlockScalarLines(val, delta, targetIndent, true);
          }
        }
      } else if (
        val.type === 'scalar' ||
        val.type === 'single-quoted-scalar' ||
        val.type === 'double-quoted-scalar' ||
        val.type === 'alias'
      ) {
        const valTagged = hasAnyYamlTag(item.sep) || hasAnyYamlTag(item.start);
        formatFlowScalarValue(val, true, valOpaque, targetIndent, ctx, valTagged);
      }
    }
  }

  if (!isOpaque) {
    mapNode.indent = targetIndent;
  }
}

function formatBlockSequence(
  seqNode: CST.BlockSequence,
  targetIndent: number,
  isPlaybookRootSeq: boolean,
  isFirstItemInline: boolean,
  isOpaque: boolean,
  ctx: FormatContext,
): void {
  const oldSeqIndent = seqNode.indent;

  for (let i = 0; i < seqNode.items.length; i++) {
    const seqItem = seqNode.items[i]!;

    const dashIdx = seqItem.start.findIndex((t) => t.type === 'seq-item-ind');

    if (dashIdx === -1) {
      if (isPlaybookRootSeq && i > 0) {
        ctx.playBoundaryArrays.add(seqItem.start);
      }
      // Trailing trivia-only sequence item
      if (isOpaque) {
        ctx.opaqueContainers.add(seqItem.start);
      } else {
        const fallback = getOriginalLine(seqItem.start[0] ?? seqNode, ctx.index);
        formatCommentLinesInArray(seqItem.start, targetIndent, undefined, ctx, fallback);
      }
      continue;
    }

    const dashTok = seqItem.start[dashIdx]!;
    const dashLine =
      ctx.hasNodeIgnores || ctx.hasLineProtections
        ? getOriginalLine(dashTok, ctx.index)
        : undefined;
    const nodeIgnored =
      ctx.hasNodeIgnores &&
      dashLine !== undefined &&
      ctx.suppressions.isNodeIgnoredAtLine(dashLine);
    const itemOpaque = isOpaque || nodeIgnored || hasOpaqueTag(seqItem.start);
    const seqTargetIndent =
      ctx.range !== undefined &&
      targetIndent !== oldSeqIndent &&
      containsBlockScalarOutsideRange(seqItem.value, ctx)
        ? oldSeqIndent
        : targetIndent;

    // `yaml[hyphens]` requires a single space after `-`, so nested BlockMap keys align at `seqTargetIndent + 2`.
    const nestedMapIndent = seqTargetIndent + 2;
    const nestedValueIndent = seqTargetIndent + Math.max(2, ctx.indentSize);

    let firstOnDashLine = true;

    if (isOpaque || nodeIgnored) {
      if (nodeIgnored && dashLine !== undefined) {
        const groups = splitSourceTokensIntoLines(seqItem.start, ctx.index, dashLine);
        const rebuilt: CST.SourceToken[] = [];
        for (const g of groups) {
          if (g.origLine !== undefined && g.origLine >= dashLine) {
            rebuilt.push(...g.tokens);
          } else {
            const sub = [...g.tokens];
            formatCommentLinesInArray(sub, seqTargetIndent, undefined, ctx, g.origLine);
            rebuilt.push(...sub);
          }
        }
        seqItem.start = rebuilt;
      } else {
        ctx.opaqueContainers.add(seqItem.start);
      }
      firstOnDashLine = !seqItem.start.slice(dashIdx).some((t) => t.type === 'newline');
    } else {
      let simpleDashStart = !ctx.hasLineProtections;
      if (simpleDashStart) {
        for (let k = 0; k < seqItem.start.length; k++) {
          const st = seqItem.start[k]!;
          if (st.type !== 'space' && (st.type !== 'seq-item-ind' || k !== dashIdx)) {
            simpleDashStart = false;
            break;
          }
        }
      }

      if (simpleDashStart) {
        firstOnDashLine = true;
        const dashIndentOwnedByParent = i === 0 && isFirstItemInline;
        const needIndent = !dashIndentOwnedByParent && seqTargetIndent > 0;
        const needAfterSpace = seqItem.value !== undefined;
        const targetSpace = needIndent ? getSpaces(seqTargetIndent) : undefined;
        const expectedLen = (needIndent ? 1 : 0) + 1 + (needAfterSpace ? 1 : 0);
        if (!(
          seqItem.start.length === expectedLen &&
          (!needIndent ||
            (seqItem.start[0]!.type === 'space' && seqItem.start[0]!.source === targetSpace)) &&
          seqItem.start[needIndent ? 1 : 0] === dashTok &&
          (!needAfterSpace ||
            (seqItem.start[expectedLen - 1]!.type === 'space' &&
              seqItem.start[expectedLen - 1]!.source === ' '))
        )) {
          const arr: CST.SourceToken[] = [];
          if (targetSpace !== undefined) {
            arr.push(makeSyntheticToken('space', targetSpace));
          }
          arr.push(dashTok);
          if (needAfterSpace) {
            arr.push(makeSyntheticToken('space', ' '));
          }
          seqItem.start = arr;
        }
      } else {
        // Split seqItem.start around the `-` line
        let dashLineStart = 0;
        for (let j = dashIdx - 1; j >= 0; j--) {
          if (seqItem.start[j]!.type === 'newline') {
            dashLineStart = j + 1;
            break;
          }
        }

        const beforeDashLine = seqItem.start.slice(0, dashLineStart);
        if (beforeDashLine.length > 0) {
          const beforeFallback = getOriginalLine(beforeDashLine[0]!, ctx.index);
          formatCommentLinesInArray(
            beforeDashLine,
            seqTargetIndent,
            undefined,
            ctx,
            beforeFallback,
            true,
            i === 0 && isFirstItemInline,
          );
        }

        const fromDash = seqItem.start.slice(dashIdx);
        const nlAfterDashIdx = fromDash.findIndex((t) => t.type === 'newline');
        const dashLineAfterDash =
          nlAfterDashIdx === -1 ? fromDash.slice(1) : fromDash.slice(1, nlAfterDashIdx + 1);
        const afterDashNl = nlAfterDashIdx === -1 ? [] : fromDash.slice(nlAfterDashIdx + 1);
        firstOnDashLine = nlAfterDashIdx === -1;

        const dashIndentOwnedByParent = i === 0 && isFirstItemInline && beforeDashLine.length === 0;

        let rebuiltDashLine: CST.SourceToken[];
        if (isLineProtected(dashLine, ctx)) {
          const origDashPrefix = seqItem.start.slice(dashLineStart, dashIdx);
          rebuiltDashLine = [...origDashPrefix, dashTok, ...dashLineAfterDash];
        } else {
          rebuiltDashLine = [];
          if (!dashIndentOwnedByParent && seqTargetIndent > 0) {
            rebuiltDashLine.push(makeSyntheticToken('space', getSpaces(seqTargetIndent)));
          }
          rebuiltDashLine.push(dashTok);

          const hasNlOnDash = dashLineAfterDash.some((t) => t.type === 'newline');
          const commentTok = dashLineAfterDash.find((t) => t.type === 'comment');
          const tagsAnchors = dashLineAfterDash.filter(
            (t) => t.type === 'tag' || t.type === 'anchor',
          );
          const hasSameLineValue = seqItem.value !== undefined && nlAfterDashIdx === -1;

          if (commentTok !== undefined) {
            commentTok.source = formatCommentSource(commentTok.source, ctx.commentsRequireSpace);
            rebuiltDashLine.push(
              makeSyntheticToken('space', getSpaces(Math.max(1, ctx.commentsMinSpaces))),
              commentTok,
            );
          } else if (tagsAnchors.length > 0) {
            for (const ta of tagsAnchors) {
              rebuiltDashLine.push(makeSyntheticToken('space', ' '), ta);
            }
            if (hasSameLineValue) {
              rebuiltDashLine.push(makeSyntheticToken('space', ' '));
            }
          } else if (hasSameLineValue) {
            rebuiltDashLine.push(makeSyntheticToken('space', ' '));
          }

          if (hasNlOnDash) {
            rebuiltDashLine.push(makeSyntheticToken('newline', '\n'));
          }
        }

        if (afterDashNl.length > 0) {
          const childTarget =
            seqItem.value?.type === 'block-map' ? nestedMapIndent : nestedValueIndent;
          formatCommentLinesInArray(
            afterDashNl,
            childTarget,
            seqItem.value !== undefined ? childTarget : undefined,
            ctx,
            dashLine !== undefined ? dashLine + 1 : undefined,
          );
        }

        seqItem.start = [...beforeDashLine, ...rebuiltDashLine, ...afterDashNl];
      }
    }

    if (isPlaybookRootSeq && i > 0) {
      ctx.playBoundaryArrays.add(seqItem.start);
    }

    if (seqItem.value !== undefined) {
      const val = seqItem.value;
      if (val.type === 'block-map') {
        formatBlockMap(val, nestedMapIndent, true, itemOpaque, ctx);
      } else if (val.type === 'block-seq') {
        formatBlockSequence(val, nestedValueIndent, false, !firstOnDashLine, itemOpaque, ctx);
      } else if (val.type === 'flow-collection') {
        formatFlowCollection(val, nestedValueIndent, true, itemOpaque, ctx);
      } else if (val.type === 'block-scalar') {
        const headerLine = getOriginalLine(val.props[0] ?? val, ctx.index);
        const blockOutsideRange = isBlockScalarOutsideRange(val, headerLine, ctx);
        if (!itemOpaque && !isLineProtected(headerLine, ctx) && !blockOutsideRange) {
          formatCommentLinesInArray(
            val.props as CST.SourceToken[],
            nestedValueIndent,
            undefined,
            ctx,
            headerLine,
          );
          const delta = seqTargetIndent - oldSeqIndent;
          shiftBlockScalarLines(val, delta, seqTargetIndent, false);
        } else {
          ctx.opaqueContainers.add(val.props);
          if (!blockOutsideRange && itemOpaque && hasOpaqueTag(seqItem.start)) {
            shiftBlockScalarLines(val, seqTargetIndent - oldSeqIndent, seqTargetIndent, true);
          }
        }
      } else if (
        val.type === 'scalar' ||
        val.type === 'single-quoted-scalar' ||
        val.type === 'double-quoted-scalar' ||
        val.type === 'alias'
      ) {
        formatFlowScalarValue(
          val,
          true,
          itemOpaque,
          nestedValueIndent,
          ctx,
          hasAnyYamlTag(seqItem.start),
        );
      }
    }
  }

  if (!isOpaque) {
    seqNode.indent = targetIndent;
  }
}

function finalizeBlankLinesLfsAndEof(tokens: CST.Token[], ctx: FormatContext): number {
  let commentCount = 0;
  let lastLeafToken: CST.Token | undefined;
  let lastValueFlowScalar: CST.FlowScalar | undefined;
  let lastNonTriviaArr: CST.SourceToken[] | undefined;
  const trailingTriviaArrs: CST.SourceToken[][] = [];

  const getTrailingArray = (tok: CST.Token | null | undefined): CST.SourceToken[] | undefined => {
    if (tok === null || tok === undefined || ctx.opaqueContainers.has(tok)) {
      return undefined;
    }
    if (
      tok.type === 'scalar' ||
      tok.type === 'single-quoted-scalar' ||
      tok.type === 'double-quoted-scalar' ||
      tok.type === 'alias'
    ) {
      return tok.end && !ctx.opaqueContainers.has(tok.end) ? tok.end : undefined;
    }
    if (tok.type === 'flow-collection') {
      return !ctx.opaqueContainers.has(tok.end) ? tok.end : undefined;
    }
    if (tok.type === 'block-map' || tok.type === 'block-seq') {
      const last = tok.items[tok.items.length - 1];
      if (!last) return undefined;
      if ('sep' in last && last.sep !== undefined) {
        return last.value !== undefined
          ? getTrailingArray(last.value)
          : !ctx.opaqueContainers.has(last.sep)
            ? last.sep
            : undefined;
      }
      if (last.value !== undefined) {
        return getTrailingArray(last.value);
      }
      return !ctx.opaqueContainers.has(last.start) ? last.start : undefined;
    }
    return undefined;
  };

  const hoistFromTo = (
    prevArr: CST.SourceToken[] | undefined,
    nextStart: CST.SourceToken[],
  ): void => {
    if (
      prevArr === undefined ||
      prevArr.length < 2 ||
      ctx.opaqueContainers.has(prevArr) ||
      ctx.opaqueContainers.has(nextStart)
    ) {
      return;
    }
    let runStart = prevArr.length;
    while (runStart > 0) {
      const t = prevArr[runStart - 1]!;
      if (t.type !== 'newline' && t.type !== 'space') {
        break;
      }
      if (ctx.hasLineProtections && isLineProtected(getOriginalLine(t, ctx.index), ctx)) {
        return;
      }
      runStart -= 1;
    }
    const firstNl = prevArr.findIndex((t, idx) => idx >= runStart && t.type === 'newline');
    if (firstNl !== -1 && firstNl + 1 < prevArr.length) {
      const moved = prevArr.splice(firstNl + 1);
      nextStart.unshift(...moved);
    }
  };

  const processArr = (arr: CST.SourceToken[], isItemStart = false, isTriviaOnly = false): void => {
    let hasNonSpaceOrNewline = false;
    let needsRewrite = false;
    let maxNlRun = 0;
    let curNlRun = 0;

    for (let i = 0; i < arr.length; i++) {
      const t = arr[i]!;
      if (t.type === 'comment') {
        commentCount += 1;
        hasNonSpaceOrNewline = true;
        curNlRun = 0;
      } else if (t.type === 'newline') {
        if (t.source !== '\n') {
          needsRewrite = true;
        }
        curNlRun += 1;
        if (curNlRun > maxNlRun) {
          maxNlRun = curNlRun;
        }
      } else if (t.type !== 'space') {
        hasNonSpaceOrNewline = true;
        curNlRun = 0;
      }
    }

    if (!isTriviaOnly || hasNonSpaceOrNewline) {
      lastNonTriviaArr = arr;
      trailingTriviaArrs.length = 0;
    } else {
      trailingTriviaArrs.push(arr);
    }

    if (arr.length === 0 || ctx.opaqueContainers.has(arr)) {
      return;
    }

    if (
      !needsRewrite &&
      (maxNlRun === 0 || (maxNlRun === 1 && (!isItemStart || ctx.emptyLinesMax >= 1)))
    ) {
      return;
    }

    const isPlayBoundary = ctx.playBoundaryArrays.has(arr);
    const out: CST.SourceToken[] = [];
    let consecutiveNewlines = 0;
    let seenNonBlankInArray = false;

    for (let i = 0; i < arr.length; i++) {
      const tok = arr[i]!;

      if (tok.type === 'newline') {
        if (ctx.hasLineProtections && isLineProtected(getOriginalLine(tok, ctx.index), ctx)) {
          out.push(tok);
          consecutiveNewlines = 0;
          continue;
        }
        tok.source = '\n';
        consecutiveNewlines += 1;

        const isLeadingItemGap = isItemStart && !seenNonBlankInArray;
        if (isLeadingItemGap) {
          if (isPlayBoundary && ctx.emptyLinesMax === 1) {
            if (consecutiveNewlines <= 1) {
              out.push(tok);
            } else if (consecutiveNewlines === 2) {
              let extraNls = 0;
              for (let k = i + 1; k < arr.length; k++) {
                const ahead = arr[k]!;
                if (ahead.type === 'space') continue;
                if (ahead.type === 'newline') {
                  extraNls += 1;
                } else {
                  break;
                }
              }
              if (extraNls === 0) {
                out.push(tok);
              }
            }
          } else if (consecutiveNewlines <= ctx.emptyLinesMax) {
            out.push(tok);
          }
        } else if (consecutiveNewlines <= ctx.emptyLinesMax + 1) {
          out.push(tok);
        }
      } else if (tok.type === 'space') {
        out.push(tok);
      } else {
        seenNonBlankInArray = true;
        consecutiveNewlines = 0;
        out.push(tok);
      }
    }

    arr.splice(0, arr.length, ...out);
  };

  const visit = (tok: CST.Token | null | undefined, isValuePos: boolean): void => {
    if (tok === null || tok === undefined) {
      return;
    }
    switch (tok.type) {
      case 'document':
        processArr(tok.start);
        visit(tok.value, true);
        if (tok.end) {
          lastValueFlowScalar = undefined;
          processArr(tok.end, true, true);
        }
        break;
      case 'doc-end':
        lastLeafToken = tok;
        lastValueFlowScalar = undefined;
        if (tok.end) {
          processArr(tok.end);
        }
        break;
      case 'scalar':
      case 'single-quoted-scalar':
      case 'double-quoted-scalar':
      case 'alias':
        lastLeafToken = tok;
        lastValueFlowScalar = isValuePos ? tok : undefined;
        if (tok.end) {
          processArr(tok.end);
        }
        break;
      case 'block-scalar': {
        lastLeafToken = tok;
        lastValueFlowScalar = undefined;
        if (!ctx.opaqueContainers.has(tok) && tok.source.includes('\r')) {
          const headerLine = ctx.hasLineProtections
            ? getOriginalLine(tok.props[0] ?? tok, ctx.index)
            : undefined;
          if (!isLineProtected(headerLine, ctx)) {
            tok.source = tok.source.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
          }
        }
        processArr(tok.props as CST.SourceToken[]);
        break;
      }
      case 'block-map': {
        for (let i = 0; i < tok.items.length - 1; i++) {
          const cur = tok.items[i]!;
          const next = tok.items[i + 1]!;
          const prevArr =
            'sep' in cur && cur.sep !== undefined
              ? cur.value !== undefined
                ? getTrailingArray(cur.value)
                : cur.sep
              : cur.start;
          hoistFromTo(prevArr, next.start);
        }
        for (const item of tok.items) {
          const isTriviaOnly =
            !('sep' in item && item.sep !== undefined) && item.value === undefined;
          processArr(item.start, true, isTriviaOnly);
          if ('key' in item && item.key !== null && item.key !== undefined) {
            visit(item.key, false);
          }
          if ('sep' in item && item.sep !== undefined) {
            lastValueFlowScalar = undefined;
            processArr(item.sep);
          }
          if (item.value !== undefined) {
            visit(item.value, true);
          }
        }
        break;
      }
      case 'block-seq': {
        for (let i = 0; i < tok.items.length - 1; i++) {
          const cur = tok.items[i]!;
          const next = tok.items[i + 1]!;
          const prevArr = cur.value !== undefined ? getTrailingArray(cur.value) : cur.start;
          hoistFromTo(prevArr, next.start);
        }
        for (const item of tok.items) {
          const isTriviaOnly =
            item.value === undefined && !item.start.some((t) => t.type === 'seq-item-ind');
          processArr(item.start, true, isTriviaOnly);
          if (item.value !== undefined) {
            visit(item.value, true);
          }
        }
        break;
      }
      case 'flow-collection':
        for (const item of tok.items) {
          processArr(item.start);
          if (item.key !== null && item.key !== undefined) {
            visit(item.key, false);
          }
          if (item.sep !== undefined) {
            lastValueFlowScalar = undefined;
            processArr(item.sep);
          }
          if (item.value !== undefined) {
            visit(item.value, true);
          }
        }
        lastLeafToken = tok;
        lastValueFlowScalar = undefined;
        processArr(tok.end);
        break;
      default:
        lastLeafToken = tok;
        lastValueFlowScalar = undefined;
        break;
    }
  };

  for (const tok of tokens) {
    if (tok.type === 'document') {
      visit(tok, true);
    } else if (tok.type === 'doc-end') {
      visit(tok, false);
    } else {
      if (tok.type === 'comment') {
        commentCount += 1;
      }
      lastLeafToken = tok;
      lastValueFlowScalar = undefined;
    }
  }

  // Collapse trailing blank lines & spaces at EOF and ensure a single `\n` at EOF
  const eofOrigLine =
    ctx.hasLineProtections && ctx.index.textLength > 0
      ? ctx.index.positionAt(Math.max(0, ctx.index.textLength - 1)).line
      : undefined;
  if (!isLineProtected(eofOrigLine, ctx)) {
    while (tokens.length > 0) {
      const tail = tokens[tokens.length - 1]!;
      if (tail.type === 'space' || tail.type === 'newline') {
        if (ctx.hasLineProtections && isLineProtected(getOriginalLine(tail, ctx.index), ctx)) {
          break;
        }
        tokens.pop();
      } else {
        break;
      }
    }

    const lastStreamTok = tokens[tokens.length - 1];
    if (lastStreamTok?.type === 'document') {
      if (
        lastStreamTok.end &&
        lastStreamTok.end.length > 0 &&
        !ctx.opaqueContainers.has(lastStreamTok.end)
      ) {
        while (lastStreamTok.end.length > 0) {
          const tail = lastStreamTok.end[lastStreamTok.end.length - 1]!;
          if (tail.type === 'space' || tail.type === 'newline') {
            lastStreamTok.end.pop();
          } else {
            break;
          }
        }
        if (lastStreamTok.end.length === 0) {
          delete lastStreamTok.end;
        } else {
          lastStreamTok.end.push(makeSyntheticToken('newline', '\n'));
          return commentCount;
        }
      }

      if (lastLeafToken?.type === 'block-scalar') {
        if (!ctx.opaqueContainers.has(lastLeafToken)) {
          if (lastLeafToken.source.length > 0) {
            if (!lastLeafToken.source.endsWith('\n')) {
              lastLeafToken.source += '\n';
            }
          } else if (!lastLeafToken.props.some((p) => p.type === 'newline')) {
            lastLeafToken.props.push(makeSyntheticToken('newline', '\n'));
          }
        }
        return commentCount;
      }

      if (lastValueFlowScalar !== undefined) {
        if (ctx.opaqueContainers.has(lastValueFlowScalar)) {
          return commentCount;
        }
        if (lastValueFlowScalar.end === undefined) {
          lastValueFlowScalar.end = [makeSyntheticToken('newline', '\n')];
          return commentCount;
        }
        if (!ctx.opaqueContainers.has(lastValueFlowScalar.end)) {
          while (lastValueFlowScalar.end.length > 0) {
            const t = lastValueFlowScalar.end[lastValueFlowScalar.end.length - 1]!;
            if (t.type === 'space' || t.type === 'newline') {
              lastValueFlowScalar.end.pop();
            } else {
              break;
            }
          }
          lastValueFlowScalar.end.push(makeSyntheticToken('newline', '\n'));
          return commentCount;
        }
        return commentCount;
      }

      // Trim trailing blank items / trailing blank newlines at the end of the document
      for (let i = trailingTriviaArrs.length - 1; i >= 0; i--) {
        const triviaArr = trailingTriviaArrs[i]!;
        if (ctx.opaqueContainers.has(triviaArr)) {
          return commentCount;
        }
        triviaArr.length = 0;
      }
      if (lastNonTriviaArr !== undefined && !ctx.opaqueContainers.has(lastNonTriviaArr)) {
        while (lastNonTriviaArr.length > 0) {
          const t = lastNonTriviaArr[lastNonTriviaArr.length - 1]!;
          if (t.type === 'space' || t.type === 'newline') {
            lastNonTriviaArr.pop();
          } else {
            break;
          }
        }
        lastNonTriviaArr.push(makeSyntheticToken('newline', '\n'));
        return commentCount;
      }
    }

    const finalText = tokens.map((t) => CST.stringify(t)).join('');
    if (!finalText.endsWith('\n')) {
      tokens.push(makeSyntheticToken('newline', '\n'));
    }
  }

  return commentCount;
}

function formatStreamLevel(
  tokens: CST.Token[],
  effectiveKind: AnsibleDocumentKind,
  ctx: FormatContext,
): void {
  const isPlaybookDoc = effectiveKind === 'playbook';
  let seenFirstDoc = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;

    if (tok.type === 'comment') {
      const line = ctx.hasLineProtections ? getOriginalLine(tok, ctx.index) : undefined;
      if (!isLineProtected(line, ctx)) {
        tok.source = formatCommentSource(tok.source, ctx.commentsRequireSpace);
      }
      continue;
    }

    if (tok.type === 'newline') {
      if (tok.source !== '\n') {
        const line = ctx.hasLineProtections ? getOriginalLine(tok, ctx.index) : undefined;
        if (!isLineProtected(line, ctx)) {
          tok.source = '\n';
        }
      }
      continue;
    }

    if (tok.type === 'doc-end') {
      const line = ctx.hasLineProtections ? getOriginalLine(tok, ctx.index) : undefined;
      if (!isLineProtected(line, ctx) && tok.end !== undefined) {
        formatScalarEndArray(tok.end, 0, ctx, line);
      }
      continue;
    }

    if (tok.type === 'document') {
      const rootOpaque = hasOpaqueTag(tok.start);
      if (tok.start.length > 0) {
        const startFallback = ctx.hasLineProtections
          ? getOriginalLine(tok.start[0] ?? tok, ctx.index)
          : undefined;
        formatCommentLinesInArray(
          tok.start,
          0,
          tok.value !== undefined ? 0 : undefined,
          ctx,
          startFallback,
        );
      }

      if (tok.value !== undefined) {
        const rootStartLine = ctx.hasNodeIgnores
          ? getTokenStartLine(tok.value, ctx.index)
          : undefined;
        const rootIgnored =
          ctx.hasNodeIgnores &&
          rootStartLine !== undefined &&
          ctx.suppressions.isNodeIgnoredAtLine(rootStartLine);
        const valOpaque = rootOpaque || rootIgnored;

        if (tok.value.type === 'block-seq') {
          formatBlockSequence(tok.value, 0, !seenFirstDoc && isPlaybookDoc, false, valOpaque, ctx);
        } else if (tok.value.type === 'block-map') {
          formatBlockMap(tok.value, 0, false, valOpaque, ctx);
        } else if (tok.value.type === 'flow-collection') {
          formatFlowCollection(tok.value, 0, true, valOpaque, ctx);
        } else if (
          tok.value.type === 'scalar' ||
          tok.value.type === 'single-quoted-scalar' ||
          tok.value.type === 'double-quoted-scalar' ||
          tok.value.type === 'alias'
        ) {
          formatFlowScalarValue(tok.value, true, valOpaque, 0, ctx, hasAnyYamlTag(tok.start));
        } else if (tok.value.type === 'block-scalar') {
          ctx.opaqueContainers.add(tok.value.props);
        }
      }

      if (tok.end !== undefined) {
        const endFallback = ctx.hasLineProtections
          ? getOriginalLine(tok.end[0] ?? tok, ctx.index)
          : undefined;
        formatCommentLinesInArray(tok.end, 0, undefined, ctx, endFallback);
      }
      seenFirstDoc = true;
    }
  }
}

function doesEditIntersectLineRange(
  editStartLine: number,
  editEndLine: number,
  range: SourceRange,
): boolean {
  return !(editEndLine < range.start.line || editStartLine > range.end.line);
}

function getEditAffectedLines(edit: { readonly range: SourceRange }): {
  readonly startLine: number;
  readonly endLine: number;
} {
  const startLine = edit.range.start.line;
  let endLine = edit.range.end.line;
  if (
    edit.range.end.offset > edit.range.start.offset &&
    edit.range.end.column === 0 &&
    endLine > startLine
  ) {
    endLine -= 1;
  }
  return { startLine, endLine };
}

/**
 * Formats an Ansible YAML document directly on its `yaml@2.9.1` CST token stream, returning
 * minimal line-diff edits and preserving comments, `!vault`/`!unsafe` tags, block scalars,
 * and suppression directives (`# fmt: off/on/skip`, `# prettier-ignore`, `# noqa`).
 *
 * Non-Ansible YAML files (Kubernetes, Docker Compose, GitHub Actions, etc.), Jinja templates,
 * excluded paths, empty documents, and files with YAML/unquoted-Jinja syntax errors are safely
 * skipped with zero edits (`changed: false`).
 *
 * @param uri Document URI or filesystem path.
 * @param text Full document source text.
 * @param options Optional formatting configuration and `.ansible-lint` / `.yamllint` overrides.
 * @returns Formatted text, minimal `TextEditSpec[]`, `changed` flag, and optional `skippedReason`.
 */
export function formatAnsibleDocument(
  uri: string,
  text: string,
  options?: FormatterOptions,
): FormatDocumentResult {
  const effective = resolveFormatterOptions(options?.projectConfig, options);

  if (effective.enabled === false) {
    return skippedResult(text, 'disabled');
  }
  if (text.trim().length === 0) {
    return skippedResult(text, 'empty');
  }
  if (uri.toLowerCase().endsWith('.j2') || effective.forcedKind === 'template') {
    return skippedResult(text, 'template');
  }
  if (
    effective.projectConfig !== undefined &&
    isPathExcludedByConfig(uri, effective.projectConfig)
  ) {
    return skippedResult(text, 'excluded');
  }

  const hasExplicitAnsibleKind =
    effective.forcedKind !== undefined && effective.forcedKind !== 'unknown';

  const heuristic = hasExplicitAnsibleKind
    ? { isAnsible: true, kind: effective.forcedKind!, reason: 'forced' }
    : detectAnsibleDocument(uri, text, effective.hasWorkspaceAnsibleCfg ?? false);

  if (!heuristic.isAnsible) {
    return skippedResult(text, 'non-ansible');
  }

  if (effective.range !== undefined && effective.range.end.line < effective.range.start.line) {
    return { formattedText: text, edits: [], changed: false };
  }

  let cstTokens: CST.Token[];
  let offsetIndex: OffsetIndex;

  try {
    const bundle = takeYamlCstForFormatting(text);
    if (bundle.hasDocErrors || bundle.streamErrors.length > 0) {
      return skippedResult(text, 'syntax-error');
    }
    cstTokens = bundle.cstTokens;
    offsetIndex = bundle.offsetIndex;
  } catch (err) {
    void err;
    return skippedResult(text, 'syntax-error');
  }

  const inspection = inspectCstSyntaxAndComments(cstTokens, offsetIndex);
  if (inspection.hasError) {
    return skippedResult(text, 'syntax-error');
  }

  const effectiveKind = inferKindFromCst(cstTokens, heuristic.kind);
  const {
    spans: commentSpans,
    hasFmtOrIgnore,
    hasNoqa,
    totalComments: initialCommentCount,
  } = inspection;
  const suppressions = scanFormattingSuppressions(text, commentSpans);
  const hasLineProtections = hasFmtOrIgnore || effective.range !== undefined;

  const ctx: FormatContext = {
    index: offsetIndex,
    effective,
    suppressions,
    range: effective.range,
    indentSize: effective.indentSize ?? 2,
    indentSequences: effective.indentSequences ?? true,
    emptyLinesMax: effective.emptyLinesMax ?? 1,
    commentsRequireSpace: effective.commentsRequireSpace ?? true,
    commentsMinSpaces: effective.commentsMinSpacesFromContent ?? 1,
    bracesSpacesInside: effective.bracesSpacesInside ?? 1,
    bracketsSpacesInside: effective.bracketsSpacesInside ?? 0,
    hasLineProtections,
    hasNodeIgnores: hasFmtOrIgnore,
    hasNoqa,
    truthyAllowedSet: new Set(effective.truthyAllowedValues ?? ['true', 'false']),
    opaqueContainers: new Set<object>(),
    playBoundaryArrays: new Set<CST.SourceToken[]>(),
  };

  normalizeBlockItemBoundaries(cstTokens);

  if (effective.keyOrder !== false) {
    reorderAnsibleBlockMapItems(cstTokens, {
      documentKind: effectiveKind,
      ...(effective.range !== undefined ? { range: effective.range } : {}),
      suppressions,
      offsetIndex,
      skipBoundaryNormalization: true,
      hasSuppressions: hasFmtOrIgnore || hasNoqa,
    });
  }

  ensureDocumentStartMarker(cstTokens, ctx);
  formatStreamLevel(cstTokens, effectiveKind, ctx);
  const finalCommentCount = finalizeBlankLinesLfsAndEof(cstTokens, ctx);

  // Safety invariant: never drop or duplicate any YAML comment in CST
  if (finalCommentCount !== initialCommentCount) {
    return { formattedText: text, edits: [], changed: false };
  }

  const formattedText = cstTokens.map((tok) => CST.stringify(tok)).join('');
  const edits = computeMinimalTextEdits(text, formattedText);
  return {
    formattedText,
    edits,
    changed: edits.length > 0,
  };
}

/**
 * Formats only the lines intersecting `range` inside an Ansible YAML document.
 *
 * Delegates to {@link formatAnsibleDocument} with `{ ...options, range }` (ensuring partial-task
 * selections never reorder keys outside `range`) and filters resulting minimal edits strictly
 * to lines intersecting `[range.start.line, range.end.line]`.
 *
 * @param uri Document URI or filesystem path.
 * @param text Full document source text.
 * @param range 0-indexed `SourceRange` constraining formatting edits.
 * @param options Optional formatting configuration.
 * @returns Filtered formatting result restricted to `range`.
 */
export function formatAnsibleRange(
  uri: string,
  text: string,
  range: SourceRange,
  options?: FormatterOptions,
): FormatDocumentResult {
  const result = formatAnsibleDocument(uri, text, { ...options, range });
  if (result.skippedReason !== undefined || result.edits.length === 0) {
    return result;
  }

  const filteredEdits = result.edits.filter((edit) => {
    const { startLine, endLine } = getEditAffectedLines(edit);
    return doesEditIntersectLineRange(startLine, endLine, range);
  });

  if (filteredEdits.length === result.edits.length) {
    return result;
  }

  const formattedText = applyTextEdits(text, filteredEdits);
  return {
    formattedText,
    edits: filteredEdits,
    changed: filteredEdits.length > 0,
  };
}
