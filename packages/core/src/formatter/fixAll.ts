import type { CST } from 'yaml';
import type {
  AnsibleDocumentAst,
  AnsibleDocumentKind,
  FixAllOptions,
  FixAllResult,
  FormatSkipReason,
  FormatterOptions,
  IMetadataRegistry,
  LintDiagnostic,
  LintOptions,
  LintRuleId,
  QuickFixAction,
  SourceRange,
  TaskNode,
  TextEditSpec,
} from '../contracts/types.js';
import { isPathExcludedByConfig, resolveFormatterOptions } from '../config/projectConfig.js';
import { lintAnsibleDocument } from '../linter/index.js';
import {
  detectAnsibleDocument,
  parseAnsibleDocument,
  parseYamlCstReadOnly,
} from '../parser/index.js';
import { formatAnsibleDocument } from './cstFormatter.js';
import { applyTextEdits, computeMinimalTextEdits } from './minimalDiff.js';
import {
  doesRuleSpecMatch,
  extractCommentSpansFromText,
  scanFormattingSuppressions,
  type FormattingSuppressionInfo,
} from './suppression.js';

/**
 * Strict allowlist of semantics-preserving lint rules eligible for automatic `source.fixAll`
 * application when accompanied by a Quick-Fix carrying `safety: 'safe'`.
 */
export const SAFE_AUTOFIX_RULE_IDS: ReadonlySet<LintRuleId> = new Set([
  'fqcn',
  'no-free-form',
  'jinja[spacing]',
  'yaml-truthy',
  'key-order',
  'name[casing]',
  'no-jinja-when',
]);

const DEFERRED_TO_FORMATTER_RULES: ReadonlySet<LintRuleId> = new Set([
  'key-order',
  'jinja[spacing]',
  'yaml-truthy',
]);

const TRUTHY_CANDIDATE_PATTERN = /\b(?:yes|no|on|off|true|false)\b/i;

interface LineScope {
  readonly startLine: number;
  readonly endLine: number;
}

interface CandidateFixEntry {
  readonly ruleId: LintRuleId;
  readonly edits: readonly TextEditSpec[];
  readonly startOffset: number;
  readonly endOffset: number;
}

function skippedResult(text: string, skippedReason: FormatSkipReason): FixAllResult {
  return {
    formattedText: text,
    edits: [],
    changed: false,
    appliedRules: [],
    passes: 0,
    skippedReason,
  };
}

function rollbackResult(text: string): FixAllResult {
  return {
    formattedText: text,
    edits: [],
    changed: false,
    appliedRules: [],
    passes: 0,
  };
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

function inspectTokenArrayForErrors(arr: readonly CST.Token[] | undefined): boolean {
  if (arr === undefined) {
    return false;
  }
  for (let i = 0; i < arr.length; i++) {
    const st = arr[i]!;
    if (st.type === 'error' || st.type === 'flow-error-end') {
      return true;
    }
  }
  return false;
}

/**
 * Mirrors `cstFormatter.ts` CST error & unquoted Jinja (`msg: {{ x }}`) syntax checks
 * over the read-only YAML CST cache without mutating CST tokens.
 */
function hasCstSyntaxError(text: string): boolean {
  try {
    const bundle = parseYamlCstReadOnly(text);
    if (bundle.hasDocErrors || bundle.streamErrors.length > 0) {
      return true;
    }

    const stack: CST.Token[] = [...bundle.cstTokens];
    while (stack.length > 0) {
      const tok = stack.pop();
      if (tok === undefined) {
        continue;
      }
      switch (tok.type) {
        case 'error':
        case 'flow-error-end':
          return true;
        case 'document':
          if (inspectTokenArrayForErrors(tok.start) || inspectTokenArrayForErrors(tok.end)) {
            return true;
          }
          if (tok.value !== undefined) {
            stack.push(tok.value);
          }
          break;
        case 'doc-end':
        case 'scalar':
        case 'single-quoted-scalar':
        case 'double-quoted-scalar':
        case 'alias':
          if (inspectTokenArrayForErrors(tok.end)) {
            return true;
          }
          break;
        case 'block-scalar':
          if (inspectTokenArrayForErrors(tok.props)) {
            return true;
          }
          break;
        case 'block-map':
        case 'block-seq':
          for (let i = 0; i < tok.items.length; i++) {
            const item = tok.items[i]!;
            if (inspectTokenArrayForErrors(item.start)) {
              return true;
            }
            if ('sep' in item && inspectTokenArrayForErrors(item.sep)) {
              return true;
            }
            if ('key' in item && item.key !== undefined && item.key !== null) {
              stack.push(item.key);
            }
            if (item.value !== undefined && item.value !== null) {
              stack.push(item.value);
            }
          }
          break;
        case 'flow-collection': {
          const isFlowMap = tok.start.source === '{';
          if (inspectTokenArrayForErrors(tok.end)) {
            return true;
          }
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
              return true;
            }
            if (inspectTokenArrayForErrors(item.start) || inspectTokenArrayForErrors(item.sep)) {
              return true;
            }
            if (item.key !== undefined && item.key !== null) {
              stack.push(item.key);
            }
            if (item.value !== undefined && item.value !== null) {
              stack.push(item.value);
            }
          }
          break;
        }
        default:
          break;
      }
    }

    return false;
  } catch (err) {
    void err;
    return true;
  }
}

