/**
 * Clean-room formatter & linter pragma suppression scanner (`# fmt: off/on/skip`,
 * `# prettier-ignore`, `# ansible-lens-ignore`, `# noqa`).
 *
 * Splits comments on `#` segments (Ruff pattern) so combined pragmas on a single line
 * (e.g., `# fmt: skip # noqa: fqcn`) are all honored without interference.
 */

/** A 0-indexed comment line and its raw text extracted from the YAML CST. */
export interface CommentSpan {
  readonly line: number;
  readonly text: string;
}

/** Query interface for formatter and linter suppression directives across a document. */
export interface FormattingSuppressionInfo {
  /** Returns `true` when formatting is suppressed on `line` via `# fmt: off..on` or `# fmt: skip`. */
  isLineFmtSuppressed(line: number): boolean;
  /** Returns `true` when the node starting at `line` is ignored via `# prettier-ignore` or `# ansible-lens-ignore`. */
  isNodeIgnoredAtLine(line: number): boolean;
  /** Returns `true` when `ruleId` is suppressed at `line` via `# noqa` (end-of-line or own-line above). */
  isRuleNoqaSuppressed(line: number, ruleId: string): boolean;
}

interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

type FmtPragmaKind = 'off' | 'on' | 'skip';

interface ParsedCommentPragmas {
  readonly fmtKinds: readonly FmtPragmaKind[];
  readonly nodeIgnore: boolean;
  readonly noqaRules: readonly string[];
}

const LEGACY_RULE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  'yaml-truthy': ['yaml[truthy]'],
  'yaml[truthy]': ['yaml-truthy'],
  'name-missing': ['name[missing]'],
  'name[missing]': ['name-missing'],
};

const PARENT_HYPHEN_CHILDREN: Readonly<Record<string, readonly string[]>> = {
  yaml: ['yaml-truthy'],
  name: ['name-missing'],
};

function splitTextLines(text: string): readonly string[] {
  if (text.length === 0) {
    return [];
  }
  const rawLines = text.split('\n');
  return rawLines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}

function collapseSpacesAndLower(input: string): string {
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? '';
    if (ch === ' ' || ch === '\t') {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += ch.toLowerCase();
      prevSpace = false;
    }
  }
  return prevSpace ? out.slice(0, -1) : out;
}

function normalizeFmtDirective(segment: string): FmtPragmaKind | undefined {
  const norm = collapseSpacesAndLower(segment);
  if (
    norm === 'fmt: off' ||
    norm === 'fmt:off' ||
    norm === 'fmt : off' ||
    norm === 'ansible-lens: fmt-off' ||
    norm === 'ansible-lens:fmt-off'
  ) {
    return 'off';
  }
  if (
    norm === 'fmt: on' ||
    norm === 'fmt:on' ||
    norm === 'fmt : on' ||
    norm === 'ansible-lens: fmt-on' ||
    norm === 'ansible-lens:fmt-on'
  ) {
    return 'on';
  }
  if (
    norm === 'fmt: skip' ||
    norm === 'fmt:skip' ||
    norm === 'fmt : skip' ||
    norm === 'ansible-lens: fmt-skip' ||
    norm === 'ansible-lens:fmt-skip'
  ) {
    return 'skip';
  }
  return undefined;
}

function parseNoqaRules(segment: string): readonly string[] | undefined {
  const trimmed = segment.trim();
  const lower = trimmed.toLowerCase();
  if (!lower.startsWith('noqa')) {
    return undefined;
  }
  if (trimmed.length === 4) {
    return ['*'];
  }
  const boundary = trimmed[4] ?? '';
  if (boundary !== ':' && boundary !== ' ' && boundary !== '\t') {
    return undefined;
  }

  let rest = trimmed.slice(4).trim();
  if (rest.startsWith(':')) {
    rest = rest.slice(1).trim();
  }
  if (rest.length === 0) {
    return ['*'];
  }

  // Split linearly on whitespace and commas
  const rules: string[] = [];
  let tokenStart = -1;
  for (let i = 0; i <= rest.length; i++) {
    const ch = i < rest.length ? (rest[i] ?? '') : ' ';
    const isSep = ch === ' ' || ch === '\t' || ch === ',';
    if (isSep) {
      if (tokenStart !== -1) {
        const token = rest.slice(tokenStart, i);
        if (token.length > 0) {
          rules.push(token);
        }
        tokenStart = -1;
      }
    } else if (tokenStart === -1) {
      tokenStart = i;
    }
  }

  return rules.length === 0 ? ['*'] : rules;
}

