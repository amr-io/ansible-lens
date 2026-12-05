import type { TextEditSpec } from '../contracts/types.js';
import { OffsetIndex } from '../parser/sourceMap.js';

interface LineSlice {
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

interface DiffHunk {
  readonly oldStart: number;
  readonly oldEnd: number;
  readonly newStart: number;
  readonly newEnd: number;
}

type EditOp = 'equal' | 'delete' | 'insert';

const MAX_MYERS_DISTANCE = 512;

function splitLinesWithOffsets(text: string): LineSlice[] {
  if (text.length === 0) {
    return [];
  }
  const lines: LineSlice[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      const end = i + 1;
      lines.push({
        text: text.slice(start, end),
        startOffset: start,
        endOffset: end,
      });
      start = end;
    }
  }
  if (start < text.length) {
    lines.push({
      text: text.slice(start),
      startOffset: start,
      endOffset: text.length,
    });
  }
  return lines;
}

function internLines(
  oldLines: readonly LineSlice[],
  oldStart: number,
  oldEnd: number,
  newLines: readonly LineSlice[],
  newStart: number,
  newEnd: number,
): { oldIds: Int32Array; newIds: Int32Array } {
  const idMap = new Map<string, number>();
  let nextId = 1;

  const oldLen = oldEnd - oldStart;
  const newLen = newEnd - newStart;
  const oldIds = new Int32Array(oldLen);
  const newIds = new Int32Array(newLen);

  for (let i = 0; i < oldLen; i++) {
    const lineText = oldLines[oldStart + i]!.text;
    let id = idMap.get(lineText);
    if (id === undefined) {
      id = nextId;
      nextId += 1;
      idMap.set(lineText, id);
    }
    oldIds[i] = id;
  }

  for (let i = 0; i < newLen; i++) {
    const lineText = newLines[newStart + i]!.text;
    let id = idMap.get(lineText);
    if (id === undefined) {
      id = nextId;
      nextId += 1;
      idMap.set(lineText, id);
    }
    newIds[i] = id;
  }

  return { oldIds, newIds };
}

function hasAnySharedId(oldIds: Int32Array, newIds: Int32Array): boolean {
  const set = new Set<number>();
  for (let i = 0; i < oldIds.length; i++) {
    set.add(oldIds[i]!);
  }
  for (let j = 0; j < newIds.length; j++) {
    if (set.has(newIds[j]!)) {
      return true;
    }
  }
  return false;
}

/**
 * Runs Myers shortest-edit-script diff on interned line IDs within `[0, oldIds.length)` and
 * `[0, newIds.length)`, grouping contiguous non-equal operations into hunks.
 *
 * Fast-paths prefix/suffix matches and disjoint line sets in `O(m + n)`, and falls back
 * to a single replacement hunk if edit distance exceeds `MAX_MYERS_DISTANCE`.
 */