function getInclusiveLineBounds(range: SourceRange): LineScope {
  const startLine = range.start.line;
  let endLine = range.end.line;
  if (range.end.offset > range.start.offset && range.end.column === 0 && endLine > startLine) {
    endLine -= 1;
  }
  return { startLine, endLine: Math.max(startLine, endLine) };
}

function collectDocumentScopes(ast: AnsibleDocumentAst): {
  readonly taskScopes: readonly LineScope[];
  readonly playScopes: readonly LineScope[];
} {
  const taskScopes: LineScope[] = [];
  const seenTaskOffsets = new Set<number>();

  const pushTask = (task: TaskNode): void => {
    if (seenTaskOffsets.has(task.range.start.offset)) {
      return;
    }
    seenTaskOffsets.add(task.range.start.offset);
    taskScopes.push(getInclusiveLineBounds(task.range));
  };

  for (const task of ast.tasks) {
    pushTask(task);
  }
  for (const handler of ast.handlers) {
    pushTask(handler);
  }

  const playScopes: LineScope[] = [];
  for (const play of ast.plays) {
    playScopes.push(getInclusiveLineBounds(play.range));
    for (const task of play.preTasks) {
      pushTask(task);
    }
    for (const task of play.tasks) {
      pushTask(task);
    }
    for (const task of play.postTasks) {
      pushTask(task);
    }
    for (const handler of play.handlers) {
      pushTask(handler);
    }
  }

  return { taskScopes, playScopes };
}

