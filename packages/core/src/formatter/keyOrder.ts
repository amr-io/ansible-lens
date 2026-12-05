import { CST } from 'yaml';
import type { AnsibleDocumentKind, SourceRange } from '../contracts/types.js';
import { isOpaqueAnsibleTag } from '../parser/customTags.js';
import { OffsetIndex } from '../parser/sourceMap.js';
import { scanFormattingSuppressions, type FormattingSuppressionInfo } from './suppression.js';

type BlockMapItem = CST.BlockMap['items'][number];
type BlockMapKeyedItem = Extract<BlockMapItem, { sep: CST.SourceToken[] }>;
type BlockSeqItem = CST.BlockSequence['items'][number];

/** Options controlling canonical Ansible key ordering over CST tokens. */
export interface KeyOrderOptions {
  /** Classified document kind (`playbook`, `tasks`, `handlers`, etc.). */
  readonly documentKind?: AnsibleDocumentKind;
  /** Optional range constraint; maps extending outside `[start.line, end.line]` are not reordered. */
  readonly range?: SourceRange;
  /** Precomputed formatting/noqa suppression lookup (computed automatically when omitted). */
  readonly suppressions?: FormattingSuppressionInfo;
  /** Precomputed offset index for `tokens` (computed automatically when omitted). */
  readonly offsetIndex?: OffsetIndex;
  /** Skip redundant boundary normalization when the caller already normalized CST item boundaries. */
  readonly skipBoundaryNormalization?: boolean;
  /** Optional precomputed flag indicating whether any `# fmt`, ignore, or `# noqa` comment exists. */
  readonly hasSuppressions?: boolean;
}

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

const PLAY_TASK_LIST_KEYS = new Set(['pre_tasks', 'tasks', 'post_tasks', 'handlers']);
const BLOCK_TASK_LIST_KEYS = new Set(['block', 'rescue', 'always']);

const SPACE_CACHE: readonly string[] = Array.from({ length: 33 }, (_, i) => ' '.repeat(i));

function getSpaces(count: number): string {
  if (count <= 0) {
    return '';
  }
  return count < SPACE_CACHE.length ? SPACE_CACHE[count]! : ' '.repeat(count);
}

function makeSyntheticSourceToken(
  type: CST.SourceToken['type'],
  source: string,
  indent = 0,
): CST.SourceToken {
  return { type, offset: -1, indent, source };
}

function isKeyedBlockMapItem(item: BlockMapItem): item is BlockMapKeyedItem {
  return 'sep' in item && item.sep !== undefined;
}

function hasOpaqueTagToken(tokens: readonly CST.SourceToken[] | undefined): boolean {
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

function getKeyName(keyToken: CST.Token | null | undefined): string | undefined {
  if (keyToken === null || keyToken === undefined) {
    return undefined;
  }
  if (
    keyToken.type === 'scalar' &&
    !keyToken.source.includes('\n') &&
    !keyToken.source.includes('\r')
  ) {
    return keyToken.source;
  }
  if (
    keyToken.type === 'scalar' ||
    keyToken.type === 'single-quoted-scalar' ||
    keyToken.type === 'double-quoted-scalar'
  ) {
    const resolved = CST.resolveAsScalar(keyToken);
    return resolved?.value;
  }
  return undefined;
}

function getAnsibleKeyRank(keyName: string | undefined): number {
  if (keyName === 'name') {
    return 0;
  }
  if (keyName === 'block') {
    return 2;
  }
  if (keyName === 'rescue') {
    return 3;
  }
  if (keyName === 'always') {
    return 4;
  }
  return 1;
}

function isPlayBlockMap(mapNode: CST.BlockMap): boolean {
  for (const item of mapNode.items) {
    if (!isKeyedBlockMapItem(item)) {
      continue;
    }
    const keyName = getKeyName(item.key);
    if (keyName !== undefined && PLAY_DISCRIMINATOR_KEYS.has(keyName)) {
      return true;
    }
  }
  return false;
}

function isBlockTaskMap(mapNode: CST.BlockMap): boolean {
  for (const item of mapNode.items) {
    if (!isKeyedBlockMapItem(item)) {
      continue;
    }
    if (getKeyName(item.key) === 'block') {
      return true;
    }
  }
  return false;
}

function collectCommentsFromCst(
  tokens: readonly CST.Token[],
  index: OffsetIndex,
): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  const visitSourceTokens = (arr: readonly CST.Token[] | undefined): void => {
    if (arr === undefined) {
      return;
    }
    for (const tok of arr) {
      if (tok.type === 'comment' && tok.offset >= 0) {
        out.push({ line: index.positionAt(tok.offset).line, text: tok.source });
      }
    }
  };

  const visitToken = (tok: CST.Token | null | undefined): void => {
    if (tok === null || tok === undefined) {
      return;
    }
    switch (tok.type) {
      case 'comment':
        if (tok.offset >= 0) {
          out.push({ line: index.positionAt(tok.offset).line, text: tok.source });
        }
        break;
      case 'document':
        visitSourceTokens(tok.start);
        visitToken(tok.value);
        visitSourceTokens(tok.end);
        break;
      case 'doc-end':
        visitSourceTokens(tok.end);
        break;
      case 'scalar':
      case 'single-quoted-scalar':
      case 'double-quoted-scalar':
      case 'alias':
        visitSourceTokens(tok.end);
        break;
      case 'block-scalar':
        visitSourceTokens(tok.props);
        break;
      case 'block-map':
      case 'block-seq':
        for (const item of tok.items) {
          visitSourceTokens(item.start);
          if ('key' in item) {
            visitToken(item.key);
          }
          if ('sep' in item) {
            visitSourceTokens(item.sep);
          }
          visitToken(item.value);
        }
        break;
      case 'flow-collection':
        for (const item of tok.items) {
          visitSourceTokens(item.start);
          visitToken(item.key);
          visitSourceTokens(item.sep);
          visitToken(item.value);
        }
        visitSourceTokens(tok.end);
        break;
      default:
        break;
    }
  };

  for (const tok of tokens) {
    visitToken(tok);
  }
  return out;
}