function parseCommentPragmas(commentText: string): ParsedCommentPragmas {
  const fmtKinds: FmtPragmaKind[] = [];
  let nodeIgnore = false;
  const noqaRules: string[] = [];

  const segments = commentText.split('#');
  for (const rawSegment of segments) {
    const segment = rawSegment.trim();
    if (segment.length === 0) {
      continue;
    }

    const fmtKind = normalizeFmtDirective(segment);
    if (fmtKind !== undefined) {
      fmtKinds.push(fmtKind);
      continue;
    }

    const lower = segment.toLowerCase();
    if (lower === 'prettier-ignore' || lower === 'ansible-lens-ignore') {
      nodeIgnore = true;
      continue;
    }

    const parsedNoqa = parseNoqaRules(segment);
    if (parsedNoqa !== undefined) {
      for (const r of parsedNoqa) {
        noqaRules.push(r);
      }
    }
  }

  return { fmtKinds, nodeIgnore, noqaRules };
}

function isOwnLineComment(lines: readonly string[], line: number): boolean {
  const lineText = lines[line];
  if (lineText === undefined) {
    return true;
  }
  return lineText.trimStart().startsWith('#');
}

function findNextTargetLine(
  lines: readonly string[],
  startLine: number,
  standaloneCommentLines: ReadonlySet<number>,
  fmtToggleLines: ReadonlySet<number>,
  skippedCommentLines?: number[],
): number | undefined {
  for (let k = startLine + 1; k < lines.length; k++) {
    const lineText = lines[k] ?? '';
    if (lineText.trim().length === 0) {
      continue;
    }
    if (standaloneCommentLines.has(k)) {
      if (fmtToggleLines.has(k)) {
        return undefined;
      }
      skippedCommentLines?.push(k);
      continue;
    }
    return k;
  }
  return undefined;
}

function doesNoqaSpecMatchRule(rawSpec: string, rawRuleId: string): boolean {
  const spec = rawSpec.toLowerCase();
  const ruleId = rawRuleId.toLowerCase();

  if (spec === '*') {
    return true;
  }
  if (spec === ruleId) {
    return true;
  }

  const aliases = LEGACY_RULE_ALIASES[spec];
  if (aliases !== undefined && aliases.includes(ruleId)) {
    return true;
  }

  if (!spec.includes('[')) {
    if (ruleId.startsWith(`${spec}[`) && ruleId.endsWith(']')) {
      return true;
    }
    const hyphenChildren = PARENT_HYPHEN_CHILDREN[spec];
    if (hyphenChildren !== undefined && hyphenChildren.includes(ruleId)) {
      return true;
    }
  }

  return false;
}

/**
 * Scans `text` and its CST-extracted `commentSpans` for formatter and linter suppression pragmas.
 *
 * Supports:
 * - `# fmt: off` .. `# fmt: on` and `# ansible-lens: fmt-off` .. `# ansible-lens: fmt-on`
 * - `# fmt: skip` (end-of-line suppresses the current line; standalone suppresses the next non-blank line)
 * - `# prettier-ignore` / `# ansible-lens-ignore` (suppresses the next non-blank line for CST nodes)
 * - `# noqa`, `# noqa: <rules...>`, `# noqa <rules...>` (end-of-line or own-line above target)
 * - Combined pragmas split on `#` (e.g., `# fmt: skip # noqa: fqcn`)
 *
 * @param text Full YAML document text.
 * @param commentSpans 0-indexed comment spans extracted from the document's YAML CST.
 * @returns Queryable suppression lookup object.
 */
