import { CST, Parser } from 'yaml';
import type {
  AnsibleDocumentAst,
  AnsibleDocumentKind,
  IMetadataRegistry,
  LintDiagnostic,
  LintOptions,
  LintRuleId,
  LintSeverity,
  QuickFixAction,
  SourceRange,
  TextEditSpec,
} from '../contracts/types.js';
import { isPathExcludedByConfig } from '../config/projectConfig.js';
import { formatJinjaSpacingInScalar } from '../formatter/jinjaSpacing.js';
import { reorderAnsibleBlockMapItems } from '../formatter/keyOrder.js';
import { computeMinimalTextEdits } from '../formatter/minimalDiff.js';
import {
  doesRuleSpecMatch,
  scanFormattingSuppressions,
  type CommentSpan,
  type FormattingSuppressionInfo,
} from '../formatter/suppression.js';
import { parseYamlCstReadOnly } from '../parser/cstCache.js';
import { isOpaqueAnsibleTag } from '../parser/customTags.js';
import { detectAnsibleDocument } from '../parser/heuristics.js';
import type { OffsetIndex } from '../parser/sourceMap.js';

type BlockMapItem = CST.BlockMap['items'][number];
type BlockMapKeyedItem = Extract<BlockMapItem, { sep: CST.SourceToken[] }>;
type BlockSeqItem = CST.BlockSequence['items'][number];
type FlowScalarToken = Exclude<CST.FlowScalar, { type: 'alias' }>;

const VARIABLE_OR_INVENTORY_KINDS: ReadonlySet<AnsibleDocumentKind> = new Set([
  'role-vars',
  'role-defaults',
  'group-vars',
  'host-vars',
  'inventory',
  'vars-files',
  'include-vars',
]);

const PLAY_DISCRIMINATOR_KEYS: ReadonlySet<string> = new Set([
  'hosts',
  'tasks',
  'pre_tasks',
  'post_tasks',
  'roles',
  'handlers',
  'import_playbook',
  'gather_facts',
]);

const PLAY_TASK_LIST_KEYS: ReadonlySet<string> = new Set([
  'pre_tasks',
  'tasks',
  'post_tasks',
  'handlers',
]);

const BLOCK_TASK_LIST_KEYS: ReadonlySet<string> = new Set(['block', 'rescue', 'always']);

const TASK_META_KEYWORDS: ReadonlySet<string> = new Set([
  'name',
  'when',
  'changed_when',
  'failed_when',
  'until',
  'retries',
  'delay',
  'notify',
  'listen',
  'vars',
  'tags',
  'become',
  'become_user',
  'become_method',
  'become_flags',
  'become_exe',
  'no_log',
  'register',
  'loop',
  'loop_control',
  'delegate_to',
  'delegate_facts',
  'run_once',
  'check_mode',
  'diff',
  'environment',
  'ignore_errors',
  'ignore_unreachable',
  'any_errors_fatal',
  'throttle',
  'timeout',
  'args',
  'block',
  'rescue',
  'always',
  'collections',
  'module_defaults',
  'debugger',
  'action',
  'local_action',
  'connection',
  'remote_user',
  'port',
  'async',
  'poll',
]);

const PURE_FREE_FORM_SHORT_MODULES: ReadonlySet<string> = new Set([
  'meta',
  'include_tasks',
  'import_tasks',
  'include_playbook',
  'import_playbook',
  'include_vars',
  'raw',
  'script',
  'add_host',
  'group_by',
  'include',
]);

const COMMAND_SHELL_MODULES: ReadonlySet<string> = new Set([
  'command',
  'shell',
  'ansible.builtin.command',
  'ansible.builtin.shell',
  'ansible.legacy.command',
  'ansible.legacy.shell',
]);

const COMMAND_KWARG_KEYS: ReadonlySet<string> = new Set([
  'chdir',
  'creates',
  'removes',
  'executable',
  'stdin',
  'stdin_add_newline',
  'strip_empty_ends',
  'argv',
  'cmd',
]);

const DEFAULT_FQCN_MAP: Readonly<Record<string, string>> = {
  apt: 'ansible.builtin.apt',
  apt_key: 'ansible.builtin.apt_key',
  apt_repository: 'ansible.builtin.apt_repository',
  assemble: 'ansible.builtin.assemble',
  assert: 'ansible.builtin.assert',
  async_status: 'ansible.builtin.async_status',
  blockinfile: 'ansible.builtin.blockinfile',
  command: 'ansible.builtin.command',
  copy: 'ansible.builtin.copy',
  cron: 'ansible.builtin.cron',
  debconf: 'ansible.builtin.debconf',
  debug: 'ansible.builtin.debug',
  dnf: 'ansible.builtin.dnf',
  dpkg_selections: 'ansible.builtin.dpkg_selections',
  expect: 'ansible.builtin.expect',
  fail: 'ansible.builtin.fail',
  fetch: 'ansible.builtin.fetch',
  file: 'ansible.builtin.file',
  find: 'ansible.builtin.find',
  gather_facts: 'ansible.builtin.gather_facts',
  get_url: 'ansible.builtin.get_url',
  getent: 'ansible.builtin.getent',
  git: 'ansible.builtin.git',
  group: 'ansible.builtin.group',
  hostname: 'ansible.builtin.hostname',
  import_playbook: 'ansible.builtin.import_playbook',
  import_role: 'ansible.builtin.import_role',
  import_tasks: 'ansible.builtin.import_tasks',
  include_role: 'ansible.builtin.include_role',
  include_tasks: 'ansible.builtin.include_tasks',
  include_vars: 'ansible.builtin.include_vars',
  iptables: 'ansible.builtin.iptables',
  known_hosts: 'ansible.builtin.known_hosts',
  lineinfile: 'ansible.builtin.lineinfile',
  meta: 'ansible.builtin.meta',
  package: 'ansible.builtin.package',
  package_facts: 'ansible.builtin.package_facts',
  pause: 'ansible.builtin.pause',
  ping: 'ansible.builtin.ping',
  pip: 'ansible.builtin.pip',
  raw: 'ansible.builtin.raw',
  reboot: 'ansible.builtin.reboot',
  replace: 'ansible.builtin.replace',
  rpm_key: 'ansible.builtin.rpm_key',
  script: 'ansible.builtin.script',
  service: 'ansible.builtin.service',
  service_facts: 'ansible.builtin.service_facts',
  set_fact: 'ansible.builtin.set_fact',
  set_stats: 'ansible.builtin.set_stats',
  setup: 'ansible.builtin.setup',
  shell: 'ansible.builtin.shell',
  slurp: 'ansible.builtin.slurp',
  stat: 'ansible.builtin.stat',
  subversion: 'ansible.builtin.subversion',
  systemd: 'ansible.builtin.systemd',
  systemd_service: 'ansible.builtin.systemd_service',
  sysvinit: 'ansible.builtin.sysvinit',
  tempfile: 'ansible.builtin.tempfile',
  template: 'ansible.builtin.template',
  unarchive: 'ansible.builtin.unarchive',
  uri: 'ansible.builtin.uri',
  user: 'ansible.builtin.user',
  validate_argument_spec: 'ansible.builtin.validate_argument_spec',
  wait_for: 'ansible.builtin.wait_for',
  wait_for_connection: 'ansible.builtin.wait_for_connection',
  yum: 'ansible.builtin.yum',
  yum_repository: 'ansible.builtin.yum_repository',
};

const MINIMAL_PROFILE_RULES: ReadonlySet<LintRuleId> = new Set([
  'yaml-syntax',
  'unknown-module',
  'unknown-param',
  'missing-required-param',
  'invalid-choice',
  'param-type-mismatch',
  'duplicate-keys',
]);

const NUMERIC_YAML_PATTERN =
  /^[+-]?(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?|\.[0-9_]+(?:[eE][+-]?[0-9_]+)?)$/;

const INF_NAN_YAML_PATTERN = /^[+-]?\.(?:inf|nan)$/i;

const BOOL_NULL_YAML_PATTERN = /^(?:true|false|yes|no|on|off|y|n|null|~)$/i;

const SPECIAL_LEADING_CHARS = new Set([
  '{',
  '}',
  '[',
  ']',
  ',',
  '&',
  '*',
  '!',
  '|',
  '>',
  "'",
  '"',
  '%',
  '@',
  '`',
  '?',
]);

const NO_SUPPRESSIONS: FormattingSuppressionInfo = {
  isLineFmtSuppressed: () => false,
  isNodeIgnoredAtLine: () => false,
  isRuleNoqaSuppressed: () => false,
};

interface DiagnosticRecord {
  diagnostic: LintDiagnostic;
  readonly headerLine: number | undefined;
  readonly keyOrderScope?: 'play' | 'task';
}

interface KeyOrderViolationRef {
  readonly seqItem: BlockSeqItem;
  readonly mapNode: CST.BlockMap;
  readonly seqIndent: number;
  readonly isPlay: boolean;
  readonly recordIndex: number;
}

interface FreeFormToken {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly rawText: string;
  readonly key?: string;
  readonly valueText?: string;
  readonly hadValueQuotes: boolean;
}

interface FreeFormEntry {
  readonly key: string;
  readonly value: string;
}

function isKeyedBlockMapItem(item: BlockMapItem): item is BlockMapKeyedItem {
  return 'sep' in item && item.sep !== undefined;
}