function getBlockScalarLastContentLine(scalar: CST.BlockScalar, index: OffsetIndex): number {
  const trimmed = scalar.source.trimEnd();
  if (trimmed.length > 0 && scalar.offset >= 0) {
    // BlockScalar.offset points at the header props; content follows props
    let lastOffset = scalar.offset;
    for (const p of scalar.props) {
      if (p.offset >= 0 && 'source' in p) {
        lastOffset = Math.max(lastOffset, p.offset + p.source.length);
      }
    }
    const endOffset = lastOffset + trimmed.length - 1;
    return index.positionAt(endOffset).line;
  }
  const firstProp = scalar.props[0];
  if (firstProp && firstProp.offset >= 0) {
    return index.positionAt(firstProp.offset).line;
  }
  return scalar.offset >= 0 ? index.positionAt(scalar.offset).line : 0;
}

function getTokenContentBounds(
  tok: CST.Token | null | undefined,
  index: OffsetIndex,
  minMax: { minLine: number; maxLine: number },
): void {
  if (tok === null || tok === undefined) {
    return;
  }
  const recordLine = (line: number): void => {
    if (line < minMax.minLine) {
      minMax.minLine = line;
    }
    if (line > minMax.maxLine) {
      minMax.maxLine = line;
    }
  };

  switch (tok.type) {
    case 'scalar':
    case 'single-quoted-scalar':
    case 'double-quoted-scalar':
    case 'alias': {
      if (tok.offset >= 0) {
        recordLine(index.positionAt(tok.offset).line);
        const endOff = Math.max(tok.offset, tok.offset + tok.source.length - 1);
        recordLine(index.positionAt(endOff).line);
      }
      if (tok.end) {
        for (const endTok of tok.end) {
          if (endTok.type === 'comment' && endTok.offset >= 0) {
            recordLine(index.positionAt(endTok.offset).line);
          }
        }
      }
      break;
    }
    case 'block-scalar': {
      const firstProp = tok.props[0];
      if (firstProp && firstProp.offset >= 0) {
        recordLine(index.positionAt(firstProp.offset).line);
      }
      recordLine(getBlockScalarLastContentLine(tok, index));
      break;
    }
    case 'block-map':
    case 'block-seq': {
      for (const item of tok.items) {
        for (const st of item.start) {
          if (st.type !== 'space' && st.type !== 'newline' && st.offset >= 0) {
            recordLine(index.positionAt(st.offset).line);
          }
        }
        if ('key' in item) {
          getTokenContentBounds(item.key, index, minMax);
        }
        if ('sep' in item && item.sep !== undefined) {
          for (const st of item.sep) {
            if (st.type !== 'space' && st.type !== 'newline' && st.offset >= 0) {
              recordLine(index.positionAt(st.offset).line);
            }
          }
        }
        getTokenContentBounds(item.value, index, minMax);
      }
      break;
    }
    case 'flow-collection': {
      if (tok.start.offset >= 0) {
        recordLine(index.positionAt(tok.start.offset).line);
      }
      for (const item of tok.items) {
        getTokenContentBounds(item.key, index, minMax);
        getTokenContentBounds(item.value, index, minMax);
      }
      for (const endTok of tok.end) {
        if (endTok.type !== 'space' && endTok.type !== 'newline' && endTok.offset >= 0) {
          recordLine(index.positionAt(endTok.offset).line);
        }
      }
      break;
    }
    default:
      if ('offset' in tok && tok.offset >= 0 && tok.type !== 'space' && tok.type !== 'newline') {
        recordLine(index.positionAt(tok.offset).line);
      }
      break;
  }
}