function collectIgnoredNodeScopes(
  text: string,
  suppressions: FormattingSuppressionInfo,
): readonly LineScope[] {
  const scopes: LineScope[] = [];
  try {
    const bundle = parseYamlCstReadOnly(text);
    const index = bundle.offsetIndex;

    const getLastOffset = (tok: CST.Token | null | undefined): number => {
      if (tok === null || tok === undefined) {
        return -1;
      }
      const stack: CST.Token[] = [tok];
      let maxOffset = -1;
      while (stack.length > 0) {
        const cur = stack.pop();
        if (cur === undefined) {
          continue;
        }
        if ('offset' in cur && typeof cur.offset === 'number' && cur.offset >= 0) {
          const srcLen = 'source' in cur && typeof cur.source === 'string' ? cur.source.length : 0;
          maxOffset = Math.max(maxOffset, cur.offset + Math.max(0, srcLen - 1));
        }
        if ('items' in cur && Array.isArray(cur.items)) {
          for (const item of cur.items) {
            if ('start' in item && Array.isArray(item.start)) {
              for (const st of item.start) {
                if (st.type !== 'space' && st.type !== 'newline' && st.offset >= 0) {
                  maxOffset = Math.max(maxOffset, st.offset);
                }
              }
            }
            if ('key' in item && item.key) {
              stack.push(item.key);
            }
            if ('value' in item && item.value) {
              stack.push(item.value);
            }
          }
        }
        if ('props' in cur && Array.isArray(cur.props)) {
          for (const p of cur.props) {
            if (p.offset >= 0) {
              maxOffset = Math.max(maxOffset, p.offset);
            }
          }
        }
        if ('end' in cur && Array.isArray(cur.end)) {
          for (const e of cur.end) {
            if (e.type !== 'space' && e.type !== 'newline' && e.offset >= 0) {
              maxOffset = Math.max(maxOffset, e.offset);
            }
          }
        }
      }
      return maxOffset;
    };

    const visit = (tok: CST.Token | null | undefined): void => {
      if (tok === null || tok === undefined) {
        return;
      }
      if (tok.type === 'document') {
        visit(tok.value);
        return;
      }
      if (tok.type === 'block-map') {
        for (const item of tok.items) {
          if ('key' in item && item.key !== undefined && item.key !== null) {
            const keyOffset =
              'offset' in item.key && typeof item.key.offset === 'number' ? item.key.offset : -1;
            if (keyOffset >= 0) {
              const startLine = index.positionAt(keyOffset).line;
              if (suppressions.isNodeIgnoredAtLine(startLine)) {
                const lastOffset = Math.max(keyOffset, getLastOffset(item.value));
                const endLine = Math.max(startLine, index.positionAt(lastOffset).line);
                scopes.push({ startLine, endLine });
              }
            }
          }
          visit(item.value);
        }
        return;
      }
      if (tok.type === 'block-seq') {
        for (const item of tok.items) {
          const dashTok = item.start.find((t) => t.type === 'seq-item-ind');
          if (dashTok !== undefined && dashTok.offset >= 0) {
            const startLine = index.positionAt(dashTok.offset).line;
            if (suppressions.isNodeIgnoredAtLine(startLine)) {
              const lastOffset = Math.max(dashTok.offset, getLastOffset(item.value));
              const endLine = Math.max(startLine, index.positionAt(lastOffset).line);
              scopes.push({ startLine, endLine });
            }
          }
          visit(item.value);
        }
      }
    };

    for (const tok of bundle.cstTokens) {
      visit(tok);
    }
  } catch (err) {
    void err;
  }
  return scopes;
}

function isRangeSuppressed(
  diag: LintDiagnostic,
  edits: readonly TextEditSpec[],
  suppressions: FormattingSuppressionInfo,
  taskScopes: readonly LineScope[],
  playScopes: readonly LineScope[],
  ignoredSeqScopes: readonly LineScope[],
): boolean {
  const diagBounds = getInclusiveLineBounds(diag.range);
  for (let line = diagBounds.startLine; line <= diagBounds.endLine; line++) {
    if (
      suppressions.isLineFmtSuppressed(line) ||
      suppressions.isNodeIgnoredAtLine(line) ||
      suppressions.isRuleNoqaSuppressed(line, diag.ruleId)
    ) {
      return true;
    }
  }

  for (const edit of edits) {
    const editBounds = getInclusiveLineBounds(edit.range);
    for (let line = editBounds.startLine; line <= editBounds.endLine; line++) {
      if (
        suppressions.isLineFmtSuppressed(line) ||
        suppressions.isNodeIgnoredAtLine(line) ||
        suppressions.isRuleNoqaSuppressed(line, diag.ruleId)
      ) {
        return true;
      }
    }
  }

  for (const taskScope of taskScopes) {
    if (diagBounds.startLine >= taskScope.startLine && diagBounds.startLine <= taskScope.endLine) {
      if (
        suppressions.isNodeIgnoredAtLine(taskScope.startLine) ||
        suppressions.isRuleNoqaSuppressed(taskScope.startLine, diag.ruleId)
      ) {
        return true;
      }
    }
  }

  for (const playScope of playScopes) {
    if (
      diagBounds.startLine >= playScope.startLine &&
      diagBounds.startLine <= playScope.endLine &&
      suppressions.isNodeIgnoredAtLine(playScope.startLine)
    ) {
      return true;
    }
  }

  for (const seqScope of ignoredSeqScopes) {
    if (diagBounds.startLine >= seqScope.startLine && diagBounds.startLine <= seqScope.endLine) {
      return true;
    }
  }

  return false;
}