function isFlowScalarToken(tok: CST.Token | null | undefined): tok is FlowScalarToken {
  return (
    tok !== null &&
    tok !== undefined &&
    (tok.type === 'scalar' ||
      tok.type === 'single-quoted-scalar' ||
      tok.type === 'double-quoted-scalar')
  );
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

function getScalarKeyName(keyToken: CST.Token | null | undefined): string | undefined {
  if (!isFlowScalarToken(keyToken)) {
    return undefined;
  }
  if (
    keyToken.type === 'scalar' &&
    !keyToken.source.includes('\n') &&
    !keyToken.source.includes('\r')
  ) {
    return keyToken.source;
  }
  return CST.resolveAsScalar(keyToken)?.value;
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
    const keyName = getScalarKeyName(item.key);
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
    if (getScalarKeyName(item.key) === 'block') {
      return true;
    }
  }
  return false;
}

function isTaskMetaKeyword(keyName: string): boolean {
  return TASK_META_KEYWORDS.has(keyName) || keyName.startsWith('with_');
}

function isPureFreeFormModule(moduleName: string): boolean {
  if (PURE_FREE_FORM_SHORT_MODULES.has(moduleName)) {
    return true;
  }
  if (moduleName.startsWith('ansible.builtin.')) {
    return PURE_FREE_FORM_SHORT_MODULES.has(moduleName.slice('ansible.builtin.'.length));
  }
  if (moduleName.startsWith('ansible.legacy.')) {
    return PURE_FREE_FORM_SHORT_MODULES.has(moduleName.slice('ansible.legacy.'.length));
  }
  return false;
}

function resolveCanonicalModuleName(moduleName: string, registry: IMetadataRegistry): string {
  if (moduleName.includes('.')) {
    return moduleName;
  }
  const direct = registry.getModule(moduleName);
  if (direct !== undefined) {
    return direct.fqcn;
  }
  const resolved = registry.resolveFqcn(moduleName);
  if (resolved.length > 0 && resolved[0] !== undefined) {
    const builtin = resolved.find((m) => m.collection === 'ansible.builtin');
    return (builtin ?? resolved[0]).fqcn;
  }
  return DEFAULT_FQCN_MAP[moduleName] ?? moduleName;
}

function isHorizontalWsChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexDigitChar(ch: string | undefined): boolean {
  if (ch === undefined || ch.length === 0) {
    return false;
  }
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isIdentStartCode(code: number): boolean {
  return isAsciiLetter(code) || code === 95; /* '_' */
}

function isIdentPartCode(code: number): boolean {
  return isIdentStartCode(code) || isAsciiDigit(code);
}

function isAsciiLowerCode(code: number): boolean {
  return code >= 97 && code <= 122;
}

/**
 * Single-pass read-only scan over CST tokens to detect CST `error` / `flow-error-end` tokens
 * and collect comment spans for `# noqa` filtering when `#` appears in the document.
 */
function inspectCstForSafetyAndComments(
  tokens: readonly CST.Token[],
  index: OffsetIndex,
  collectComments: boolean,
): { readonly hasCstError: boolean; readonly commentSpans: readonly CommentSpan[] } {
  let hasCstError = false;
  const commentSpans: CommentSpan[] = [];
  const seenCommentKeys = new Set<string>();

  const recordComment = (tok: CST.SourceToken): void => {
    if (!collectComments || tok.offset < 0) {
      return;
    }
    const line = index.positionAt(tok.offset).line;
    const key = `${line}:${tok.offset}`;
    if (!seenCommentKeys.has(key)) {
      seenCommentKeys.add(key);
      commentSpans.push({ line, text: tok.source });
    }
  };

  const inspectArr = (arr: readonly CST.Token[] | undefined): void => {
    if (arr === undefined || hasCstError) {
      return;
    }
    for (let i = 0; i < arr.length; i++) {
      const st = arr[i];
      if (st === undefined) {
        continue;
      }
      if (st.type === 'error' || st.type === 'flow-error-end') {
        hasCstError = true;
        return;
      }
      if (st.type === 'comment') {
        recordComment(st);
      }
    }
  };

  const stack: (CST.Token | null | undefined)[] = [];
  for (let i = tokens.length - 1; i >= 0; i--) {
    stack.push(tokens[i]);
  }

  while (stack.length > 0 && !hasCstError) {
    const tok = stack.pop();
    if (tok === null || tok === undefined) {
      continue;
    }
    switch (tok.type) {
      case 'error':
      case 'flow-error-end':
        hasCstError = true;
        break;
      case 'comment':
        recordComment(tok);
        break;
      case 'document':
        inspectArr(tok.start);
        if (tok.value !== undefined) {
          stack.push(tok.value);
        }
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
        for (let i = tok.items.length - 1; i >= 0; i--) {
          const item = tok.items[i];
          if (item === undefined) {
            continue;
          }
          inspectArr(item.start);
          if ('key' in item && item.key !== undefined && item.key !== null) {
            stack.push(item.key);
          }
          if ('sep' in item) {
            inspectArr(item.sep);
          }
          if (item.value !== undefined) {
            stack.push(item.value);
          }
        }
        break;
      case 'flow-collection':
        inspectArr(tok.end);
        for (let i = tok.items.length - 1; i >= 0; i--) {
          const item = tok.items[i];
          if (item === undefined) {
            continue;
          }
          inspectArr(item.start);
          if (item.key !== undefined && item.key !== null) {
            stack.push(item.key);
          }
          inspectArr(item.sep);
          if (item.value !== undefined) {
            stack.push(item.value);
          }
        }
        break;
      default:
        break;
    }
  }

  if (collectComments && commentSpans.length > 1) {
    commentSpans.sort((a, b) => a.line - b.line);
  }

  return { hasCstError, commentSpans };
}

function getSeqItemStartLine(seqItem: BlockSeqItem, index: OffsetIndex): number | undefined {
  const dashTok = seqItem.start.find((t) => t.type === 'seq-item-ind');
  if (dashTok !== undefined && dashTok.offset >= 0) {
    return index.positionAt(dashTok.offset).line;
  }
  for (const st of seqItem.start) {
    if (st.type !== 'space' && st.type !== 'newline' && st.type !== 'comment' && st.offset >= 0) {
      return index.positionAt(st.offset).line;
    }
  }
  if (seqItem.value !== undefined && 'offset' in seqItem.value && seqItem.value.offset >= 0) {
    return index.positionAt(seqItem.value.offset).line;
  }
  return undefined;
}

function getKeyTokenRange(item: BlockMapKeyedItem, index: OffsetIndex): SourceRange {
  if (item.key !== null && item.key !== undefined && 'offset' in item.key && item.key.offset >= 0) {
    if (isFlowScalarToken(item.key)) {
      return index.rangeAt(item.key.offset, item.key.offset + item.key.source.length);
    }
    return index.rangeAt(item.key.offset, item.key.offset + 1);
  }
  const colonTok = item.sep.find((t) => t.type === 'map-value-ind');
  if (colonTok !== undefined && colonTok.offset >= 0) {
    return index.rangeAt(colonTok.offset, colonTok.offset + colonTok.source.length);
  }
  return index.rangeAt(0, 0);
}

/** Checks linearly whether `text` contains a Jinja2 `{% raw %}` / `{%- raw -%}` tag. */
function hasRawJinjaTag(text: string): boolean {
  let idx = 0;
  while (idx < text.length) {
    const open = text.indexOf('{%', idx);
    if (open === -1) {
      return false;
    }
    let cursor = open + 2;
    if (text[cursor] === '-' || text[cursor] === '+') {
      cursor += 1;
    }
    const close = text.indexOf('%}', cursor);
    if (close === -1) {
      return false;
    }
    const contentEnd = close > cursor && text[close - 1] === '-' ? close - 1 : close;
    if (text.slice(cursor, contentEnd).trim() === 'raw') {
      return true;
    }
    idx = close + 2;
  }
  return false;
}

/**
 * Escapes `value` as a single-line YAML double-quoted scalar.
 */
function toYamlDoubleQuoted(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? '';
    const code = value.charCodeAt(i);
    switch (ch) {
      case '\\':
        out += '\\\\';
        break;
      case '"':
        out += '\\"';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\t':
        out += '\\t';
        break;
      case '\0':
        out += '\\0';
        break;
      case '\b':
        out += '\\b';
        break;
      case '\f':
        out += '\\f';
        break;
      default:
        if (code < 0x20 || code === 0x7f) {
          out += `\\x${code.toString(16).padStart(2, '0')}`;
        } else {
          out += ch;
        }
        break;
    }
  }
  out += '"';
  return out;
}

/**
 * Serializes an extracted free-form parameter value to YAML, quoting ambiguous numeric,
 * octal, boolean, null, spaced, or YAML-indicator strings while leaving safe paths and
 * identifiers unquoted.
 */
function serializeFreeFormValue(value: string): string {
  if (value.length === 0) {
    return '""';
  }
  if (value.trim() !== value || /\s/.test(value)) {
    return toYamlDoubleQuoted(value);
  }
  if (NUMERIC_YAML_PATTERN.test(value) || INF_NAN_YAML_PATTERN.test(value)) {
    return toYamlDoubleQuoted(value);
  }
  if (BOOL_NULL_YAML_PATTERN.test(value)) {
    return toYamlDoubleQuoted(value);
  }
  if (value.includes(': ') || value.endsWith(':') || value.includes('#')) {
    return toYamlDoubleQuoted(value);
  }
  if (value === '-' || value.startsWith('---')) {
    return toYamlDoubleQuoted(value);
  }
  const firstChar = value[0] ?? '';
  if (SPECIAL_LEADING_CHARS.has(firstChar) || value.includes('"') || value.includes("'")) {
    return toYamlDoubleQuoted(value);
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return toYamlDoubleQuoted(value);
    }
  }
  return value;
}

/**
 * Finds the matching closing `}}` for a `{{` block starting at `contentStart` (after `{{` or `{{-`),
 * respecting inner string literals and `{ ... }` dictionary literal nesting.
 */