export function scanFormattingSuppressions(
  text: string,
  commentSpans: readonly CommentSpan[],
): FormattingSuppressionInfo {
  const lines = splitTextLines(text);
  const sortedSpans = commentSpans
    .map((span, idx) => ({ span, idx, pragmas: parseCommentPragmas(span.text) }))
    .sort((a, b) => a.span.line - b.span.line || a.idx - b.idx);

  const standaloneCommentLines = new Set<number>();
  const fmtToggleLines = new Set<number>();

  for (const entry of sortedSpans) {
    const { line } = entry.span;
    if (line < 0) {
      continue;
    }
    if (isOwnLineComment(lines, line)) {
      standaloneCommentLines.add(line);
    }
    if (entry.pragmas.fmtKinds.some((k) => k === 'off' || k === 'on')) {
      fmtToggleLines.add(line);
    }
  }

  const fmtOffRanges: LineRange[] = [];
  const fmtSkippedLines = new Set<number>();
  const ignoredNodeLines = new Set<number>();
  const noqaByLine = new Map<number, Set<string>>();

  const addNoqaRule = (targetLine: number, rule: string): void => {
    let set = noqaByLine.get(targetLine);
    if (set === undefined) {
      set = new Set<string>();
      noqaByLine.set(targetLine, set);
    }
    set.add(rule);
  };

  let activeFmtOffStart: number | undefined;

  for (const entry of sortedSpans) {
    const { line } = entry.span;
    if (line < 0) {
      continue;
    }

    const ownLine = isOwnLineComment(lines, line);
    const { fmtKinds, nodeIgnore, noqaRules } = entry.pragmas;

    for (const kind of fmtKinds) {
      if (kind === 'off') {
        if (activeFmtOffStart === undefined) {
          activeFmtOffStart = line;
        }
      } else if (kind === 'on') {
        if (activeFmtOffStart !== undefined) {
          fmtOffRanges.push({ startLine: activeFmtOffStart, endLine: line });
          activeFmtOffStart = undefined;
        }
      } else if (kind === 'skip') {
        if (!ownLine) {
          fmtSkippedLines.add(line);
        } else {
          const intermediateComments: number[] = [];
          const targetLine = findNextTargetLine(
            lines,
            line,
            standaloneCommentLines,
            fmtToggleLines,
            intermediateComments,
          );
          if (targetLine !== undefined) {
            for (const cLine of intermediateComments) {
              fmtSkippedLines.add(cLine);
            }
            fmtSkippedLines.add(targetLine);
          }
        }
      }
    }

    if (nodeIgnore) {
      if (!ownLine) {
        ignoredNodeLines.add(line);
      } else {
        const targetLine = findNextTargetLine(lines, line, standaloneCommentLines, fmtToggleLines);
        if (targetLine !== undefined) {
          ignoredNodeLines.add(targetLine);
        }
      }
    }

    if (noqaRules.length > 0) {
      const targetLine = !ownLine
        ? line
        : findNextTargetLine(lines, line, standaloneCommentLines, fmtToggleLines);
      if (targetLine !== undefined) {
        for (const rule of noqaRules) {
          addNoqaRule(targetLine, rule);
        }
      }
    }
  }

  if (activeFmtOffStart !== undefined) {
    const eofLine = lines.length > 0 ? lines.length - 1 : activeFmtOffStart;
    fmtOffRanges.push({
      startLine: activeFmtOffStart,
      endLine: Math.max(activeFmtOffStart, eofLine),
    });
  }

  return {
    isLineFmtSuppressed(line: number): boolean {
      if (line < 0) {
        return false;
      }
      if (fmtSkippedLines.has(line)) {
        return true;
      }
      for (const range of fmtOffRanges) {
        if (line >= range.startLine && line <= range.endLine) {
          return true;
        }
      }
      return false;
    },

    isNodeIgnoredAtLine(line: number): boolean {
      if (line < 0) {
        return false;
      }
      return ignoredNodeLines.has(line);
    },

    isRuleNoqaSuppressed(line: number, ruleId: string): boolean {
      if (line < 0) {
        return false;
      }
      const specs = noqaByLine.get(line);
      if (specs === undefined) {
        return false;
      }
      for (const spec of specs) {
        if (doesNoqaSpecMatchRule(spec, ruleId)) {
          return true;
        }
      }
      return false;
    },
  };
}