function selectStrictSafeQuickFix(diag: LintDiagnostic): QuickFixAction | undefined {
  if (!SAFE_AUTOFIX_RULE_IDS.has(diag.ruleId)) {
    return undefined;
  }
  const preferredSafe = diag.quickFixes.find(
    (q) =>
      q.safety === 'safe' &&
      q.isPreferred === true &&
      SAFE_AUTOFIX_RULE_IDS.has(q.ruleId) &&
      q.edits.length > 0,
  );
  if (preferredSafe !== undefined) {
    return preferredSafe;
  }
  return diag.quickFixes.find(
    (q) => q.safety === 'safe' && SAFE_AUTOFIX_RULE_IDS.has(q.ruleId) && q.edits.length > 0,
  );
}

function editsConflict(a: TextEditSpec, b: TextEditSpec): boolean {
  const s1 = a.range.start.offset;
  const e1 = Math.max(s1, a.range.end.offset);
  const s2 = b.range.start.offset;
  const e2 = Math.max(s2, b.range.end.offset);

  if (s1 === s2) {
    return true;
  }
  if (s1 < s2) {
    return e1 > s2;
  }
  return e2 > s1;
}

function hasValidOffsets(edits: readonly TextEditSpec[], textLength: number): boolean {
  for (const edit of edits) {
    const start = edit.range.start.offset;
    const end = edit.range.end.offset;
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end < start ||
      end > textLength
    ) {
      return false;
    }
  }
  return true;
}

function isEffectiveChange(edits: readonly TextEditSpec[], currentText: string): boolean {
  for (const edit of edits) {
    const slice = currentText.slice(edit.range.start.offset, edit.range.end.offset);
    if (slice !== edit.newText) {
      return true;
    }
  }
  return false;
}

function sortAndValidateInternalEdits(
  edits: readonly TextEditSpec[],
): readonly TextEditSpec[] | undefined {
  const sorted = [...edits].sort(
    (a, b) =>
      a.range.start.offset - b.range.start.offset || a.range.end.offset - b.range.end.offset,
  );
  for (let i = 1; i < sorted.length; i++) {
    if (editsConflict(sorted[i - 1]!, sorted[i]!)) {
      return undefined;
    }
  }
  return sorted;
}