function findMatchingJinjaExprClose(text: string, contentStart: number): number {
  let cursor = contentStart;
  let inQuote: '"' | "'" | undefined;
  let braceDepth = 0;

  while (cursor < text.length) {
    const cur = text[cursor] ?? '';
    if (inQuote !== undefined) {
      if (cur === '\\' && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (cur === inQuote) {
        inQuote = undefined;
      }
      cursor += 1;
      continue;
    }
    if (cur === '"' || cur === "'") {
      inQuote = cur;
      cursor += 1;
      continue;
    }
    if (cur === '{') {
      braceDepth += 1;
      cursor += 1;
      continue;
    }
    if (cur === '}' && text[cursor + 1] === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
        cursor += 1;
        continue;
      }
      return cursor;
    }
    if (cur === '}' && braceDepth > 0) {
      braceDepth -= 1;
      cursor += 1;
      continue;
    }
    cursor += 1;
  }

  return -1;
}

/**
 * Linearly unwraps `{{ ... }}` / `{{- ... -}}` interpolations inside a `when:` scalar.
 * Returns `undefined` if statement/comment tags, unbalanced delimiters, or an empty
 * unwrapped result are encountered.
 */
function unwrapJinjaWhenExpression(resolved: string): string | undefined {
  let out = '';
  let i = 0;

  while (i < resolved.length) {
    const ch = resolved[i] ?? '';
    if (ch === '{') {
      const next = resolved[i + 1];
      if (next === '%' || next === '#') {
        return undefined;
      }
      if (next === '{') {
        let contentStart = i + 2;
        if (resolved[contentStart] === '-') {
          contentStart += 1;
        }
        const closeIdx = findMatchingJinjaExprClose(resolved, contentStart);
        if (closeIdx === -1) {
          return undefined;
        }
        const contentEnd =
          closeIdx > contentStart && resolved[closeIdx - 1] === '-' ? closeIdx - 1 : closeIdx;
        const inner = resolved.slice(contentStart, contentEnd).trim();
        out += inner;
        i = closeIdx + 2;
        continue;
      }
    } else if (ch === '}' && resolved[i + 1] === '}') {
      return undefined;
    }

    out += ch;
    i += 1;
  }

  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Linearly tokenizes a free-form Ansible module argument string (`key=value ...` or command args)
 * while respecting quotes (`"..."`, `'...'`), backslash escapes, and Jinja2 blocks.
 */
function tokenizeFreeFormString(input: string): {
  readonly tokens: readonly FreeFormToken[];
  readonly unbalanced: boolean;
} {
  const tokens: FreeFormToken[] = [];
  const len = input.length;
  let i = 0;

  while (i < len) {
    while (i < len && isHorizontalWsChar(input[i])) {
      i += 1;
    }
    if (i >= len) {
      break;
    }

    const startOffset = i;
    let decoded = '';
    let key: string | undefined;
    let equalsSeen = false;
    let valueStartInDecoded = -1;
    let hadValueQuotes = false;
    let onlyQuotedSegmentsAfterEq = true;

    while (i < len) {
      const ch = input[i] ?? '';
      if (isHorizontalWsChar(ch)) {
        break;
      }

      // Check for leading `ident=` assignment before any quotes
      if (!equalsSeen && ch === '=' && decoded.length > 0) {
        let validIdent = isIdentStartCode(decoded.charCodeAt(0));
        if (validIdent) {
          for (let k = 1; k < decoded.length; k++) {
            if (!isIdentPartCode(decoded.charCodeAt(k))) {
              validIdent = false;
              break;
            }
          }
        }
        if (validIdent && i === startOffset + decoded.length) {
          key = decoded;
          equalsSeen = true;
          valueStartInDecoded = decoded.length + 1;
          decoded += '=';
          i += 1;
          continue;
        }
      }

      if (ch === '"' || ch === "'") {
        const quote = ch;
        const isAtValueStart = equalsSeen && decoded.length === valueStartInDecoded;
        i += 1;
        let closed = false;
        let quotedInner = '';

        while (i < len) {
          const cur = input[i] ?? '';
          if (quote === '"') {
            if (cur === '\\' && i + 1 < len) {
              const esc = input[i + 1] ?? '';
              if (esc === '"' || esc === '\\' || esc === '$') {
                quotedInner += esc;
              } else {
                quotedInner += `\\${esc}`;
              }
              i += 2;
              continue;
            }
            if (cur === '"') {
              closed = true;
              i += 1;
              break;
            }
            quotedInner += cur;
            i += 1;
          } else {
            if (cur === "'") {
              closed = true;
              i += 1;
              break;
            }
            quotedInner += cur;
            i += 1;
          }
        }

        if (!closed) {
          return { tokens, unbalanced: true };
        }
        if (isAtValueStart && (i >= len || isHorizontalWsChar(input[i]))) {
          hadValueQuotes = true;
        } else if (equalsSeen) {
          onlyQuotedSegmentsAfterEq = false;
        }
        decoded += quotedInner;
        continue;
      }

      if (ch === '{' && (input[i + 1] === '{' || input[i + 1] === '%')) {
        const closeChar0 = input[i + 1] === '{' ? '}' : '%';
        let cursor = i + 2;
        let jQuote: '"' | "'" | undefined;
        let braceDepth = 0;
        let jClose = -1;

        while (cursor < len) {
          const cur = input[cursor] ?? '';
          if (jQuote !== undefined) {
            if (cur === '\\' && cursor + 1 < len) {
              cursor += 2;
              continue;
            }
            if (cur === jQuote) {
              jQuote = undefined;
            }
            cursor += 1;
            continue;
          }
          if (cur === '"' || cur === "'") {
            jQuote = cur;
            cursor += 1;
            continue;
          }
          if (cur === '{') {
            braceDepth += 1;
            cursor += 1;
            continue;
          }
          if (cur === closeChar0 && input[cursor + 1] === '}') {
            if (braceDepth > 0 && closeChar0 === '}') {
              braceDepth -= 1;
              cursor += 1;
              continue;
            }
            jClose = cursor + 2;
            break;
          }
          if (cur === '}' && braceDepth > 0) {
            braceDepth -= 1;
            cursor += 1;
            continue;
          }
          cursor += 1;
        }

        if (jClose !== -1) {
          if (equalsSeen) {
            onlyQuotedSegmentsAfterEq = false;
          }
          decoded += input.slice(i, jClose);
          i = jClose;
          continue;
        }
      }

      if (ch === '\\' && i + 1 < len) {
        const next = input[i + 1] ?? '';
        if (equalsSeen) {
          onlyQuotedSegmentsAfterEq = false;
        }
        if (isHorizontalWsChar(next) || next === '"' || next === "'" || next === '\\') {
          decoded += next;
        } else {
          decoded += `\\${next}`;
        }
        i += 2;
        continue;
      }

      if (equalsSeen) {
        onlyQuotedSegmentsAfterEq = false;
      }
      decoded += ch;
      i += 1;
    }

    const endOffset = i;
    const rawText = input.slice(startOffset, endOffset);
    const valueText = key !== undefined ? decoded.slice(valueStartInDecoded) : undefined;

    tokens.push({
      startOffset,
      endOffset,
      rawText,
      ...(key !== undefined ? { key } : {}),
      ...(valueText !== undefined ? { valueText } : {}),
      hadValueQuotes: hadValueQuotes && onlyQuotedSegmentsAfterEq,
    });
  }

  return { tokens, unbalanced: false };
}

function joinContiguousSlices(input: string, tokens: readonly FreeFormToken[]): string {
  if (tokens.length === 0) {
    return '';
  }
  const parts: string[] = [];
  let segStart = tokens[0]!.startOffset;
  let segEnd = tokens[0]!.endOffset;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const between = input.slice(segEnd, tok.startOffset);
    let onlyWs = true;
    for (let k = 0; k < between.length; k++) {
      if (!isHorizontalWsChar(between[k])) {
        onlyWs = false;
        break;
      }
    }
    if (onlyWs) {
      segEnd = tok.endOffset;
    } else {
      parts.push(input.slice(segStart, segEnd));
      segStart = tok.startOffset;
      segEnd = tok.endOffset;
    }
  }
  parts.push(input.slice(segStart, segEnd));
  return parts.join(' ');
}

function parseFreeFormConversion(
  moduleName: string,
  resolvedValue: string,
): { readonly shouldFlag: boolean; readonly entries?: readonly FreeFormEntry[] } {
  if (resolvedValue.trim().length === 0) {
    return { shouldFlag: false };
  }

  const parsed = tokenizeFreeFormString(resolvedValue);
  if (parsed.unbalanced || parsed.tokens.length === 0) {
    return { shouldFlag: false };
  }

  if (COMMAND_SHELL_MODULES.has(moduleName)) {
    const kwargTokens: FreeFormToken[] = [];
    const cmdTokens: FreeFormToken[] = [];
    let firstCmdIndex = -1;
    let hasExplicitCmdKwarg = false;

    for (let i = 0; i < parsed.tokens.length; i++) {
      const tok = parsed.tokens[i]!;
      if (tok.key !== undefined && COMMAND_KWARG_KEYS.has(tok.key)) {
        kwargTokens.push(tok);
        if (tok.key === 'cmd') {
          hasExplicitCmdKwarg = true;
        }
      } else {
        if (firstCmdIndex === -1) {
          firstCmdIndex = i;
        }
        cmdTokens.push(tok);
      }
    }

    if (kwargTokens.length === 0) {
      return { shouldFlag: false };
    }

    const entries: FreeFormEntry[] = [];
    let emittedCmd = false;

    for (let i = 0; i < parsed.tokens.length; i++) {
      const tok = parsed.tokens[i]!;
      if (i === firstCmdIndex && !hasExplicitCmdKwarg && cmdTokens.length > 0) {
        entries.push({
          key: 'cmd',
          value: joinContiguousSlices(resolvedValue, cmdTokens),
        });
        emittedCmd = true;
      }
      if (tok.key !== undefined && COMMAND_KWARG_KEYS.has(tok.key)) {
        entries.push({ key: tok.key, value: tok.valueText ?? '' });
      }
    }

    if (!emittedCmd && !hasExplicitCmdKwarg && cmdTokens.length > 0) {
      entries.push({
        key: 'cmd',
        value: joinContiguousSlices(resolvedValue, cmdTokens),
      });
    }

    if (hasExplicitCmdKwarg && cmdTokens.length > 0) {
      return { shouldFlag: true };
    }

    return { shouldFlag: true, entries };
  }

  // General modules: require at least one key=value token; only emit QuickFix when all tokens are key=value
  const entries: FreeFormEntry[] = [];
  let hasNonKvToken = false;

  for (const tok of parsed.tokens) {
    if (tok.key !== undefined) {
      entries.push({ key: tok.key, value: tok.valueText ?? '' });
    } else {
      hasNonKvToken = true;
    }
  }

  if (entries.length === 0) {
    return { shouldFlag: false };
  }

  return hasNonKvToken ? { shouldFlag: true } : { shouldFlag: true, entries };
}