function computeMyersHunks(oldIds: Int32Array, newIds: Int32Array): readonly DiffHunk[] {
  const totalOld = oldIds.length;
  const totalNew = newIds.length;

  let prefix = 0;
  while (prefix < totalOld && prefix < totalNew && oldIds[prefix] === newIds[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < totalOld - prefix &&
    suffix < totalNew - prefix &&
    oldIds[totalOld - 1 - suffix] === newIds[totalNew - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldIds.subarray(prefix, totalOld - suffix);
  const newMid = newIds.subarray(prefix, totalNew - suffix);
  const m = oldMid.length;
  const n = newMid.length;

  if (m === 0 && n === 0) {
    return [];
  }
  if (m === 0 || n === 0 || !hasAnySharedId(oldMid, newMid)) {
    return [{ oldStart: prefix, oldEnd: prefix + m, newStart: prefix, newEnd: prefix + n }];
  }

  const maxD = Math.min(m + n, MAX_MYERS_DISTANCE);
  // Store v[-d..d] per step d in a compact Int32Array of length 2*d + 1
  const trace: Int32Array[] = [];

  let vPrev = new Int32Array(3);
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    const vCurr = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) {
        x = 0;
      } else {
        const prevOffset = d - 1;
        const down =
          k === -d ||
          (k !== d && (vPrev[k - 1 + prevOffset] ?? 0) < (vPrev[k + 1 + prevOffset] ?? 0));
        x = down ? (vPrev[k + 1 + prevOffset] ?? 0) : (vPrev[k - 1 + prevOffset] ?? 0) + 1;
      }
      let y = x - k;
      while (x < m && y < n && oldMid[x] === newMid[y]) {
        x += 1;
        y += 1;
      }
      vCurr[k + d] = x;

      if (x >= m && y >= n) {
        trace.push(vCurr);
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) {
      break;
    }
    trace.push(vCurr);
    vPrev = vCurr;
  }

  if (foundD === -1) {
    return [{ oldStart: prefix, oldEnd: prefix + m, newStart: prefix, newEnd: prefix + n }];
  }

  // Backtrack edit script in reverse order
  const opsReversed: EditOp[] = [];
  let x = m;
  let y = n;

  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d - 1]!;
    const prevOffset = d - 1;
    const k = x - y;
    const down =
      k === -d || (k !== d && (prevV[k - 1 + prevOffset] ?? 0) < (prevV[k + 1 + prevOffset] ?? 0));
    const prevK = down ? k + 1 : k - 1;
    const prevX = prevV[prevK + prevOffset] ?? 0;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      opsReversed.push('equal');
      x -= 1;
      y -= 1;
    }
    if (x > prevX) {
      opsReversed.push('delete');
    } else {
      opsReversed.push('insert');
    }
    x = prevX;
    y = prevY;
  }

  while (x > 0 && y > 0) {
    opsReversed.push('equal');
    x -= 1;
    y -= 1;
  }

  // Group non-equal runs into minimal DiffHunks
  const hunks: DiffHunk[] = [];
  let oldIdx = 0;
  let newIdx = 0;
  let hunkOldStart = -1;
  let hunkNewStart = -1;

  for (let i = opsReversed.length - 1; i >= 0; i--) {
    const op = opsReversed[i]!;
    if (op === 'equal') {
      if (hunkOldStart !== -1) {
        hunks.push({
          oldStart: prefix + hunkOldStart,
          oldEnd: prefix + oldIdx,
          newStart: prefix + hunkNewStart,
          newEnd: prefix + newIdx,
        });
        hunkOldStart = -1;
        hunkNewStart = -1;
      }
      oldIdx += 1;
      newIdx += 1;
    } else {
      if (hunkOldStart === -1) {
        hunkOldStart = oldIdx;
        hunkNewStart = newIdx;
      }
      if (op === 'delete') {
        oldIdx += 1;
      } else {
        newIdx += 1;
      }
    }
  }

  if (hunkOldStart !== -1) {
    hunks.push({
      oldStart: prefix + hunkOldStart,
      oldEnd: prefix + oldIdx,
      newStart: prefix + hunkNewStart,
      newEnd: prefix + newIdx,
    });
  }

  return hunks;
}

interface AnchorPair {
  readonly oldIndex: number;
  readonly newIndex: number;
}

/**
 * Finds an ordered Longest Increasing Subsequence of lines that occur uniquely
 * in both `oldIds` and `newIds` (Patience diff anchors), keeping worst-case diffing fast
 * even when separate large regions change far apart.
 */
function findUniquePatienceAnchors(oldIds: Int32Array, newIds: Int32Array): readonly AnchorPair[] {
  const oldPos = new Map<number, number>();
  for (let i = 0; i < oldIds.length; i++) {
    const id = oldIds[i]!;
    oldPos.set(id, oldPos.has(id) ? -1 : i);
  }

  const newPos = new Map<number, number>();
  for (let j = 0; j < newIds.length; j++) {
    const id = newIds[j]!;
    newPos.set(id, newPos.has(id) ? -1 : j);
  }

  const candidates: AnchorPair[] = [];
  for (let i = 0; i < oldIds.length; i++) {
    const id = oldIds[i]!;
    if (oldPos.get(id) === i) {
      const j = newPos.get(id);
      if (j !== undefined && j >= 0) {
        candidates.push({ oldIndex: i, newIndex: j });
      }
    }
  }

  if (candidates.length === 0) {
    return [];
  }

  // Patience LIS over candidates[k].newIndex
  const tailIndices: number[] = [];
  const prevChain = new Int32Array(candidates.length).fill(-1);

  for (let idx = 0; idx < candidates.length; idx++) {
    const newVal = candidates[idx]!.newIndex;
    let lo = 0;
    let hi = tailIndices.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (candidates[tailIndices[mid]!]!.newIndex < newVal) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo > 0) {
      prevChain[idx] = tailIndices[lo - 1]!;
    }
    tailIndices[lo] = idx;
  }

  const anchorsReversed: AnchorPair[] = [];
  let curr = tailIndices.length > 0 ? (tailIndices[tailIndices.length - 1] ?? -1) : -1;
  while (curr !== -1) {
    anchorsReversed.push(candidates[curr]!);
    curr = prevChain[curr] ?? -1;
  }
  anchorsReversed.reverse();
  return anchorsReversed;
}