function createRuleWritabilityChecker(
  options: FixAllOptions | undefined,
  resolvedFmt: FormatterOptions,
): (ruleId: LintRuleId) => boolean {
  const projectConfig =
    options?.formatterOptions?.projectConfig ?? options?.lintOptions?.projectConfig;
  const writeList = projectConfig?.ansibleLint?.writeList ?? [];
  const writeExcludeList = projectConfig?.ansibleLint?.writeExcludeList ?? [];
  const skipList = projectConfig?.ansibleLint?.skipList ?? [];
  const ruleOverrides = options?.lintOptions?.ruleOverrides;

  const normalizedWriteSpecs = writeList.map((s) => s.trim()).filter((s) => s.length > 0);
  const normalizedWriteLower = normalizedWriteSpecs.map((s) => s.toLowerCase());
  const writeListHasNone = normalizedWriteLower.includes('none');
  const writeListHasAll = normalizedWriteLower.includes('all');

  const normalizedWriteExcludeSpecs = writeExcludeList
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const normalizedSkipSpecs = skipList.map((s) => s.trim()).filter((s) => s.length > 0);

  return (ruleId: LintRuleId): boolean => {
    if (!SAFE_AUTOFIX_RULE_IDS.has(ruleId)) {
      return false;
    }
    if (writeListHasNone) {
      return false;
    }
    if (normalizedWriteExcludeSpecs.some((spec) => doesRuleSpecMatch(spec, ruleId))) {
      return false;
    }
    if (
      normalizedWriteSpecs.length > 0 &&
      !writeListHasAll &&
      !normalizedWriteSpecs.some((spec) => doesRuleSpecMatch(spec, ruleId))
    ) {
      return false;
    }

    if (ruleOverrides !== undefined) {
      if (ruleOverrides[ruleId] === 'off') {
        return false;
      }
      for (const [spec, severity] of Object.entries(ruleOverrides)) {
        if (severity === 'off' && doesRuleSpecMatch(spec.trim(), ruleId)) {
          return false;
        }
      }
    }

    if (ruleId === 'yaml-truthy') {
      return resolvedFmt.truthy !== false;
    }
    if (ruleId === 'jinja[spacing]') {
      return resolvedFmt.jinjaSpacing !== false;
    }
    if (ruleId === 'key-order') {
      return resolvedFmt.keyOrder !== false;
    }

    if (normalizedSkipSpecs.some((spec) => doesRuleSpecMatch(spec, ruleId))) {
      return false;
    }

    return true;
  };
}

/**
 * Applies strictly safe, deterministic multi-pass auto-fixes (`SAFE_AUTOFIX_RULE_IDS` with
 * `safety: 'safe'` + optional semantics-preserving CST formatting) to an Ansible YAML document.
 *
 * Honors `.ansible-lint` `write_list` / `write_exclude_list` / `exclude_paths` / `skip_list`,
 * `.yamllint` formatting overrides, Smart Hybrid Activation, and inline/block suppression pragmas
 * (`# fmt: off/on/skip`, `# prettier-ignore`, `# ansible-lens-ignore`, `# noqa`).
 *
 * Unsafe fixes (e.g. `hardcoded-secret`, `package-latest`, `risky-file-permissions`,
 * `no-changed-when`, `var-naming[no-role-prefix]`, `name-missing`, `unknown-module`) are never
 * applied. Comment counts and YAML syntax validity are verified before returning minimal line diffs.
 */