function findScalarFirstCharSpan(
  scalar: FlowScalarToken,
  resolvedValue: string,
): { readonly start: number; readonly end: number } | undefined {
  if (resolvedValue.length === 0) {
    return undefined;
  }
  const code = resolvedValue.charCodeAt(0);
  if (!isAsciiLowerCode(code)) {
    return undefined;
  }

  if (scalar.type === 'scalar') {
    return { start: scalar.offset, end: scalar.offset + 1 };
  }

  if (scalar.type === 'single-quoted-scalar') {
    return { start: scalar.offset + 1, end: scalar.offset + 2 };
  }

  // double-quoted-scalar
  const src = scalar.source;
  if (src[1] === '\\') {
    const esc = src[2];
    if (esc === 'x' && isHexDigitChar(src[3]) && isHexDigitChar(src[4])) {
      return { start: scalar.offset + 1, end: scalar.offset + 5 };
    }
    if (esc === 'u' && src.length >= 8) {
      return { start: scalar.offset + 1, end: scalar.offset + 7 };
    }
    if (esc === 'U' && src.length >= 12) {
      return { start: scalar.offset + 1, end: scalar.offset + 11 };
    }
    return undefined;
  }

  return { start: scalar.offset + 1, end: scalar.offset + 2 };
}

function buildFreeFormReplacementText(
  canonicalModule: string,
  sep: readonly CST.SourceToken[],
  entries: readonly FreeFormEntry[],
  paramIndentSpaces: number,
): string {
  const paramIndent = ' '.repeat(paramIndentSpaces);
  const firstNlIdx = sep.findIndex((t) => t.type === 'newline');
  const beforeNl = firstNlIdx === -1 ? sep : sep.slice(0, firstNlIdx);
  const afterNl = firstNlIdx === -1 ? [] : sep.slice(firstNlIdx + 1);

  const headerComment = beforeNl.find((t) => t.type === 'comment');
  const lines: string[] = [
    headerComment !== undefined
      ? `${canonicalModule}: ${headerComment.source}`
      : `${canonicalModule}:`,
  ];

  for (const tok of afterNl) {
    if (tok.type === 'comment') {
      lines.push(`${paramIndent}${tok.source}`);
    }
  }

  for (const entry of entries) {
    lines.push(`${paramIndent}${entry.key}: ${serializeFreeFormValue(entry.value)}`);
  }

  return lines.join('\n');
}

function checkNoFreeFormOnTaskMap(
  taskMap: CST.BlockMap,
  registry: IMetadataRegistry,
  index: OffsetIndex,
  headerLine: number | undefined,
  records: DiagnosticRecord[],
): void {
  for (const item of taskMap.items) {
    if (!isKeyedBlockMapItem(item)) {
      continue;
    }
    const keyName = getScalarKeyName(item.key);
    if (keyName === undefined || isTaskMetaKeyword(keyName)) {
      continue;
    }

    // Found the task's module key (first non-directive key)
    if (isPureFreeFormModule(keyName)) {
      return;
    }

    if (hasOpaqueTagToken(item.start) || hasOpaqueTagToken(item.sep)) {
      return;
    }

    const val = item.value;
    if (!isFlowScalarToken(val) || val.source.includes('\n') || val.source.includes('\r')) {
      return;
    }

    const resolved = CST.resolveAsScalar(val)?.value;
    if (typeof resolved !== 'string') {
      return;
    }

    const parsed = parseFreeFormConversion(keyName, resolved);
    if (!parsed.shouldFlag) {
      return;
    }

    if (!isFlowScalarToken(item.key) || item.key.offset < 0 || val.offset < 0) {
      return;
    }

    const fullRange = index.rangeAt(item.key.offset, val.offset + val.source.length);
    const canonicalModule = resolveCanonicalModuleName(keyName, registry);
    const taskKeyIndent = index.positionAt(item.key.offset).column;

    const quickFixes: QuickFixAction[] = [];
    if (parsed.entries !== undefined && parsed.entries.length > 0) {
      const replacement = buildFreeFormReplacementText(
        canonicalModule,
        item.sep,
        parsed.entries,
        taskKeyIndent + 2,
      );
      quickFixes.push({
        title: `Expand '${keyName}' free-form arguments to YAML mapping`,
        ruleId: 'no-free-form',
        isPreferred: true,
        safety: 'safe',
        edits: [{ range: fullRange, newText: replacement }],
      });
    }

    records.push({
      headerLine,
      diagnostic: {
        ruleId: 'no-free-form',
        message: `Avoid free-form arguments on '${keyName}'. Use structured YAML key-value parameters.`,
        severity: 'warning',
        range: fullRange,
        quickFixes,
      },
    });
    return;
  }
}

function checkNameCasingOnItem(
  item: BlockMapKeyedItem,
  index: OffsetIndex,
  headerLine: number | undefined,
  records: DiagnosticRecord[],
): void {
  if (hasOpaqueTagToken(item.start) || hasOpaqueTagToken(item.sep)) {
    return;
  }
  const val = item.value;
  if (!isFlowScalarToken(val) || val.offset < 0) {
    return;
  }
  if (val.source.includes('\n') || val.source.includes('\r')) {
    return;
  }

  const resolved = CST.resolveAsScalar(val)?.value;
  if (typeof resolved !== 'string' || resolved.length === 0) {
    return;
  }
  if (resolved.startsWith('{{') || resolved.startsWith('{%') || resolved.startsWith('{#')) {
    return;
  }

  const span = findScalarFirstCharSpan(val, resolved);
  if (span === undefined) {
    return;
  }

  const firstChar = resolved[0]!;
  const upperChar = firstChar.toUpperCase();
  const scalarRange = index.rangeAt(val.offset, val.offset + val.source.length);
  const editRange = index.rangeAt(span.start, span.end);

  records.push({
    headerLine,
    diagnostic: {
      ruleId: 'name[casing]',
      message: `Name '${resolved}' should start with an uppercase letter ('${upperChar}').`,
      severity: 'warning',
      range: scalarRange,
      quickFixes: [
        {
          title: `Capitalize '${firstChar}' to '${upperChar}'`,
          ruleId: 'name[casing]',
          isPreferred: true,
          safety: 'safe',
          edits: [{ range: editRange, newText: upperChar }],
        },
      ],
    },
  });
}

function checkNoJinjaWhenOnScalar(
  val: CST.Token | null | undefined,
  isItemOpaque: boolean,
  index: OffsetIndex,
  headerLine: number | undefined,
  records: DiagnosticRecord[],
): void {
  if (isItemOpaque || !isFlowScalarToken(val) || val.offset < 0) {
    return;
  }
  if (val.source.includes('\n') || val.source.includes('\r')) {
    return;
  }

  const resolved = CST.resolveAsScalar(val)?.value;
  if (typeof resolved !== 'string') {
    return;
  }
  if (!resolved.includes('{{') && !resolved.includes('{%')) {
    return;
  }
  if (hasRawJinjaTag(resolved)) {
    return;
  }

  const scalarRange = index.rangeAt(val.offset, val.offset + val.source.length);
  const unwrapped = unwrapJinjaWhenExpression(resolved);

  const quickFixes: QuickFixAction[] =
    unwrapped !== undefined
      ? [
          {
            title: 'Remove Jinja2 delimiters from when condition',
            ruleId: 'no-jinja-when',
            isPreferred: true,
            safety: 'safe',
            edits: [{ range: scalarRange, newText: toYamlDoubleQuoted(unwrapped) }],
          },
        ]
      : [];

  records.push({
    headerLine,
    diagnostic: {
      ruleId: 'no-jinja-when',
      message:
        "Conditional 'when:' expressions are already evaluated as Jinja2; remove '{{ ... }}' / '{% ... %}' delimiters.",
      severity: 'warning',
      range: scalarRange,
      quickFixes,
    },
  });
}