function getBlockMapLineRange(
  mapNode: CST.BlockMap,
  seqItem: BlockSeqItem | undefined,
  index: OffsetIndex,
): { startLine: number; endLine: number } {
  const minMax = { minLine: Number.POSITIVE_INFINITY, maxLine: -1 };

  if (seqItem !== undefined) {
    const dashTok = seqItem.start.find((t) => t.type === 'seq-item-ind');
    if (dashTok && dashTok.offset >= 0) {
      const dashLine = index.positionAt(dashTok.offset).line;
      minMax.minLine = dashLine;
      minMax.maxLine = dashLine;
    }
  }

  for (const item of mapNode.items) {
    if (!isKeyedBlockMapItem(item)) {
      continue;
    }
    for (const st of item.start) {
      if (st.type !== 'space' && st.type !== 'newline' && st.type !== 'comment' && st.offset >= 0) {
        const l = index.positionAt(st.offset).line;
        if (l < minMax.minLine) minMax.minLine = l;
        if (l > minMax.maxLine) minMax.maxLine = l;
      }
    }
    getTokenContentBounds(item.key, index, minMax);
    for (const st of item.sep) {
      if (st.type !== 'space' && st.type !== 'newline' && st.offset >= 0) {
        const l = index.positionAt(st.offset).line;
        if (l < minMax.minLine) minMax.minLine = l;
        if (l > minMax.maxLine) minMax.maxLine = l;
      }
    }
    getTokenContentBounds(item.value, index, minMax);
  }

  if (minMax.minLine === Number.POSITIVE_INFINITY) {
    const fallback = mapNode.offset >= 0 ? index.positionAt(mapNode.offset).line : 0;
    return { startLine: fallback, endLine: fallback };
  }
  return { startLine: minMax.minLine, endLine: minMax.maxLine };
}

function getKeyTokenLine(item: BlockMapKeyedItem, index: OffsetIndex): number | undefined {
  if (item.key !== null && item.key !== undefined && 'offset' in item.key && item.key.offset >= 0) {
    return index.positionAt(item.key.offset).line;
  }
  for (const st of item.sep) {
    if (st.type === 'map-value-ind' && st.offset >= 0) {
      return index.positionAt(st.offset).line;
    }
  }
  return undefined;
}