function computeAnchoredHunks(oldIds: Int32Array, newIds: Int32Array): readonly DiffHunk[] {
  const anchors = findUniquePatienceAnchors(oldIds, newIds);
  if (anchors.length === 0) {
    return computeMyersHunks(oldIds, newIds);
  }

  const allHunks: DiffHunk[] = [];
  let prevOld = 0;
  let prevNew = 0;

  const processGap = (oldEnd: number, newEnd: number): void => {
    const oldLen = oldEnd - prevOld;
    const newLen = newEnd - prevNew;
    if (oldLen === 0 && newLen === 0) {
      return;
    }
    if (oldLen === newLen) {
      let identical = true;
      for (let k = 0; k < oldLen; k++) {
        if (oldIds[prevOld + k] !== newIds[prevNew + k]) {
          identical = false;
          break;
        }
      }
      if (identical) {
        return;
      }
    }
    const subHunks = computeMyersHunks(
      oldIds.subarray(prevOld, oldEnd),
      newIds.subarray(prevNew, newEnd),
    );
    for (const h of subHunks) {
      allHunks.push({
        oldStart: prevOld + h.oldStart,
        oldEnd: prevOld + h.oldEnd,
        newStart: prevNew + h.newStart,
        newEnd: prevNew + h.newEnd,
      });
    }
  };

  for (const anchor of anchors) {
    processGap(anchor.oldIndex, anchor.newIndex);
    prevOld = anchor.oldIndex + 1;
    prevNew = anchor.newIndex + 1;
  }
  processGap(oldIds.length, newIds.length);

  return allHunks;
}

/**
 * Computes minimal non-overlapping `TextEditSpec` hunks transforming `original` into `formatted`.
 *
 * Uses `OffsetIndex(original)` for exact 0-indexed `SourcePosition` coordinates across LF and CRLF
 * line endings, trims common prefix/suffix lines in `O(N)`, splits on Patience unique-line anchors,
 * and computes minimal line hunks via Myers diff.
 *
 * @param original Original source text.
 * @param formatted Formatted target text.
 * @returns Ordered list of minimal non-overlapping `TextEditSpec` edits (`[]` when unchanged).
 */
export function computeMinimalTextEdits(
  original: string,
  formatted: string,
): readonly TextEditSpec[] {
  if (original === formatted) {
    return [];
  }

  const offsetIndex = new OffsetIndex(original);
  const oldLines = splitLinesWithOffsets(original);
  const newLines = splitLinesWithOffsets(formatted);

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix]!.text === newLines[prefix]!.text
  ) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix]!.text === newLines[newLines.length - 1 - suffix]!.text
  ) {
    suffix += 1;
  }

  const oldMidEnd = oldLines.length - suffix;
  const newMidEnd = newLines.length - suffix;

  const { oldIds, newIds } = internLines(oldLines, prefix, oldMidEnd, newLines, prefix, newMidEnd);
  const hunks = computeAnchoredHunks(oldIds, newIds);

  return hunks.map((hunk) => {
    const absOldStart = prefix + hunk.oldStart;
    const absOldEnd = prefix + hunk.oldEnd;
    const absNewStart = prefix + hunk.newStart;
    const absNewEnd = prefix + hunk.newEnd;

    let startOffset: number;
    let endOffset: number;
    if (absOldStart < absOldEnd) {
      startOffset = oldLines[absOldStart]!.startOffset;
      endOffset = oldLines[absOldEnd - 1]!.endOffset;
    } else {
      startOffset =
        absOldStart < oldLines.length ? oldLines[absOldStart]!.startOffset : original.length;
      endOffset = startOffset;
    }

    const newParts: string[] = [];
    for (let i = absNewStart; i < absNewEnd; i++) {
      newParts.push(newLines[i]!.text);
    }

    return {
      range: offsetIndex.rangeAt(startOffset, endOffset),
      newText: newParts.join(''),
    };
  });
}

/**
 * Pure helper that applies non-overlapping `TextEditSpec` edits to `text` in reverse offset order.
 *
 * @param text Source text to transform.
 * @param edits Non-overlapping text edits to apply.
 * @returns Resulting text after all edits have been applied.
 * @throws Error if any two edits overlap.
 */
export function applyTextEdits(text: string, edits: readonly TextEditSpec[]): string {
  if (edits.length === 0) {
    return text;
  }

  const ordered = edits
    .map((edit, idx) => ({ edit, idx }))
    .sort((a, b) => {
      const startDiff = b.edit.range.start.offset - a.edit.range.start.offset;
      if (startDiff !== 0) {
        return startDiff;
      }
      const endDiff = b.edit.range.end.offset - a.edit.range.end.offset;
      if (endDiff !== 0) {
        return endDiff;
      }
      return b.idx - a.idx;
    });

  let result = text;
  let lastAppliedStart = Number.POSITIVE_INFINITY;

  for (const { edit } of ordered) {
    const start = Math.max(0, Math.min(edit.range.start.offset, text.length));
    const end = Math.max(start, Math.min(edit.range.end.offset, text.length));
    if (end > lastAppliedStart) {
      throw new Error(
        `Overlapping TextEditSpec ranges cannot be applied: [${start}, ${end}) overlaps previous start ${lastAppliedStart}.`,
      );
    }
    result = result.slice(0, start) + edit.newText + result.slice(end);
    lastAppliedStart = start;
  }

  return result;
}