function checkNoJinjaWhenOnItem(
  item: BlockMapKeyedItem,
  index: OffsetIndex,
  headerLine: number | undefined,
  records: DiagnosticRecord[],
): void {
  if (hasOpaqueTagToken(item.start) || hasOpaqueTagToken(item.sep)) {
    return;
  }
  const val = item.value;
  if (val === undefined) {
    return;
  }
  if (isFlowScalarToken(val)) {
    checkNoJinjaWhenOnScalar(val, false, index, headerLine, records);
    return;
  }
  if (val.type === 'block-seq') {
    for (const seqItem of val.items) {
      checkNoJinjaWhenOnScalar(
        seqItem.value,
        hasOpaqueTagToken(seqItem.start),
        index,
        headerLine,
        records,
      );
    }
    return;
  }
  if (val.type === 'flow-collection' && val.start.source === '[') {
    for (const flowItem of val.items) {
      checkNoJinjaWhenOnScalar(
        flowItem.value,
        hasOpaqueTagToken(flowItem.start) || hasOpaqueTagToken(flowItem.sep),
        index,
        headerLine,
        records,
      );
    }
  }
}

function checkKeyOrderReadOnly(
  mapNode: CST.BlockMap,
  seqItem: BlockSeqItem,
  seqIndent: number,
  isPlay: boolean,
  index: OffsetIndex,
  headerLine: number | undefined,
  records: DiagnosticRecord[],
  violations: KeyOrderViolationRef[],
): void {
  if (hasOpaqueTagToken(seqItem.start)) {
    return;
  }

  let seenKeyed = false;
  let keyedCount = 0;
  let maxRank = -1;
  let firstOffender: BlockMapKeyedItem | undefined;
  let firstOffenderKey: string | undefined;

  for (const item of mapNode.items) {
    if (isKeyedBlockMapItem(item)) {
      seenKeyed = true;
      keyedCount += 1;
      const keyName = getScalarKeyName(item.key);
      const rank = getAnsibleKeyRank(keyName);
      if (keyedCount > 1 && rank < maxRank && firstOffender === undefined) {
        firstOffender = item;
        firstOffenderKey = keyName;
      }
      if (rank > maxRank) {
        maxRank = rank;
      }
    } else if (!seenKeyed) {
      return;
    }
  }

  if (keyedCount <= 1 || firstOffender === undefined) {
    return;
  }

  const keyLabel = firstOffenderKey ?? '<key>';
  const recordIndex = records.length;
  records.push({
    headerLine,
    keyOrderScope: isPlay ? 'play' : 'task',
    diagnostic: {
      ruleId: 'key-order',
      message: `Key '${keyLabel}' is out of canonical Ansible order ('name' first; 'block', 'rescue', 'always' last).`,
      severity: 'warning',
      range: getKeyTokenRange(firstOffender, index),
      quickFixes: [],
    },
  });
  violations.push({
    seqItem,
    mapNode,
    seqIndent,
    isPlay,
    recordIndex,
  });
}

function scanJinjaSpacingInDocument(
  rootToken: CST.Token | undefined,
  initialOpaque: boolean,
  index: OffsetIndex,
  records: DiagnosticRecord[],
): void {
  if (rootToken === undefined) {
    return;
  }

  interface StackFrame {
    readonly tok: CST.Token;
    readonly isValuePos: boolean;
    readonly isOpaque: boolean;
  }

  const stack: StackFrame[] = [{ tok: rootToken, isValuePos: true, isOpaque: initialOpaque }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) {
      continue;
    }
    const { tok, isValuePos, isOpaque } = frame;

    if (tok.type === 'block-scalar' || tok.type === 'alias') {
      continue;
    }

    if (isFlowScalarToken(tok)) {
      if (!isValuePos || isOpaque || tok.offset < 0) {
        continue;
      }
      const src = tok.source;
      if (!src.includes('{') || src.includes('\n') || src.includes('\r')) {
        continue;
      }
      const formatted = formatJinjaSpacingInScalar(src);
      if (formatted !== src) {
        const scalarRange = index.rangeAt(tok.offset, tok.offset + src.length);
        records.push({
          headerLine: undefined,
          diagnostic: {
            ruleId: 'jinja[spacing]',
            message: 'Jinja2 expression or statement spacing should match canonical formatting.',
            severity: 'warning',
            range: scalarRange,
            quickFixes: [
              {
                title: 'Normalize Jinja2 spacing',
                ruleId: 'jinja[spacing]',
                isPreferred: true,
                safety: 'safe',
                edits: [{ range: scalarRange, newText: formatted }],
              },
            ],
          },
        });
      }
      continue;
    }

    if (tok.type === 'block-map') {
      for (let i = tok.items.length - 1; i >= 0; i--) {
        const item = tok.items[i];
        if (item === undefined || !isKeyedBlockMapItem(item) || item.value === undefined) {
          continue;
        }
        const valOpaque = isOpaque || hasOpaqueTagToken(item.start) || hasOpaqueTagToken(item.sep);
        stack.push({ tok: item.value, isValuePos: true, isOpaque: valOpaque });
      }
      continue;
    }

    if (tok.type === 'block-seq') {
      for (let i = tok.items.length - 1; i >= 0; i--) {
        const item = tok.items[i];
        if (item === undefined || item.value === undefined) {
          continue;
        }
        const itemOpaque = isOpaque || hasOpaqueTagToken(item.start);
        stack.push({ tok: item.value, isValuePos: true, isOpaque: itemOpaque });
      }
      continue;
    }

    if (tok.type === 'flow-collection') {
      for (let i = tok.items.length - 1; i >= 0; i--) {
        const item = tok.items[i];
        if (item === undefined || item.value === undefined) {
          continue;
        }
        const itemOpaque = isOpaque || hasOpaqueTagToken(item.start) || hasOpaqueTagToken(item.sep);
        stack.push({ tok: item.value, isValuePos: true, isOpaque: itemOpaque });
      }
    }
  }
}