function isMapReorderingSuppressed(
  mapNode: CST.BlockMap,
  seqItem: BlockSeqItem | undefined,
  isPlay: boolean,
  startLine: number,
  endLine: number,
  suppressions: FormattingSuppressionInfo,
  index: OffsetIndex,
): boolean {
  if (seqItem !== undefined && hasOpaqueTagToken(seqItem.start)) {
    return true;
  }

  for (let line = startLine; line <= endLine; line++) {
    if (suppressions.isLineFmtSuppressed(line)) {
      return true;
    }
  }

  if (suppressions.isNodeIgnoredAtLine(startLine)) {
    return true;
  }

  const ruleId = isPlay ? 'key-order[play]' : 'key-order[task]';
  if (suppressions.isRuleNoqaSuppressed(startLine, ruleId)) {
    return true;
  }

  for (const item of mapNode.items) {
    if (!isKeyedBlockMapItem(item)) {
      continue;
    }
    const keyLine = getKeyTokenLine(item, index);
    if (keyLine !== undefined) {
      if (suppressions.isNodeIgnoredAtLine(keyLine) || suppressions.isLineFmtSuppressed(keyLine)) {
        return true;
      }
      if (suppressions.isRuleNoqaSuppressed(keyLine, ruleId)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Finds the trailing token array of a CST token (the last container holding trailing spaces/newlines),
 * returning `undefined` for `BlockScalar` since its trailing newline lives inside `.source`.
 */
function getMutableTrailingArray(
  tok: CST.Token | null | undefined,
  createIfMissing = true,
): CST.SourceToken[] | undefined {
  if (tok === null || tok === undefined) {
    return undefined;
  }
  switch (tok.type) {
    case 'scalar':
    case 'single-quoted-scalar':
    case 'double-quoted-scalar':
    case 'alias':
      if (tok.end === undefined) {
        if (!createIfMissing) {
          return undefined;
        }
        tok.end = [];
      }
      return tok.end;
    case 'flow-collection':
      return tok.end;
    case 'block-map':
    case 'block-seq': {
      const lastItem = tok.items[tok.items.length - 1];
      if (!lastItem) {
        return undefined;
      }
      if ('sep' in lastItem && lastItem.sep !== undefined) {
        return lastItem.value !== undefined
          ? getMutableTrailingArray(lastItem.value, createIfMissing)
          : lastItem.sep;
      }
      if (lastItem.value !== undefined) {
        return getMutableTrailingArray(lastItem.value, createIfMissing);
      }
      return lastItem.start;
    }
    default:
      return undefined;
  }
}

/**
 * Normalizes cross-item CST boundaries where `Parser` attaches trailing indentation spaces
 * (after a newline) of a nested block or empty-value separator onto `prevItem` instead of `nextItem.start`.
 */
export function normalizeBlockItemBoundaries(tokens: readonly CST.Token[]): void {
  const transferTrailingSpaces = (
    prevArr: CST.SourceToken[] | undefined,
    nextStart: CST.SourceToken[],
  ): void => {
    if (prevArr === undefined || prevArr.length === 0) {
      return;
    }
    if (prevArr[prevArr.length - 1]!.type !== 'space') {
      return;
    }
    let lastNlIdx = -1;
    for (let i = prevArr.length - 2; i >= 0; i--) {
      const t = prevArr[i]!;
      if (t.type === 'newline') {
        lastNlIdx = i;
        break;
      }
      if (t.type !== 'space') {
        return;
      }
    }
    if (lastNlIdx === -1) {
      return;
    }
    const tail = prevArr.splice(lastNlIdx + 1);
    if (tail.length > 0) {
      nextStart.unshift(...tail);
    }
  };

  const walkToken = (tok: CST.Token | null | undefined): void => {
    if (tok === null || tok === undefined) {
      return;
    }
    if (tok.type === 'document') {
      walkToken(tok.value);
      return;
    }
    if (tok.type === 'block-map') {
      for (const item of tok.items) {
        walkToken(item.value);
      }
      for (let i = 0; i < tok.items.length - 1; i++) {
        const cur = tok.items[i]!;
        const next = tok.items[i + 1]!;
        let trailing: CST.SourceToken[] | undefined;
        if (isKeyedBlockMapItem(cur)) {
          trailing = cur.value !== undefined ? getMutableTrailingArray(cur.value, false) : cur.sep;
        } else {
          trailing = cur.start;
        }
        transferTrailingSpaces(trailing, next.start);
      }
      return;
    }
    if (tok.type === 'block-seq') {
      for (const item of tok.items) {
        walkToken(item.value);
      }
      for (let i = 0; i < tok.items.length - 1; i++) {
        const cur = tok.items[i]!;
        const next = tok.items[i + 1]!;
        const trailing =
          cur.value !== undefined ? getMutableTrailingArray(cur.value, false) : cur.start;
        transferTrailingSpaces(trailing, next.start);
      }
    }
  };

  for (const tok of tokens) {
    walkToken(tok);
  }
}

function ensureTokenEndsWithNewline(tok: CST.Token | null | undefined): void {
  if (tok === null || tok === undefined) {
    return;
  }
  if (tok.type === 'block-scalar') {
    if (tok.source.length > 0) {
      if (!tok.source.endsWith('\n')) {
        tok.source += '\n';
      }
    } else {
      const lastProp = tok.props[tok.props.length - 1];
      if (!lastProp || lastProp.type !== 'newline') {
        tok.props.push(makeSyntheticSourceToken('newline', '\n'));
      }
    }
    return;
  }
  const trailing = getMutableTrailingArray(tok);
  if (trailing !== undefined) {
    const last = trailing[trailing.length - 1];
    if (!last || last.type !== 'newline') {
      trailing.push(makeSyntheticSourceToken('newline', '\n'));
    }
  }
}

function ensureKeyedItemEndsWithNewline(item: BlockMapKeyedItem): void {
  if (item.value !== undefined) {
    ensureTokenEndsWithNewline(item.value);
    return;
  }
  const last = item.sep[item.sep.length - 1];
  if (!last || last.type !== 'newline') {
    item.sep.push(makeSyntheticSourceToken('newline', '\n'));
  }
}

function splitEmptyValueOwnLineComments(
  keyedItems: readonly BlockMapKeyedItem[],
  trailingTriviaItems: BlockMapItem[],
): void {
  for (let i = 0; i < keyedItems.length; i++) {
    const item = keyedItems[i]!;
    if (item.value !== undefined) {
      continue;
    }
    const firstNlIdx = item.sep.findIndex((t) => t.type === 'newline');
    if (firstNlIdx === -1 || firstNlIdx === item.sep.length - 1) {
      continue;
    }
    const afterFirstNl = item.sep.slice(firstNlIdx + 1);
    const hasComment = afterFirstNl.some((t) => t.type === 'comment');
    if (!hasComment) {
      continue;
    }

    item.sep.splice(firstNlIdx + 1);

    if (i + 1 < keyedItems.length) {
      const next = keyedItems[i + 1]!;
      const moved: CST.SourceToken[] = [...afterFirstNl];
      // If `afterFirstNl` ended directly on a comment (Parser stopped before next.start[0] newline),
      // take the terminating newline from next.start[0] so the moved comment line stays well-formed.
      if (moved[moved.length - 1]?.type !== 'newline') {
        if (next.start[0]?.type === 'newline') {
          moved.push(next.start.shift()!);
        } else {
          moved.push(makeSyntheticSourceToken('newline', '\n'));
        }
      }
      next.start.unshift(...moved);
    } else {
      if (afterFirstNl[afterFirstNl.length - 1]?.type !== 'newline') {
        afterFirstNl.push(makeSyntheticSourceToken('newline', '\n'));
      }
      if (trailingTriviaItems.length > 0) {
        trailingTriviaItems[0]!.start.unshift(...afterFirstNl);
      } else {
        trailingTriviaItems.push({ start: afterFirstNl });
      }
    }
  }
}

function peelTrailingBlankLinesFromLastItem(
  lastItem: BlockMapKeyedItem,
  trailingTriviaItems: BlockMapItem[],
): void {
  if (trailingTriviaItems.length > 0) {
    return;
  }
  const trailing =
    lastItem.value !== undefined ? getMutableTrailingArray(lastItem.value) : lastItem.sep;
  if (trailing === undefined || trailing.length < 2) {
    return;
  }

  let blankTailStart = trailing.length;
  while (blankTailStart > 0) {
    const tok = trailing[blankTailStart - 1]!;
    if (tok.type === 'newline' || tok.type === 'space') {
      blankTailStart -= 1;
    } else {
      break;
    }
  }

  let nlCount = 0;
  let secondNlIdx = -1;
  for (let i = blankTailStart; i < trailing.length; i++) {
    if (trailing[i]!.type === 'newline') {
      nlCount += 1;
      if (nlCount === 2) {
        secondNlIdx = i;
        break;
      }
    }
  }

  if (secondNlIdx !== -1) {
    const peeled = trailing.splice(secondNlIdx);
    trailingTriviaItems.push({ start: peeled });
  }
}

function splitItemStart(start: readonly CST.SourceToken[]): {
  readonly leading: CST.SourceToken[];
  readonly keyPrefix: CST.SourceToken[];
} {
  let keyLineStart = 0;
  for (let i = start.length - 1; i >= 0; i--) {
    if (start[i]!.type === 'newline') {
      keyLineStart = i + 1;
      break;
    }
  }

  const leading = start.slice(0, keyLineStart);
  let keyPrefixIdx = keyLineStart;
  while (keyPrefixIdx < start.length && start[keyPrefixIdx]!.type === 'space') {
    keyPrefixIdx += 1;
  }
  const keyPrefix = start.slice(keyPrefixIdx);
  return { leading, keyPrefix };
}

function extractCommentLinesWithoutLeadingBlanks(
  leading: readonly CST.SourceToken[],
  targetIndent: number,
): CST.SourceToken[] {
  const firstCommentIdx = leading.findIndex((t) => t.type === 'comment');
  if (firstCommentIdx === -1) {
    return [];
  }

  // Find start of line containing the first comment
  let firstLineStart = 0;
  for (let i = firstCommentIdx - 1; i >= 0; i--) {
    if (leading[i]!.type === 'newline') {
      firstLineStart = i + 1;
      break;
    }
  }

  const relevant = leading.slice(firstLineStart);
  const out: CST.SourceToken[] = [];
  let atLineStart = true;

  for (const tok of relevant) {
    if (tok.type === 'space' && atLineStart) {
      continue;
    }
    if (tok.type === 'comment') {
      if (atLineStart && targetIndent > 0) {
        out.push(makeSyntheticSourceToken('space', ' '.repeat(targetIndent)));
      }
      out.push(tok);
      atLineStart = false;
      continue;
    }
    if (tok.type === 'newline') {
      out.push(tok);
      atLineStart = true;
      continue;
    }
    out.push(tok);
    atLineStart = false;
  }

  if (out.length > 0 && out[out.length - 1]!.type !== 'newline') {
    out.push(makeSyntheticSourceToken('newline', '\n'));
  }

  return out;
}

function liftSeqDashCommentsAndInsertBeforeDash(
  seqItem: BlockSeqItem,
  extraCommentTokens: readonly CST.SourceToken[],
  seqIndent: number,
): boolean {
  const start = seqItem.start;
  const dashIdx = start.findIndex((t) => t.type === 'seq-item-ind');
  if (dashIdx === -1) {
    return false;
  }

  if (extraCommentTokens.length === 0) {
    let hasInlineCommentAfterDash = false;
    let hasNewlineAfterDash = false;
    let seenNonSpaceNonComment = false;
    for (let i = dashIdx + 1; i < start.length; i++) {
      const t = start[i]!;
      if (t.type === 'newline') {
        hasNewlineAfterDash = true;
        break;
      }
      if (!seenNonSpaceNonComment) {
        if (t.type === 'comment') {
          hasInlineCommentAfterDash = true;
          break;
        }
        if (t.type !== 'space') {
          seenNonSpaceNonComment = true;
        }
      }
    }
    if (!hasInlineCommentAfterDash) {
      return !hasNewlineAfterDash;
    }
  }

  // Find start of the line containing `-`
  let dashLineStart = 0;
  for (let i = dashIdx - 1; i >= 0; i--) {
    if (start[i]!.type === 'newline') {
      dashLineStart = i + 1;
      break;
    }
  }

  const beforeDashLine = start.slice(0, dashLineStart);
  const dashLinePrefixSpaces = start
    .slice(dashLineStart, dashIdx)
    .filter((t) => t.type === 'space');
  const indentOwnedByParent = beforeDashLine.length === 0 && dashLinePrefixSpaces.length === 0;
  const indentLen = dashLinePrefixSpaces.reduce((acc, t) => acc + t.source.length, 0) || seqIndent;
  const indentTokens =
    indentLen > 0 ? [makeSyntheticSourceToken('space', getSpaces(indentLen))] : [];

  const afterDash = start.slice(dashIdx + 1);
  const liftedDashComments: CST.SourceToken[] = [];
  let remainingAfterDash: CST.SourceToken[] = [];

  // Check if after `-` there is an inline comment (with no anchor/tag before it)
  const firstNonSpaceIdx = afterDash.findIndex((t) => t.type !== 'space');
  if (firstNonSpaceIdx !== -1 && afterDash[firstNonSpaceIdx]!.type === 'comment') {
    const nlIdx = afterDash.findIndex((t, idx) => idx > firstNonSpaceIdx && t.type === 'newline');
    const commentTok = afterDash[firstNonSpaceIdx]!;
    const nlTok = nlIdx !== -1 ? afterDash[nlIdx]! : makeSyntheticSourceToken('newline', '\n');
    if (!indentOwnedByParent) {
      liftedDashComments.push(...indentTokens);
    }
    liftedDashComments.push(commentTok, nlTok);

    const restStart = nlIdx !== -1 ? nlIdx + 1 : afterDash.length;
    const restAfterComment = afterDash.slice(restStart);
    const restNonSpaceIdx = restAfterComment.findIndex((t) => t.type !== 'space');
    if (restNonSpaceIdx === -1) {
      remainingAfterDash = [makeSyntheticSourceToken('space', ' ')];
    } else {
      remainingAfterDash = [
        makeSyntheticSourceToken('space', ' '),
        ...restAfterComment.slice(restNonSpaceIdx),
      ];
    }
  } else {
    remainingAfterDash = afterDash;
  }

  const reindentedExtra = extraCommentTokens
    .map((t, idx) => {
      if (
        idx === 0 &&
        indentOwnedByParent &&
        liftedDashComments.length === 0 &&
        t.type === 'space'
      ) {
        return undefined;
      }
      return t.type === 'space' ? makeSyntheticSourceToken('space', getSpaces(indentLen)) : t;
    })
    .filter((t): t is CST.SourceToken => t !== undefined);

  // Check whether seqItem.start still has newline + anchor/tag after dash
  const endsWithNewlineIndent = remainingAfterDash.some((t) => t.type === 'newline');

  seqItem.start = [
    ...beforeDashLine,
    ...liftedDashComments,
    ...reindentedExtra,
    ...indentTokens,
    start[dashIdx]!,
    ...remainingAfterDash,
  ];

  return !endsWithNewlineIndent;
}

function reorderSingleBlockMap(
  mapNode: CST.BlockMap,
  seqItem: BlockSeqItem | undefined,
  seqIndent: number,
  isPlay: boolean,
  options: KeyOrderOptions,
  suppressions: FormattingSuppressionInfo,
  index: OffsetIndex,
): boolean {
  let seenKeyed = false;
  let keyedCount = 0;
  let needsReorder = false;
  let prevRank = -1;

  for (let i = 0; i < mapNode.items.length; i++) {
    const item = mapNode.items[i]!;
    if (isKeyedBlockMapItem(item)) {
      seenKeyed = true;
      keyedCount += 1;
      const rank = getAnsibleKeyRank(getKeyName(item.key));
      if (keyedCount > 1 && rank < prevRank) {
        needsReorder = true;
      }
      prevRank = rank;
    } else if (!seenKeyed) {
      return false;
    }
  }

  if (keyedCount <= 1 || !needsReorder) {
    return false;
  }

  if (seqItem !== undefined && hasOpaqueTagToken(seqItem.start)) {
    return false;
  }

  const keyedItems: BlockMapKeyedItem[] = [];
  const trailingTriviaItems: BlockMapItem[] = [];
  for (let i = 0; i < mapNode.items.length; i++) {
    const item = mapNode.items[i]!;
    if (isKeyedBlockMapItem(item)) {
      keyedItems.push(item);
    } else {
      trailingTriviaItems.push(item);
    }
  }

  const ranks = new Array<number>(keyedItems.length);
  for (let i = 0; i < keyedItems.length; i++) {
    ranks[i] = getAnsibleKeyRank(getKeyName(keyedItems[i]!.key));
  }

  if (options.range !== undefined || options.hasSuppressions !== false) {
    const { startLine, endLine } = getBlockMapLineRange(mapNode, seqItem, index);

    if (options.range !== undefined) {
      if (startLine < options.range.start.line || endLine > options.range.end.line) {
        return false;
      }
    }

    if (
      options.hasSuppressions !== false &&
      isMapReorderingSuppressed(mapNode, seqItem, isPlay, startLine, endLine, suppressions, index)
    ) {
      return false;
    }
  }

  const ranked = keyedItems.map((item, origIdx) => ({
    item,
    origIdx,
    rank: ranks[origIdx]!,
  }));

  // Normalize empty-value own-line comments & trailing blank lines before reordering
  splitEmptyValueOwnLineComments(keyedItems, trailingTriviaItems);
  peelTrailingBlankLinesFromLastItem(keyedItems[keyedItems.length - 1]!, trailingTriviaItems);

  for (const item of keyedItems) {
    ensureKeyedItemEndsWithNewline(item);
  }

  ranked.sort((a, b) => a.rank - b.rank || a.origIdx - b.origIdx);
  const sorted = ranked.map((entry) => entry.item);

  const mapIndent = mapNode.indent;

  // Handle item[0] (especially when inside a BlockSequence `- ...`)
  const newFirst = sorted[0]!;
  const newFirstSplit = splitItemStart(newFirst.start);
  const liftedComments =
    seqItem !== undefined
      ? extractCommentLinesWithoutLeadingBlanks(newFirstSplit.leading, seqIndent)
      : [];

  if (seqItem !== undefined) {
    const firstOnDashLine = liftSeqDashCommentsAndInsertBeforeDash(
      seqItem,
      liftedComments,
      seqIndent,
    );
    if (firstOnDashLine) {
      newFirst.start = [...newFirstSplit.keyPrefix];
    } else {
      const indentToks =
        mapIndent > 0 ? [makeSyntheticSourceToken('space', getSpaces(mapIndent))] : [];
      newFirst.start = [...indentToks, ...newFirstSplit.keyPrefix];
    }
  } else {
    const indentToks =
      mapIndent > 0 ? [makeSyntheticSourceToken('space', getSpaces(mapIndent))] : [];
    newFirst.start = [...newFirstSplit.leading, ...indentToks, ...newFirstSplit.keyPrefix];
  }

  for (let k = 1; k < sorted.length; k++) {
    const item = sorted[k]!;
    const { leading, keyPrefix } = splitItemStart(item.start);
    const indentToks =
      mapIndent > 0 ? [makeSyntheticSourceToken('space', getSpaces(mapIndent))] : [];
    item.start = [...leading, ...indentToks, ...keyPrefix];
  }

  mapNode.items = [...sorted, ...trailingTriviaItems];
  return true;
}

function getEffectiveDocumentKind(
  tokens: readonly CST.Token[],
  configuredKind: AnsibleDocumentKind | undefined,
): AnsibleDocumentKind {
  if (configuredKind !== undefined && configuredKind !== 'unknown') {
    return configuredKind;
  }
  for (const tok of tokens) {
    if (tok.type === 'document' && tok.value?.type === 'block-seq') {
      for (const item of tok.value.items) {
        if (item.value?.type === 'block-map' && isPlayBlockMap(item.value)) {
          return 'playbook';
        }
      }
      return 'tasks';
    }
  }
  return configuredKind ?? 'unknown';
}

/**
 * Canonically reorders Ansible Play, Task, Handler, and Block (`name` first; `block`,
 * `rescue`, `always` last; all other keys in preserved relative order) directly in a
 * `yaml@2.9.1` CST token stream without dropping comments or touching non-task maps.
 *
 * @param tokens Mutable CST token stream from `yaml` `Parser.parse(text)`.
 * @param options Optional document kind, range constraint, suppressions, and offset index.
 * @returns `true` if at least one `CST.BlockMap` was reordered.
 */
export function reorderAnsibleBlockMapItems(
  tokens: readonly CST.Token[],
  options: KeyOrderOptions = {},
): boolean {
  if (!options.skipBoundaryNormalization) {
    normalizeBlockItemBoundaries(tokens);
  }

  const serializedForFallback =
    options.offsetIndex === undefined || options.suppressions === undefined
      ? tokens.map((t) => CST.stringify(t)).join('')
      : undefined;
  const index = options.offsetIndex ?? new OffsetIndex(serializedForFallback!);
  const suppressions =
    options.suppressions ??
    scanFormattingSuppressions(serializedForFallback!, collectCommentsFromCst(tokens, index));

  const docKind = getEffectiveDocumentKind(tokens, options.documentKind);

  // Never reorder keys in variable / inventory files
  if (
    docKind === 'role-vars' ||
    docKind === 'role-defaults' ||
    docKind === 'group-vars' ||
    docKind === 'host-vars' ||
    docKind === 'inventory' ||
    docKind === 'vars-files' ||
    docKind === 'include-vars' ||
    docKind === 'template'
  ) {
    return false;
  }

  let anyReordered = false;

  const visitTaskSequence = (seq: CST.BlockSequence): void => {
    for (const seqItem of seq.items) {
      if (seqItem.value?.type !== 'block-map') {
        continue;
      }
      const taskMap = seqItem.value;
      if (
        reorderSingleBlockMap(taskMap, seqItem, seq.indent, false, options, suppressions, index)
      ) {
        anyReordered = true;
      }
      if (isBlockTaskMap(taskMap)) {
        for (const item of taskMap.items) {
          if (!isKeyedBlockMapItem(item)) {
            continue;
          }
          const keyName = getKeyName(item.key);
          if (
            keyName !== undefined &&
            BLOCK_TASK_LIST_KEYS.has(keyName) &&
            item.value?.type === 'block-seq'
          ) {
            visitTaskSequence(item.value);
          }
        }
      }
    }
  };

  const visitPlaySequence = (seq: CST.BlockSequence): void => {
    for (const seqItem of seq.items) {
      if (seqItem.value?.type !== 'block-map') {
        continue;
      }
      const playMap = seqItem.value;
      if (reorderSingleBlockMap(playMap, seqItem, seq.indent, true, options, suppressions, index)) {
        anyReordered = true;
      }
      for (const item of playMap.items) {
        if (!isKeyedBlockMapItem(item)) {
          continue;
        }
        const keyName = getKeyName(item.key);
        if (
          keyName !== undefined &&
          PLAY_TASK_LIST_KEYS.has(keyName) &&
          item.value?.type === 'block-seq'
        ) {
          visitTaskSequence(item.value);
        }
      }
    }
  };

  for (const tok of tokens) {
    if (tok.type !== 'document' || tok.value?.type !== 'block-seq') {
      continue;
    }
    const rootSeq = tok.value;
    const isPlaybook =
      docKind === 'playbook' ||
      rootSeq.items.some((it) => it.value?.type === 'block-map' && isPlayBlockMap(it.value));

    if (isPlaybook) {
      visitPlaySequence(rootSeq);
    } else if (docKind === 'tasks' || docKind === 'handlers' || docKind === 'unknown') {
      visitTaskSequence(rootSeq);
    }
  }

  return anyReordered;
}