export function applySafeAutoFixes(
  uri: string,
  text: string,
  registry: IMetadataRegistry,
  options?: FixAllOptions,
): FixAllResult {
  if (options?.formatterOptions?.enabled === false) {
    return skippedResult(text, 'disabled');
  }
  if (text.trim().length === 0) {
    return skippedResult(text, 'empty');
  }

  const forcedKind = options?.formatterOptions?.forcedKind;
  if (uri.toLowerCase().endsWith('.j2') || forcedKind === 'template') {
    return skippedResult(text, 'template');
  }

  const projectConfig =
    options?.formatterOptions?.projectConfig ?? options?.lintOptions?.projectConfig;
  if (projectConfig !== undefined && isPathExcludedByConfig(uri, projectConfig)) {
    return skippedResult(text, 'excluded');
  }

  const hasExplicitAnsibleKind = forcedKind !== undefined && forcedKind !== 'unknown';
  const heuristic = detectAnsibleDocument(
    uri,
    text,
    options?.formatterOptions?.hasWorkspaceAnsibleCfg ?? false,
  );
  const effectiveKind: AnsibleDocumentKind = forcedKind ?? heuristic.kind;

  if (effectiveKind === 'template') {
    return skippedResult(text, 'template');
  }
  if (!heuristic.isAnsible && !hasExplicitAnsibleKind) {
    return skippedResult(text, 'non-ansible');
  }

  const parseKind: AnsibleDocumentKind | undefined =
    effectiveKind === 'unknown' ? undefined : effectiveKind;
  const initialAst = parseAnsibleDocument(uri, text, parseKind);
  if (initialAst.syntaxErrors.length > 0 || hasCstSyntaxError(text)) {
    return skippedResult(text, 'syntax-error');
  }

  const initialCommentCount = extractCommentSpansFromText(text).length;
  const resolvedFmt = resolveFormatterOptions(projectConfig, options?.formatterOptions);
  const isRuleWritable = createRuleWritabilityChecker(options, resolvedFmt);

  const allowYamlTruthy = isRuleWritable('yaml-truthy');
  const allowJinjaSpacing = isRuleWritable('jinja[spacing]');
  const allowKeyOrder = isRuleWritable('key-order');

  const effectiveFmtOptions: FormatterOptions = {
    ...resolvedFmt,
    ...(allowYamlTruthy ? {} : { truthy: false }),
    ...(allowJinjaSpacing ? {} : { jinjaSpacing: false }),
    ...(allowKeyOrder ? {} : { keyOrder: false }),
  };

  const safeLintOptions: LintOptions = {
    ...(options?.lintOptions?.knownVariables !== undefined
      ? { knownVariables: options.lintOptions.knownVariables }
      : {}),
    ...(options?.lintOptions?.extraVars !== undefined
      ? { extraVars: options.lintOptions.extraVars }
      : {}),
    profile: 'production',
    ...(options?.lintOptions?.ruleOverrides !== undefined
      ? { ruleOverrides: options.lintOptions.ruleOverrides }
      : {}),
    ...(options?.lintOptions?.lineLength !== undefined
      ? { lineLength: options.lintOptions.lineLength }
      : {}),
    ...(projectConfig !== undefined ? { projectConfig } : {}),
  };

  const rawMaxPasses = options?.maxPasses ?? 5;
  const maxPasses = Number.isFinite(rawMaxPasses) ? Math.max(1, Math.floor(rawMaxPasses)) : 5;
  const includeFormatting = options?.includeFormatting !== false;

  let currentText = text;
  const appliedRuleSet = new Set<LintRuleId>();
  let passesExecuted = 0;

  for (let pass = 0; pass < maxPasses; pass++) {
    let passChanged = false;

    // Step A: Safe semantic Quick-Fixes from lintAnsibleDocument
    const ast = pass === 0 ? initialAst : parseAnsibleDocument(uri, currentText, parseKind);
    if (pass > 0 && (ast.syntaxErrors.length > 0 || hasCstSyntaxError(currentText))) {
      return rollbackResult(text);
    }

    const diagnostics = lintAnsibleDocument(ast, registry, safeLintOptions);
    const commentSpans = extractCommentSpansFromText(currentText);
    const suppressions = scanFormattingSuppressions(currentText, commentSpans);
    const { taskScopes, playScopes } = collectDocumentScopes(ast);
    const hasIgnoreComment = commentSpans.some((c) => {
      const lower = c.text.toLowerCase();
      return lower.includes('prettier-ignore') || lower.includes('ansible-lens-ignore');
    });
    const ignoredSeqScopes = hasIgnoreComment
      ? collectIgnoredNodeScopes(currentText, suppressions)
      : [];

    const candidates: CandidateFixEntry[] = [];
    for (const diag of diagnostics) {
      if (!SAFE_AUTOFIX_RULE_IDS.has(diag.ruleId) || !isRuleWritable(diag.ruleId)) {
        continue;
      }
      if (includeFormatting && DEFERRED_TO_FORMATTER_RULES.has(diag.ruleId)) {
        continue;
      }

      const safeFix = selectStrictSafeQuickFix(diag);
      if (safeFix === undefined) {
        continue;
      }
      if (!hasValidOffsets(safeFix.edits, currentText.length)) {
        continue;
      }
      if (!isEffectiveChange(safeFix.edits, currentText)) {
        continue;
      }
      if (
        isRangeSuppressed(
          diag,
          safeFix.edits,
          suppressions,
          taskScopes,
          playScopes,
          ignoredSeqScopes,
        )
      ) {
        continue;
      }

      const sortedInternal = sortAndValidateInternalEdits(safeFix.edits);
      if (sortedInternal === undefined || sortedInternal.length === 0) {
        continue;
      }

      const startOffset = sortedInternal[0]!.range.start.offset;
      const endOffset = sortedInternal[sortedInternal.length - 1]!.range.end.offset;
      candidates.push({
        ruleId: diag.ruleId,
        edits: sortedInternal,
        startOffset,
        endOffset,
      });
    }

    candidates.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset);

    const acceptedEdits: TextEditSpec[] = [];
    const acceptedRules: LintRuleId[] = [];
    for (const candidate of candidates) {
      let overlaps = false;
      for (const candidateEdit of candidate.edits) {
        for (const existing of acceptedEdits) {
          if (editsConflict(candidateEdit, existing)) {
            overlaps = true;
            break;
          }
        }
        if (overlaps) {
          break;
        }
      }
      if (!overlaps) {
        acceptedEdits.push(...candidate.edits);
        acceptedRules.push(candidate.ruleId);
      }
    }

    if (acceptedEdits.length > 0) {
      const nextText = applyTextEdits(currentText, acceptedEdits);
      if (nextText !== currentText) {
        currentText = nextText;
        for (const ruleId of acceptedRules) {
          appliedRuleSet.add(ruleId);
        }
        passChanged = true;
      }
    }

    // Step B: Semantics-preserving CST formatting (handles key-order, jinja[spacing], yaml[truthy], layout)
    if (includeFormatting) {
      const beforeStepB = currentText;
      const fmtRes = formatAnsibleDocument(uri, beforeStepB, effectiveFmtOptions);
      if (fmtRes.skippedReason === 'syntax-error') {
        return rollbackResult(text);
      }
      if (fmtRes.changed) {
        currentText = fmtRes.formattedText;
        passChanged = true;

        if (
          allowYamlTruthy &&
          effectiveFmtOptions.truthy !== false &&
          TRUTHY_CANDIDATE_PATTERN.test(beforeStepB)
        ) {
          const withoutTruthy = formatAnsibleDocument(uri, beforeStepB, {
            ...effectiveFmtOptions,
            truthy: false,
          });
          if (withoutTruthy.formattedText !== fmtRes.formattedText) {
            appliedRuleSet.add('yaml-truthy');
          }
        }

        if (
          allowJinjaSpacing &&
          effectiveFmtOptions.jinjaSpacing !== false &&
          beforeStepB.includes('{')
        ) {
          const withoutJinja = formatAnsibleDocument(uri, beforeStepB, {
            ...effectiveFmtOptions,
            jinjaSpacing: false,
          });
          if (withoutJinja.formattedText !== fmtRes.formattedText) {
            appliedRuleSet.add('jinja[spacing]');
          }
        }

        if (allowKeyOrder && effectiveFmtOptions.keyOrder !== false) {
          const withoutKeyOrder = formatAnsibleDocument(uri, beforeStepB, {
            ...effectiveFmtOptions,
            keyOrder: false,
          });
          if (withoutKeyOrder.formattedText !== fmtRes.formattedText) {
            appliedRuleSet.add('key-order');
          }
        }
      }
    }

    passesExecuted += 1;
    if (!passChanged) {
      break;
    }
  }

  // Post-loop safety invariants: preserve all comments and ensure zero introduced syntax errors
  if (currentText !== text) {
    const finalCommentCount = extractCommentSpansFromText(currentText).length;
    if (finalCommentCount < initialCommentCount) {
      return rollbackResult(text);
    }
    const finalAst = parseAnsibleDocument(uri, currentText, parseKind);
    if (finalAst.syntaxErrors.length > 0 || hasCstSyntaxError(currentText)) {
      return rollbackResult(text);
    }
  }

  const edits = computeMinimalTextEdits(text, currentText);
  return {
    formattedText: currentText,
    edits,
    changed: edits.length > 0,
    appliedRules: Array.from(appliedRuleSet),
    passes: passesExecuted,
  };
}