function getEffectiveDocumentKind(
  tokens: readonly CST.Token[],
  configuredKind: AnsibleDocumentKind,
): AnsibleDocumentKind {
  if (configuredKind !== 'unknown') {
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
  return configuredKind;
}

function findFirstTokenOffsetInSeqItem(seqItem: BlockSeqItem, fallbackOffset: number): number {
  for (const st of seqItem.start) {
    if (st.offset >= 0) {
      return st.offset;
    }
  }
  return fallbackOffset;
}

function makeSyntheticSourceToken(type: CST.SourceToken['type'], source: string): CST.SourceToken {
  return { type, offset: -1, indent: 0, source };
}

function splitCoreAndTrailingBlankLines(str: string): {
  readonly core: string;
  readonly endsWithNewline: boolean;
  readonly trailingBlankNewlines: readonly CST.SourceToken[];
} {
  if (!str.endsWith('\n')) {
    return { core: str, endsWithNewline: false, trailingBlankNewlines: [] };
  }

  let i = str.length;
  const blankNewlines: CST.SourceToken[] = [];

  while (i > 0) {
    const lineEnd = i;
    if (lineEnd > 0 && str.charCodeAt(lineEnd - 1) === 10 /* '\n' */) {
      const nlSource = lineEnd > 1 && str.charCodeAt(lineEnd - 2) === 13 /* '\r' */ ? '\r\n' : '\n';
      const lineBreakLen = nlSource.length;
      let lineStart = lineEnd - lineBreakLen;
      while (lineStart > 0 && str.charCodeAt(lineStart - 1) !== 10) {
        lineStart -= 1;
      }
      const lineBody = str.slice(lineStart, lineEnd - lineBreakLen);
      if (lineBody.trim().length === 0 && lineStart > 0) {
        if (lineBody.length > 0) {
          blankNewlines.unshift(makeSyntheticSourceToken('space', lineBody));
        }
        blankNewlines.unshift(makeSyntheticSourceToken('newline', nlSource));
        i = lineStart;
        continue;
      }
    }
    break;
  }

  return {
    core: str.slice(0, i),
    endsWithNewline: true,
    trailingBlankNewlines: blankNewlines,
  };
}

function createUniquePlaceholderBase(text: string): string {
  let candidate = '__ANSIBLE_LENS_KO_PH__';
  while (text.includes(candidate)) {
    candidate += '_';
  }
  return candidate;
}

function replaceLiteral(haystack: string, needle: string, replacement: string): string {
  const idx = haystack.indexOf(needle);
  if (idx === -1) {
    return haystack;
  }
  return `${haystack.slice(0, idx)}${replacement}${haystack.slice(idx + needle.length)}`;
}

function peelTrailingIndentSpacesFromArray(arr: CST.SourceToken[] | undefined): CST.SourceToken[] {
  if (arr === undefined || arr.length === 0) {
    return [];
  }
  if (arr[arr.length - 1]?.type !== 'space') {
    return [];
  }
  let lastNlIdx = -1;
  for (let i = arr.length - 2; i >= 0; i--) {
    const tok = arr[i];
    if (tok === undefined) {
      return [];
    }
    if (tok.type === 'newline') {
      lastNlIdx = i;
      break;
    }
    if (tok.type !== 'space') {
      return [];
    }
  }
  if (lastNlIdx === -1) {
    return [];
  }
  return arr.splice(lastNlIdx + 1);
}

function peelTrailingIndentFromToken(tok: CST.Token | null | undefined): CST.SourceToken[] {
  if (tok === null || tok === undefined) {
    return [];
  }
  switch (tok.type) {
    case 'scalar':
    case 'single-quoted-scalar':
    case 'double-quoted-scalar':
    case 'alias':
      return peelTrailingIndentSpacesFromArray(tok.end);
    case 'flow-collection':
      return peelTrailingIndentSpacesFromArray(tok.end);
    case 'block-map':
    case 'block-seq': {
      const last = tok.items[tok.items.length - 1];
      if (last === undefined) {
        return [];
      }
      if ('sep' in last && last.sep !== undefined) {
        return last.value !== undefined
          ? peelTrailingIndentFromToken(last.value)
          : peelTrailingIndentSpacesFromArray(last.sep);
      }
      return last.value !== undefined
        ? peelTrailingIndentFromToken(last.value)
        : peelTrailingIndentSpacesFromArray(last.start);
    }
    default:
      return [];
  }
}

function cloneTokenTrailingMutable(tok: CST.Token): CST.Token {
  switch (tok.type) {
    case 'scalar':
    case 'single-quoted-scalar':
    case 'double-quoted-scalar':
    case 'alias':
      return {
        ...tok,
        ...(tok.end !== undefined ? { end: [...tok.end] } : {}),
      };
    case 'flow-collection':
      return { ...tok, end: [...tok.end] };
    case 'block-scalar':
      return { ...tok, props: [...tok.props] };
    case 'block-map': {
      const items = [...tok.items];
      const lastIdx = items.length - 1;
      if (lastIdx >= 0) {
        const last = items[lastIdx]!;
        if (isKeyedBlockMapItem(last)) {
          items[lastIdx] =
            last.value !== undefined
              ? {
                  ...last,
                  start: [...last.start],
                  sep: [...last.sep],
                  value: cloneTokenTrailingMutable(last.value),
                }
              : {
                  ...last,
                  start: [...last.start],
                  sep: [...last.sep],
                };
        } else {
          items[lastIdx] = { ...last, start: [...last.start] };
        }
      }
      return { ...tok, items };
    }
    case 'block-seq': {
      const items = [...tok.items];
      const lastIdx = items.length - 1;
      if (lastIdx >= 0) {
        const last = items[lastIdx]!;
        items[lastIdx] =
          last.value !== undefined
            ? {
                ...last,
                start: [...last.start],
                value: cloneTokenTrailingMutable(last.value),
              }
            : { ...last, start: [...last.start] };
      }
      return { ...tok, items };
    }
    default:
      return { ...tok };
  }
}

interface SavedChildSeqPlaceholder {
  readonly coreStr: string;
  readonly endsWithNewline: boolean;
  readonly placeholderToken: string;
}

function splitTrailingHorizontalSpacesAfterNewline(str: string): {
  readonly base: string;
  readonly trailingSpaces: string;
} {
  let end = str.length;
  while (end > 0 && str[end - 1] === ' ') {
    end -= 1;
  }
  if (end < str.length && end > 0 && str[end - 1] === '\n') {
    return { base: str.slice(0, end), trailingSpaces: str.slice(end) };
  }
  return { base: str, trailingSpaces: '' };
}

function findTokenRangeBounds(node: CST.Token | null | undefined): [number, number] | undefined {
  if (node === null || node === undefined) {
    return undefined;
  }
  const srcToken = (node as { readonly offset?: number; readonly source?: string }).source;
  const nodeOffset = (node as { readonly offset?: number }).offset;
  if (
    typeof nodeOffset === 'number' &&
    nodeOffset >= 0 &&
    typeof srcToken === 'string' &&
    !('items' in node) &&
    node.type !== 'block-scalar' &&
    node.type !== 'document'
  ) {
    let endOff = nodeOffset + srcToken.length;
    if ('end' in node && Array.isArray(node.end)) {
      for (const e of node.end) {
        if (e.offset >= 0 && typeof e.source === 'string') {
          endOff = Math.max(endOff, e.offset + e.source.length);
        }
      }
    }
    return [nodeOffset, endOff];
  }

  let minOff = Number.POSITIVE_INFINITY;
  let maxOff = -1;
  const expand = (off: number, len: number): void => {
    if (off >= 0) {
      if (off < minOff) {
        minOff = off;
      }
      if (off + len > maxOff) {
        maxOff = off + len;
      }
    }
  };

  if (node.type === 'block-seq' || node.type === 'block-map' || node.type === 'flow-collection') {
    if (node.items.length > 0) {
      const first = node.items[0]!;
      const last = node.items[node.items.length - 1]!;
      for (const s of first.start) {
        if (s.offset >= 0) {
          expand(s.offset, s.source.length);
          break;
        }
      }
      if (minOff === Number.POSITIVE_INFINITY && node.offset >= 0) {
        expand(node.offset, 0);
      }
      for (const s of last.start) {
        expand(s.offset, s.source.length);
      }
      if ('key' in last && last.key !== undefined && last.key !== null) {
        const kb = findTokenRangeBounds(last.key);
        if (kb !== undefined) {
          expand(kb[0], kb[1] - kb[0]);
        }
      }
      if ('sep' in last && last.sep !== undefined) {
        for (const s of last.sep) {
          expand(s.offset, s.source.length);
        }
      }
      if (last.value !== undefined) {
        const vb = findTokenRangeBounds(last.value);
        if (vb !== undefined) {
          expand(vb[0], vb[1] - vb[0]);
        }
      }
    } else if (node.offset >= 0) {
      expand(node.offset, 0);
    }
    if (node.type === 'flow-collection') {
      expand(node.start.offset, node.start.source.length);
      for (const e of node.end) {
        expand(e.offset, e.source.length);
      }
    }
  } else if (node.type === 'block-scalar') {
    for (const p of node.props) {
      if ('source' in p && typeof p.source === 'string' && p.offset >= 0) {
        expand(p.offset, p.source.length);
      }
    }
    if (node.offset >= 0) {
      expand(node.offset, node.source.length);
    }
  }

  return minOff !== Number.POSITIVE_INFINITY && maxOff >= minOff ? [minOff, maxOff] : undefined;
}

function findBlockMapItemStartOffset(item: BlockMapItem): number | undefined {
  for (const s of item.start) {
    if (s.offset >= 0) {
      return s.offset;
    }
  }
  if ('key' in item && item.key !== undefined && item.key !== null && item.key.offset >= 0) {
    return item.key.offset;
  }
  if ('sep' in item && item.sep !== undefined) {
    for (const s of item.sep) {
      if (s.offset >= 0) {
        return s.offset;
      }
    }
  }
  return undefined;
}

function computeIsolatedKeyOrderEditsFromClone(
  seqItem: BlockSeqItem,
  mapNode: CST.BlockMap,
  seqIndent: number,
  isPlay: boolean,
  astText: string,
  offsetIndex: OffsetIndex,
  placeholderBase: string,
): readonly TextEditSpec[] {
  const startOffset = findFirstTokenOffsetInSeqItem(seqItem, mapNode.offset);

  const savedPlaceholders: SavedChildSeqPlaceholder[] = [];
  const clonedMapItems: BlockMapItem[] = mapNode.items.map((item, idx) => {
    if (!isKeyedBlockMapItem(item)) {
      return { ...item, start: [...item.start] };
    }

    let clonedVal: CST.Token | undefined;
    if (item.value !== undefined) {
      if (
        (item.value.type === 'block-seq' || item.value.type === 'block-map') &&
        item.value.items.length > 0
      ) {
        let origStr: string | undefined;
        const nextItem = mapNode.items[idx + 1];
        const nextStart =
          nextItem !== undefined ? findBlockMapItemStartOffset(nextItem) : undefined;
        const seqBounds = findTokenRangeBounds(item.value);
        if (seqBounds !== undefined) {
          const sliceEnd =
            nextStart !== undefined && nextStart >= seqBounds[0] ? nextStart : seqBounds[1];
          if (sliceEnd >= seqBounds[0] && sliceEnd <= astText.length) {
            origStr = astText.slice(seqBounds[0], sliceEnd);
          }
        }
        origStr ??= CST.stringify(item.value);
        const { base, trailingSpaces } = splitTrailingHorizontalSpacesAfterNewline(origStr);
        const { core, endsWithNewline, trailingBlankNewlines } =
          splitCoreAndTrailingBlankLines(base);
        const placeholderToken = `${placeholderBase}_${savedPlaceholders.length}__`;
        savedPlaceholders.push({
          coreStr: core,
          endsWithNewline,
          placeholderToken,
        });
        const endTokens: CST.SourceToken[] = [
          ...(endsWithNewline ? [makeSyntheticSourceToken('newline', '\n')] : []),
          ...trailingBlankNewlines,
          ...(trailingSpaces.length > 0 ? [makeSyntheticSourceToken('space', trailingSpaces)] : []),
        ];
        clonedVal = {
          type: 'scalar',
          offset: -1,
          indent: 0,
          source: placeholderToken,
          end: endTokens,
        };
      } else {
        clonedVal = cloneTokenTrailingMutable(item.value);
      }
    }

    return {
      ...item,
      start: [...item.start],
      sep: [...item.sep],
      ...(clonedVal !== undefined ? { value: clonedVal } : {}),
    };
  });

  // Normalize cross-item trailing spaces ONLY across the cloned map items
  for (let i = 0; i < clonedMapItems.length - 1; i++) {
    const cur = clonedMapItems[i]!;
    const next = clonedMapItems[i + 1]!;
    const moved = isKeyedBlockMapItem(cur)
      ? cur.value !== undefined
        ? peelTrailingIndentFromToken(cur.value)
        : peelTrailingIndentSpacesFromArray(cur.sep)
      : peelTrailingIndentSpacesFromArray(cur.start);
    if (moved.length > 0) {
      next.start.unshift(...moved);
    }
  }

  if (clonedMapItems.length > 0) {
    const lastIt = clonedMapItems[clonedMapItems.length - 1]!;
    if (isKeyedBlockMapItem(lastIt)) {
      if (lastIt.value !== undefined) {
        peelTrailingIndentFromToken(lastIt.value);
      } else {
        peelTrailingIndentSpacesFromArray(lastIt.sep);
      }
    } else {
      peelTrailingIndentSpacesFromArray(lastIt.start);
    }
  }

  const clonedSeqItem: BlockSeqItem = {
    start: [...seqItem.start],
    value: {
      ...mapNode,
      items: clonedMapItems,
    },
  };

  const beforePh = CST.stringify(clonedSeqItem);
  const syntheticDoc: CST.Document = {
    type: 'document',
    offset: 0,
    start: [],
    value: {
      type: 'block-seq',
      offset: 0,
      indent: seqIndent,
      items: [clonedSeqItem],
    },
  };

  const reordered = reorderAnsibleBlockMapItems([syntheticDoc], {
    documentKind: isPlay ? 'playbook' : 'tasks',
    skipBoundaryNormalization: true,
    hasSuppressions: false,
    suppressions: NO_SUPPRESSIONS,
    offsetIndex,
  });

  if (!reordered) {
    return [];
  }

  const afterPh = CST.stringify(clonedSeqItem);
  if (afterPh === beforePh) {
    return [];
  }

  let before = beforePh;
  let after = afterPh;
  for (const sv of savedPlaceholders) {
    if (sv.endsWithNewline) {
      before = replaceLiteral(before, `${sv.placeholderToken}\n`, sv.coreStr);
      after = replaceLiteral(after, `${sv.placeholderToken}\n`, sv.coreStr);
    } else {
      before = replaceLiteral(before, sv.placeholderToken, sv.coreStr);
      after = replaceLiteral(
        after,
        `${sv.placeholderToken}\n`,
        sv.coreStr.endsWith('\n') ? sv.coreStr : `${sv.coreStr}\n`,
      );
    }
  }

  // Verify slice alignment against astText; fallback cleanly to fresh parse if ever needed
  if (astText.slice(startOffset, startOffset + before.length) !== before) {
    const freshTokens: CST.Token[] = [];
    for (const tok of new Parser().parse(astText)) {
      freshTokens.push(tok);
    }
    const lineNum = offsetIndex.positionAt(mapNode.offset).line;
    const beforeDoc = astText;
    reorderAnsibleBlockMapItems(freshTokens, {
      documentKind: isPlay ? 'playbook' : 'tasks',
      hasSuppressions: false,
      suppressions: NO_SUPPRESSIONS,
      offsetIndex,
      range: {
        start: { line: lineNum, column: 0, offset: mapNode.offset },
        end: { line: lineNum, column: 0, offset: mapNode.offset },
      },
    });
    const afterDoc = freshTokens.map((t) => CST.stringify(t)).join('');
    return computeMinimalTextEdits(beforeDoc, afterDoc);
  }

  return buildTrimmedKeyOrderEdits(before, after, startOffset, offsetIndex);
}

function buildTrimmedKeyOrderEdits(
  before: string,
  after: string,
  startOffset: number,
  offsetIndex: OffsetIndex,
): readonly TextEditSpec[] {
  const minLen = Math.min(before.length, after.length);
  let i = 0;
  let prefixStart = 0;
  while (i < minLen && before.charCodeAt(i) === after.charCodeAt(i)) {
    if (before.charCodeAt(i) === 10 /* \n */) {
      prefixStart = i + 1;
    }
    i += 1;
  }
  if (i === before.length && i === after.length) {
    return [];
  }

  const maxSuf = minLen - prefixStart;
  let suf = 0;
  let suffixLen = 0;
  while (
    suf < maxSuf &&
    before.charCodeAt(before.length - 1 - suf) === after.charCodeAt(after.length - 1 - suf)
  ) {
    suf += 1;
    const bPrev = before.length - 1 - suf;
    const aPrev = after.length - 1 - suf;
    if (
      (bPrev === prefixStart - 1 || before.charCodeAt(bPrev) === 10) &&
      (aPrev === prefixStart - 1 || after.charCodeAt(aPrev) === 10)
    ) {
      suffixLen = suf;
    }
  }

  const replaceStart = prefixStart;
  const replaceEndBefore = before.length - suffixLen;
  const replaceEndAfter = after.length - suffixLen;
  if (replaceStart === replaceEndBefore && replaceStart === replaceEndAfter) {
    return [];
  }

  return [
    {
      range: offsetIndex.rangeAt(startOffset + replaceStart, startOffset + replaceEndBefore),
      newText: after.slice(replaceStart, replaceEndAfter),
    },
  ];
}

function tryComputeSimpleKeyOrderEdits(
  seqItem: BlockSeqItem,
  mapNode: CST.BlockMap,
  astText: string,
  offsetIndex: OffsetIndex,
): readonly TextEditSpec[] | undefined {
  const items = mapNode.items;
  const n = items.length;
  if (n < 2) {
    return undefined;
  }

  let sawSeqInd = false;
  for (const s of seqItem.start) {
    if (s.type === 'seq-item-ind') {
      sawSeqInd = true;
    } else if (sawSeqInd && s.type === 'newline') {
      return undefined;
    }
  }
  const firstItem = items[0];
  if (
    !sawSeqInd ||
    firstItem === undefined ||
    firstItem.start.length !== 0 ||
    !isKeyedBlockMapItem(firstItem) ||
    firstItem.key === undefined ||
    firstItem.key === null ||
    firstItem.key.offset < 0
  ) {
    return undefined;
  }

  const firstKeyOff = firstItem.key.offset;
  const lineStart = astText.lastIndexOf('\n', firstKeyOff - 1) + 1;
  const mapIndentCol = firstKeyOff - lineStart;
  if (mapIndentCol < 2) {
    return undefined;
  }
  const indentPrefix = ' '.repeat(mapIndentCol);

  const itemStarts: number[] = new Array<number>(n);
  const ranks: number[] = new Array<number>(n);
  const order: number[] = new Array<number>(n);
  itemStarts[0] = firstKeyOff;
  ranks[0] = getAnsibleKeyRank(getScalarKeyName(firstItem.key));
  order[0] = 0;

  for (let k = 1; k < n; k++) {
    const item = items[k];
    if (
      item === undefined ||
      !isKeyedBlockMapItem(item) ||
      item.key === undefined ||
      item.key === null ||
      item.key.offset < 0
    ) {
      return undefined;
    }
    const st = findBlockMapItemStartOffset(item);
    if (
      st === undefined ||
      st <= firstKeyOff ||
      (st > 0 && astText.charCodeAt(st - 1) !== 10) ||
      astText.slice(st, st + mapIndentCol) !== indentPrefix ||
      item.key.offset !== st + mapIndentCol
    ) {
      return undefined;
    }
    itemStarts[k] = st;
    ranks[k] = getAnsibleKeyRank(getScalarKeyName(item.key));
    order[k] = k;
  }

  const bounds = findTokenRangeBounds(mapNode);
  const lastStart = itemStarts[n - 1]!;
  if (bounds === undefined || bounds[1] < lastStart + mapIndentCol || bounds[1] > astText.length) {
    return undefined;
  }

  const rawSlice = astText.slice(firstKeyOff, bounds[1]);
  const rawTail = splitTrailingHorizontalSpacesAfterNewline(rawSlice).base;
  const endOffset = firstKeyOff + rawTail.length;
  if (
    rawTail.includes('\r') ||
    rawTail.includes('#') ||
    !rawTail.endsWith('\n') ||
    rawTail.endsWith('\n\n')
  ) {
    return undefined;
  }

  const bodies: string[] = new Array<string>(n);
  for (let k = 0; k < n; k++) {
    const bStart = k === 0 ? firstKeyOff : itemStarts[k]! + mapIndentCol;
    const bEnd = k < n - 1 ? itemStarts[k + 1]! : endOffset;
    const body = astText.slice(bStart, bEnd);
    if (!body.endsWith('\n') || body.endsWith('\n\n')) {
      return undefined;
    }
    bodies[k] = body;
  }

  order.sort((a, b) => ranks[a]! - ranks[b]! || a - b);

  const parts: string[] = new Array<string>(n);
  for (let pos = 0; pos < n; pos++) {
    const idx = order[pos]!;
    parts[pos] = pos === 0 ? bodies[idx]! : indentPrefix + bodies[idx]!;
  }
  const after = parts.join('');
  if (after === rawTail) {
    return [];
  }

  return buildTrimmedKeyOrderEdits(rawTail, after, firstKeyOff, offsetIndex);
}

function populateKeyOrderQuickFixes(
  astText: string,
  offsetIndex: OffsetIndex,
  records: DiagnosticRecord[],
  activeViolations: readonly KeyOrderViolationRef[],
): void {
  if (activeViolations.length === 0) {
    return;
  }

  let placeholderBase: string | undefined;

  for (const v of activeViolations) {
    let edits = tryComputeSimpleKeyOrderEdits(v.seqItem, v.mapNode, astText, offsetIndex);
    if (edits === undefined) {
      placeholderBase ??= createUniquePlaceholderBase(astText);
      edits = computeIsolatedKeyOrderEditsFromClone(
        v.seqItem,
        v.mapNode,
        v.seqIndent,
        v.isPlay,
        astText,
        offsetIndex,
        placeholderBase,
      );
    }
    if (edits.length > 0) {
      const rec = records[v.recordIndex];
      if (rec !== undefined) {
        rec.diagnostic = {
          ...rec.diagnostic,
          quickFixes: [
            {
              title: 'Reorder keys to canonical Ansible order',
              ruleId: 'key-order',
              isPreferred: true,
              safety: 'safe',
              edits,
            },
          ],
        };
      }
    }
  }
}

function isSuppressedBySkipList(
  record: DiagnosticRecord,
  skipList: readonly string[] | undefined,
): boolean {
  if (skipList === undefined || skipList.length === 0) {
    return false;
  }
  const { ruleId } = record.diagnostic;
  for (const spec of skipList) {
    const trimmed = spec.trim();
    if (ruleId === 'key-order') {
      const lower = trimmed.toLowerCase();
      if (lower === 'key-order[play]') {
        if (record.keyOrderScope === 'play') {
          return true;
        }
        continue;
      }
      if (lower === 'key-order[task]') {
        if (record.keyOrderScope === 'task') {
          return true;
        }
        continue;
      }
    }
    if (doesRuleSpecMatch(trimmed, ruleId)) {
      return true;
    }
  }
  return false;
}

function isRecordSuppressed(
  record: DiagnosticRecord,
  suppressions: FormattingSuppressionInfo,
  options: LintOptions | undefined,
): boolean {
  const { diagnostic, headerLine } = record;
  const diagLine = diagnostic.range.start.line;
  if (suppressions.isRuleNoqaSuppressed(diagLine, diagnostic.ruleId)) {
    return true;
  }
  if (
    headerLine !== undefined &&
    headerLine !== diagLine &&
    suppressions.isRuleNoqaSuppressed(headerLine, diagnostic.ruleId)
  ) {
    return true;
  }

  if (isSuppressedBySkipList(record, options?.projectConfig?.ansibleLint?.skipList)) {
    return true;
  }

  const override = options?.ruleOverrides?.[diagnostic.ruleId];
  if (override === 'off') {
    return true;
  }
  if (override === undefined) {
    const profile = options?.profile ?? options?.projectConfig?.ansibleLint?.profile ?? 'moderate';
    if (profile === 'minimal' && !MINIMAL_PROFILE_RULES.has(diagnostic.ruleId)) {
      return true;
    }
  }
  return false;
}

function applyEffectiveSeverity(
  diagnostic: LintDiagnostic,
  options: LintOptions | undefined,
): LintDiagnostic {
  const override = options?.ruleOverrides?.[diagnostic.ruleId];
  const profile = options?.profile ?? options?.projectConfig?.ansibleLint?.profile ?? 'moderate';
  let effectiveSeverity: LintSeverity = diagnostic.severity;

  if (override !== undefined && override !== 'off') {
    effectiveSeverity = override;
  } else if (profile === 'production' && diagnostic.severity === 'warning') {
    const warnList = options?.projectConfig?.ansibleLint?.warnList;
    const isWarnListed =
      warnList !== undefined && warnList.some((w) => doesRuleSpecMatch(w, diagnostic.ruleId));
    effectiveSeverity = isWarnListed ? 'warning' : 'error';
  }

  return effectiveSeverity === diagnostic.severity
    ? diagnostic
    : { ...diagnostic, severity: effectiveSeverity };
}

/**
 * Evaluates clean-room semantic lint rules (`no-free-form`, `name[casing]`, `no-jinja-when`,
 * `jinja[spacing]`, and `key-order`) against `ast.text` using the read-only YAML CST cache.
 *
 * All generated {@link QuickFixAction} entries carry `safety: 'safe'`. Clean documents incur
 * zero extra YAML parses; `key-order` Quick-Fixes parse an isolated CST copy lazily only when
 * at least one non-suppressed `key-order` violation is present.
 *
 * @param ast Parsed {@link AnsibleDocumentAst} containing document URI, kind, and source text.
 * @param registry Static metadata registry for FQCN canonicalization.
 * @param options Optional lint profile, per-rule overrides, and discovered project config.
 * @returns Read-only array of semantic {@link LintDiagnostic} results.
 */
export function lintSemanticRules(
  ast: AnsibleDocumentAst,
  registry: IMetadataRegistry,
  options?: LintOptions,
): readonly LintDiagnostic[] {
  if (ast.kind === 'template' || ast.text.trim().length === 0) {
    return [];
  }

  if (
    options?.projectConfig !== undefined &&
    isPathExcludedByConfig(ast.uri, options.projectConfig)
  ) {
    return [];
  }

  if (ast.kind === 'unknown') {
    const heuristic = detectAnsibleDocument(ast.uri, ast.text, false);
    if (heuristic.reason.startsWith('negative-guard:')) {
      return [];
    }
  }

  let bundle: ReturnType<typeof parseYamlCstReadOnly>;
  try {
    bundle = parseYamlCstReadOnly(ast.text);
  } catch (err) {
    void err;
    return [];
  }

  if (bundle.hasDocErrors || bundle.streamErrors.length > 0) {
    return [];
  }

  const hasHash = ast.text.includes('#');
  const hasNoqa = hasHash && /noqa/i.test(ast.text);
  let suppressions = NO_SUPPRESSIONS;
  if (hasNoqa) {
    const inspection = inspectCstForSafetyAndComments(bundle.cstTokens, bundle.offsetIndex, true);
    if (inspection.hasCstError) {
      return [];
    }
    if (inspection.commentSpans.length > 0) {
      suppressions = scanFormattingSuppressions(ast.text, inspection.commentSpans);
    }
  }

  const effectiveKind = getEffectiveDocumentKind(bundle.cstTokens, ast.kind);
  const runTaskLevelRules = !VARIABLE_OR_INVENTORY_KINDS.has(effectiveKind);

  const records: DiagnosticRecord[] = [];
  const keyOrderViolations: KeyOrderViolationRef[] = [];
  const index = bundle.offsetIndex;

  // 1. Walk jinja[spacing] across all single-line value flow scalars in the stream
  if (ast.text.includes('{')) {
    for (const tok of bundle.cstTokens) {
      if (tok.type === 'document') {
        const rootOpaque = hasOpaqueTagToken(tok.start);
        scanJinjaSpacingInDocument(tok.value, rootOpaque, index, records);
      }
    }
  }

  // 2. Walk plays, tasks, handlers, and blocks for task-level semantic rules
  if (runTaskLevelRules) {
    const visitTaskSequence = (seq: CST.BlockSequence): void => {
      for (const seqItem of seq.items) {
        if (seqItem.value?.type !== 'block-map') {
          continue;
        }
        const taskMap = seqItem.value;
        const headerLine = getSeqItemStartLine(seqItem, index);
        const isBlock = isBlockTaskMap(taskMap);

        checkKeyOrderReadOnly(
          taskMap,
          seqItem,
          seq.indent,
          false,
          index,
          headerLine,
          records,
          keyOrderViolations,
        );

        for (const item of taskMap.items) {
          if (!isKeyedBlockMapItem(item)) {
            continue;
          }
          const keyName = getScalarKeyName(item.key);
          if (keyName === 'name') {
            checkNameCasingOnItem(item, index, headerLine, records);
          } else if (keyName === 'when') {
            checkNoJinjaWhenOnItem(item, index, headerLine, records);
          } else if (
            isBlock &&
            keyName !== undefined &&
            BLOCK_TASK_LIST_KEYS.has(keyName) &&
            item.value?.type === 'block-seq'
          ) {
            visitTaskSequence(item.value);
          }
        }

        if (!isBlock) {
          checkNoFreeFormOnTaskMap(taskMap, registry, index, headerLine, records);
        }
      }
    };

    const visitPlaySequence = (seq: CST.BlockSequence): void => {
      for (const seqItem of seq.items) {
        if (seqItem.value?.type !== 'block-map') {
          continue;
        }
        const playMap = seqItem.value;
        const playHeaderLine = getSeqItemStartLine(seqItem, index);

        checkKeyOrderReadOnly(
          playMap,
          seqItem,
          seq.indent,
          true,
          index,
          playHeaderLine,
          records,
          keyOrderViolations,
        );

        for (const item of playMap.items) {
          if (!isKeyedBlockMapItem(item)) {
            continue;
          }
          const keyName = getScalarKeyName(item.key);
          if (keyName === 'name') {
            checkNameCasingOnItem(item, index, playHeaderLine, records);
          } else if (keyName === 'when') {
            checkNoJinjaWhenOnItem(item, index, playHeaderLine, records);
          } else if (
            keyName !== undefined &&
            PLAY_TASK_LIST_KEYS.has(keyName) &&
            item.value?.type === 'block-seq'
          ) {
            visitTaskSequence(item.value);
          }
        }
      }
    };

    for (const tok of bundle.cstTokens) {
      if (tok.type !== 'document' || tok.value?.type !== 'block-seq') {
        continue;
      }
      const rootSeq = tok.value;
      const isPlaybook =
        effectiveKind === 'playbook' ||
        rootSeq.items.some((it) => it.value?.type === 'block-map' && isPlayBlockMap(it.value));

      if (isPlaybook) {
        visitPlaySequence(rootSeq);
      } else if (
        effectiveKind === 'tasks' ||
        effectiveKind === 'handlers' ||
        effectiveKind === 'unknown'
      ) {
        visitTaskSequence(rootSeq);
      }
    }
  }

  // 3. Filter suppressed records BEFORE lazy Quick-Fix generation for key-order
  const activeRecords: DiagnosticRecord[] = [];
  const activeKeyOrderViolations: KeyOrderViolationRef[] = [];
  const keyOrderRecordToViolation = new Map<number, KeyOrderViolationRef>();
  for (const v of keyOrderViolations) {
    keyOrderRecordToViolation.set(v.recordIndex, v);
  }

  for (let i = 0; i < records.length; i++) {
    const rec = records[i]!;
    if (isRecordSuppressed(rec, suppressions, options)) {
      continue;
    }
    const newIndex = activeRecords.length;
    activeRecords.push(rec);
    const violation = keyOrderRecordToViolation.get(i);
    if (violation !== undefined) {
      activeKeyOrderViolations.push({
        seqItem: violation.seqItem,
        mapNode: violation.mapNode,
        seqIndent: violation.seqIndent,
        isPlay: violation.isPlay,
        recordIndex: newIndex,
      });
    }
  }

  // 4. Lazily compute key-order Quick-Fixes on isolated CST clones only when violations exist
  if (activeKeyOrderViolations.length > 0) {
    populateKeyOrderQuickFixes(ast.text, index, activeRecords, activeKeyOrderViolations);
  }

  return activeRecords.map((rec) => applyEffectiveSeverity(rec.diagnostic, options));
}
