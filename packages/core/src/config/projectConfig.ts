import { isMap, isPair, isScalar, isSeq, parseDocument } from 'yaml';
import type {
  AnsibleLintProjectConfig,
  AnsibleProjectConfig,
  FormatterOptions,
  IWorkspaceFs,
  YamllintProjectConfig,
} from '../contracts/types.js';

/**
 * Candidate `.ansible-lint` configuration file paths checked in priority order
 * within each directory during upward project discovery.
 */
export const ANSIBLE_LINT_CONFIG_FILENAMES: readonly string[] = [
  '.ansible-lint',
  '.ansible-lint.yml',
  '.ansible-lint.yaml',
  '.config/ansible-lint.yml',
  '.config/ansible-lint.yaml',
];

/**
 * Candidate `.yamllint` configuration file paths checked in priority order
 * within each directory during upward project discovery.
 */
export const YAMLLINT_CONFIG_FILENAMES: readonly string[] = [
  '.yamllint',
  '.yamllint.yml',
  '.yamllint.yaml',
];

/**
 * Maximum number of parent directory steps walked upward when `workspaceRoot`
 * is undefined (or the document is outside `workspaceRoot`).
 */
const MAX_UNBOUNDED_PARENT_STEPS = 12;

/** Hard upper bound on ancestor traversal to guarantee termination. */
const MAX_ANCESTOR_STEPS = 256;

const DEFAULT_TRUTHY_ALLOWED_VALUES: readonly string[] = ['true', 'false'];

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isDrivePrefix(pathValue: string): boolean {
  return (
    pathValue.length >= 2 &&
    isAsciiLetter(pathValue.charCodeAt(0)) &&
    pathValue.charCodeAt(1) === 58 /* ':' */
  );
}

function isDriveRoot(normalizedPath: string): boolean {
  return normalizedPath.length === 3 && isDrivePrefix(normalizedPath) && normalizedPath[2] === '/';
}

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    void err;
    return raw;
  }
}

function normalizeFsPath(pathOrUri: string): string {
  if (pathOrUri.length === 0) {
    return '';
  }

  let raw = pathOrUri;
  if (raw.slice(0, 7).toLowerCase() === 'file://') {
    let rest = safeDecodeUriComponent(raw.slice(7));
    if (rest.slice(0, 10).toLowerCase() === 'localhost/') {
      rest = rest.slice(9);
    }
    if (
      rest.length >= 3 &&
      rest[0] === '/' &&
      isAsciiLetter(rest.charCodeAt(1)) &&
      rest[2] === ':' &&
      (rest.length === 3 || rest[3] === '/' || rest[3] === '\\')
    ) {
      raw = rest.slice(1);
    } else if (rest.startsWith('/')) {
      raw = rest;
    } else {
      raw = `//${rest}`;
    }
  }

  const forward = raw.replaceAll('\\', '/');
  const isUnc = forward.startsWith('//');
  const hasDrive = !isUnc && isDrivePrefix(forward);

  let prefix = '';
  let body = forward;
  let isAbsolute = false;

  if (isUnc) {
    prefix = '//';
    body = forward.slice(2);
    isAbsolute = true;
  } else if (hasDrive) {
    prefix = `${forward[0]!.toLowerCase()}:`;
    body = forward.slice(2);
    isAbsolute = true;
  } else if (forward.startsWith('/')) {
    prefix = '/';
    body = forward.slice(1);
    isAbsolute = true;
  }

  const rawParts = body.split('/');
  const stack: string[] = [];
  for (const part of rawParts) {
    if (part.length === 0 || part === '.') {
      continue;
    }
    if (part === '..') {
      if (isUnc && stack.length <= 2) {
        continue;
      }
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbsolute) {
        stack.push('..');
      }
      continue;
    }
    stack.push(part);
  }

  const joined = stack.join('/');
  if (isUnc) {
    return `//${joined}`;
  }
  if (hasDrive) {
    return joined.length > 0 ? `${prefix}/${joined}` : `${prefix}/`;
  }
  if (isAbsolute) {
    return `/${joined}`;
  }
  return joined.length > 0 ? joined : '.';
}

function dirnameFsPath(normalizedPath: string): string {
  if (normalizedPath.length === 0 || normalizedPath === '.' || normalizedPath === '/') {
    return normalizedPath || '.';
  }
  if (isDriveRoot(normalizedPath)) {
    return normalizedPath;
  }

  if (normalizedPath.startsWith('//')) {
    const rest = normalizedPath.slice(2);
    const parts = rest.split('/').filter((s) => s.length > 0);
    if (parts.length <= 2) {
      return `//${parts.join('/')}`;
    }
    return `//${parts.slice(0, -1).join('/')}`;
  }

  const lastSlash = normalizedPath.lastIndexOf('/');
  if (lastSlash < 0) {
    return '.';
  }
  if (lastSlash === 0) {
    return '/';
  }
  if (isDrivePrefix(normalizedPath) && lastSlash === 2) {
    return normalizedPath.slice(0, 3);
  }
  return normalizedPath.slice(0, lastSlash);
}

function joinFsPath(baseDir: string, relativePath: string): string {
  if (baseDir.length === 0 || baseDir === '.') {
    return normalizeFsPath(relativePath);
  }
  if (baseDir === '/' || isDriveRoot(baseDir)) {
    return normalizeFsPath(`${baseDir}${relativePath}`);
  }
  return normalizeFsPath(`${baseDir}/${relativePath}`);
}

function isDescendantOrEqual(candidateDir: string, ancestorDir: string): boolean {
  if (candidateDir === ancestorDir) {
    return true;
  }
  if (ancestorDir === '/') {
    return candidateDir.startsWith('/') && !candidateDir.startsWith('//');
  }
  if (isDriveRoot(ancestorDir)) {
    return candidateDir.startsWith(ancestorDir);
  }
  return candidateDir.startsWith(`${ancestorDir}/`);
}

function isAbsoluteFsPath(normalizedPath: string): boolean {
  return normalizedPath.startsWith('/') || isDrivePrefix(normalizedPath);
}

function buildSearchDirectories(
  startDir: string,
  workspaceRoot: string | undefined,
): readonly string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const boundedToWorkspace =
    workspaceRoot !== undefined && isDescendantOrEqual(startDir, workspaceRoot);
  const maxSteps = boundedToWorkspace ? MAX_ANCESTOR_STEPS : MAX_UNBOUNDED_PARENT_STEPS;

  let current = startDir;
  for (let step = 0; step <= maxSteps; step++) {
    if (!seen.has(current)) {
      seen.add(current);
      dirs.push(current);
    }
    if (boundedToWorkspace && current === workspaceRoot) {
      break;
    }
    const parent = dirnameFsPath(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return dirs;
}

function safeExists(fs: IWorkspaceFs, filePath: string): boolean {
  try {
    return fs.exists(filePath);
  } catch (err) {
    void err;
    return false;
  }
}

function safeReadFile(fs: IWorkspaceFs, filePath: string): string | undefined {
  try {
    return fs.readFile(filePath);
  } catch (err) {
    void err;
    return undefined;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function yamlNodeToPlainValue(node: unknown, depth = 0): unknown {
  if (node === null || node === undefined || depth > 16) {
    return undefined;
  }
  if (isScalar(node)) {
    return node.value;
  }
  if (isSeq(node)) {
    return node.items.map((item) => yamlNodeToPlainValue(item, depth + 1));
  }
  if (isMap(node)) {
    const out: Record<string, unknown> = {};
    for (const pair of node.items) {
      if (!isPair(pair)) {
        continue;
      }
      if (isScalar(pair.key) && pair.key.value !== null && pair.key.value !== undefined) {
        out[String(pair.key.value)] = yamlNodeToPlainValue(pair.value, depth + 1);
      }
    }
    return out;
  }
  return undefined;
}

function parseYamlRecord(yamlText: string): Record<string, unknown> | undefined {
  if (yamlText.trim().length === 0) {
    return undefined;
  }
  try {
    const doc = parseDocument(yamlText, { strict: false, prettyErrors: false });
    let jsValue: unknown;
    try {
      jsValue = doc.toJS({ maxAliasCount: 50 });
    } catch (err) {
      void err;
      jsValue = yamlNodeToPlainValue(doc.contents);
    }
    if (isPlainRecord(jsValue)) {
      return jsValue;
    }
    const fallbackValue = yamlNodeToPlainValue(doc.contents);
    return isPlainRecord(fallbackValue) ? fallbackValue : undefined;
  } catch (err) {
    void err;
    return undefined;
  }
}

function extractStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) {
      result.push(item);
    }
  }
  return result;
}

function mapAnsibleLintProfile(
  rawProfile: unknown,
): AnsibleLintProjectConfig['profile'] | undefined {
  if (typeof rawProfile !== 'string') {
    return undefined;
  }
  switch (rawProfile.trim().toLowerCase()) {
    case 'min':
      return 'minimal';
    case 'basic':
      return 'basic';
    case 'moderate':
    case 'safety':
    case 'shared':
      return 'moderate';
    case 'production':
      return 'production';
    default:
      return undefined;
  }
}

/**
 * Parses an `.ansible-lint` YAML document into a normalized {@link AnsibleLintProjectConfig}.
 * Never throws on empty, malformed, or partially valid YAML inputs.
 */
export function parseAnsibleLintConfig(
  yamlText: string,
  configPath?: string,
): AnsibleLintProjectConfig {
  const root = parseYamlRecord(yamlText);
  if (root === undefined) {
    return {
      ...(configPath !== undefined ? { configPath } : {}),
      skipList: [],
      warnList: [],
      enableList: [],
      writeList: [],
      writeExcludeList: [],
      excludePaths: [],
    };
  }

  const profile = mapAnsibleLintProfile(root['profile']);
  const skipList = extractStringArray(root['skip_list']);
  const warnList = extractStringArray(root['warn_list']);
  const enableList = extractStringArray(root['enable_list']);
  const writeList = extractStringArray(root['write_list']);
  const writeExcludeList = extractStringArray(root['write_exclude_list']);
  const excludePaths = extractStringArray(root['exclude_paths']);

  const rawVarNaming = root['var_naming_pattern'];
  const varNamingPattern =
    typeof rawVarNaming === 'string' && rawVarNaming.length > 0 ? rawVarNaming : undefined;

  const rawTaskPrefix = root['task_name_prefix'];
  const taskNamePrefix = typeof rawTaskPrefix === 'string' ? rawTaskPrefix : undefined;

  const rawExtraVars = root['extra_vars'];
  const extraVars = isPlainRecord(rawExtraVars) ? rawExtraVars : undefined;

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    ...(profile !== undefined ? { profile } : {}),
    skipList,
    warnList,
    enableList,
    writeList,
    writeExcludeList,
    excludePaths,
    ...(varNamingPattern !== undefined ? { varNamingPattern } : {}),
    ...(taskNamePrefix !== undefined ? { taskNamePrefix } : {}),
    ...(extraVars !== undefined ? { extraVars } : {}),
  };
}

function isRuleDisabledValue(value: unknown): boolean {
  return value === false || value === 'disable';
}

function isRuleEnabledValue(value: unknown): boolean {
  return value === true || value === 'enable';
}

function extractNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function extractPositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  return undefined;
}

function extractTruthyAllowedValues(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const values: string[] = [];
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) {
      values.push(item);
    } else if (typeof item === 'boolean') {
      values.push(item ? 'true' : 'false');
    }
  }
  return values;
}

/**
 * Parses a `.yamllint` YAML document into a normalized {@link YamllintProjectConfig},
 * omitting undefined keys to comply with `exactOptionalPropertyTypes`.
 * Never throws on empty or malformed YAML inputs.
 */
export function parseYamllintConfig(yamlText: string, configPath?: string): YamllintProjectConfig {
  const root = parseYamlRecord(yamlText);
  const rules = root !== undefined && isPlainRecord(root['rules']) ? root['rules'] : undefined;

  if (rules === undefined) {
    return configPath !== undefined ? { configPath } : {};
  }

  let lineLengthMax: number | undefined;
  let lineLengthDisabled: boolean | undefined;
  const lineLengthRule = rules['line-length'];
  if (isRuleDisabledValue(lineLengthRule)) {
    lineLengthDisabled = true;
  } else if (isRuleEnabledValue(lineLengthRule)) {
    lineLengthDisabled = false;
  } else if (isPlainRecord(lineLengthRule)) {
    lineLengthMax = extractNonNegativeInt(lineLengthRule['max']);
  }

  let indentSpaces: number | undefined;
  let indentSequences: boolean | 'whatever' | 'consistent' | undefined;
  const indentationRule = rules['indentation'];
  if (isPlainRecord(indentationRule)) {
    indentSpaces = extractPositiveInt(indentationRule['spaces']);
    const seqVal = indentationRule['indent-sequences'];
    if (seqVal === true || seqVal === false || seqVal === 'whatever' || seqVal === 'consistent') {
      indentSequences = seqVal;
    }
  }

  let truthyDisabled: boolean | undefined;
  let truthyAllowedValues: readonly string[] | undefined;
  let truthyCheckKeys: boolean | undefined;
  const truthyRule = rules['truthy'];
  if (isRuleDisabledValue(truthyRule)) {
    truthyDisabled = true;
  } else if (isRuleEnabledValue(truthyRule)) {
    truthyDisabled = false;
  } else if (isPlainRecord(truthyRule)) {
    truthyAllowedValues = extractTruthyAllowedValues(truthyRule['allowed-values']);
    if (typeof truthyRule['check-keys'] === 'boolean') {
      truthyCheckKeys = truthyRule['check-keys'];
    }
  }

  let documentStartPresent: boolean | undefined;
  let documentStartDisabled: boolean | undefined;
  const docStartRule = rules['document-start'];
  if (isRuleDisabledValue(docStartRule)) {
    documentStartDisabled = true;
  } else if (isRuleEnabledValue(docStartRule)) {
    documentStartDisabled = false;
  } else if (isPlainRecord(docStartRule)) {
    if (typeof docStartRule['present'] === 'boolean') {
      documentStartPresent = docStartRule['present'];
    }
  }

  let commentsMinSpacesFromContent: number | undefined;
  let commentsRequireStartingSpace: boolean | undefined;
  let commentsDisabled: boolean | undefined;
  const commentsRule = rules['comments'];
  if (isRuleDisabledValue(commentsRule)) {
    commentsDisabled = true;
  } else if (isRuleEnabledValue(commentsRule)) {
    commentsDisabled = false;
  } else if (isPlainRecord(commentsRule)) {
    commentsMinSpacesFromContent = extractNonNegativeInt(commentsRule['min-spaces-from-content']);
    if (typeof commentsRule['require-starting-space'] === 'boolean') {
      commentsRequireStartingSpace = commentsRule['require-starting-space'];
    }
  }

  let emptyLinesMax: number | undefined;
  let emptyLinesMaxEnd: number | undefined;
  const emptyLinesRule = rules['empty-lines'];
  if (isPlainRecord(emptyLinesRule)) {
    emptyLinesMax = extractNonNegativeInt(emptyLinesRule['max']);
    emptyLinesMaxEnd = extractNonNegativeInt(emptyLinesRule['max-end']);
  }

  let bracesMinSpacesInside: number | undefined;
  let bracesMaxSpacesInside: number | undefined;
  const bracesRule = rules['braces'];
  if (isPlainRecord(bracesRule)) {
    bracesMinSpacesInside = extractNonNegativeInt(bracesRule['min-spaces-inside']);
    bracesMaxSpacesInside = extractNonNegativeInt(bracesRule['max-spaces-inside']);
  }

  let bracketsMinSpacesInside: number | undefined;
  let bracketsMaxSpacesInside: number | undefined;
  const bracketsRule = rules['brackets'];
  if (isPlainRecord(bracketsRule)) {
    bracketsMinSpacesInside = extractNonNegativeInt(bracketsRule['min-spaces-inside']);
    bracketsMaxSpacesInside = extractNonNegativeInt(bracketsRule['max-spaces-inside']);
  }

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    ...(lineLengthMax !== undefined ? { lineLengthMax } : {}),
    ...(lineLengthDisabled !== undefined ? { lineLengthDisabled } : {}),
    ...(indentSpaces !== undefined ? { indentSpaces } : {}),
    ...(indentSequences !== undefined ? { indentSequences } : {}),
    ...(truthyDisabled !== undefined ? { truthyDisabled } : {}),
    ...(truthyAllowedValues !== undefined ? { truthyAllowedValues } : {}),
    ...(truthyCheckKeys !== undefined ? { truthyCheckKeys } : {}),
    ...(documentStartPresent !== undefined ? { documentStartPresent } : {}),
    ...(documentStartDisabled !== undefined ? { documentStartDisabled } : {}),
    ...(commentsMinSpacesFromContent !== undefined ? { commentsMinSpacesFromContent } : {}),
    ...(commentsRequireStartingSpace !== undefined ? { commentsRequireStartingSpace } : {}),
    ...(commentsDisabled !== undefined ? { commentsDisabled } : {}),
    ...(emptyLinesMax !== undefined ? { emptyLinesMax } : {}),
    ...(emptyLinesMaxEnd !== undefined ? { emptyLinesMaxEnd } : {}),
    ...(bracesMinSpacesInside !== undefined ? { bracesMinSpacesInside } : {}),
    ...(bracesMaxSpacesInside !== undefined ? { bracesMaxSpacesInside } : {}),
    ...(bracketsMinSpacesInside !== undefined ? { bracketsMinSpacesInside } : {}),
    ...(bracketsMaxSpacesInside !== undefined ? { bracketsMaxSpacesInside } : {}),
  };
}

/**
 * Discovers the closest `.ansible-lint` and `.yamllint` configuration files by walking upward
 * from the document's parent directory up to `workspaceRoot` (inclusive), or up to 12 parent
 * directories / filesystem root when `workspaceRoot` is undefined.
 *
 * `.ansible-lint` and `.yamllint` are discovered independently so a nested `.ansible-lint`
 * can inherit a higher-level `.yamllint` (or vice versa). Unreadable files degrade gracefully.
 */
export function discoverProjectConfig(
  documentPathOrUri: string,
  workspaceRoot: string | undefined,
  fs: IWorkspaceFs,
): AnsibleProjectConfig {
  const normalizedWorkspaceRoot =
    workspaceRoot !== undefined && workspaceRoot.trim().length > 0
      ? normalizeFsPath(workspaceRoot)
      : undefined;

  let normalizedDocPath = normalizeFsPath(documentPathOrUri);
  if (
    normalizedDocPath.length > 0 &&
    !isAbsoluteFsPath(normalizedDocPath) &&
    normalizedWorkspaceRoot !== undefined
  ) {
    normalizedDocPath = joinFsPath(normalizedWorkspaceRoot, normalizedDocPath);
  }

  const documentDir =
    normalizedDocPath.length > 0
      ? dirnameFsPath(normalizedDocPath)
      : (normalizedWorkspaceRoot ?? '.');

  const searchDirs = buildSearchDirectories(documentDir, normalizedWorkspaceRoot);

  let ansibleLint: AnsibleLintProjectConfig | undefined;
  let ansibleLintDir: string | undefined;
  let yamllint: YamllintProjectConfig | undefined;
  let yamllintDir: string | undefined;

  for (const dir of searchDirs) {
    if (ansibleLint === undefined) {
      for (const candidateRel of ANSIBLE_LINT_CONFIG_FILENAMES) {
        const candidatePath = joinFsPath(dir, candidateRel);
        if (!safeExists(fs, candidatePath)) {
          continue;
        }
        const content = safeReadFile(fs, candidatePath);
        if (content === undefined) {
          continue;
        }
        ansibleLint = parseAnsibleLintConfig(content, candidatePath);
        ansibleLintDir = dir;
        break;
      }
    }

    if (yamllint === undefined) {
      for (const candidateRel of YAMLLINT_CONFIG_FILENAMES) {
        const candidatePath = joinFsPath(dir, candidateRel);
        if (!safeExists(fs, candidatePath)) {
          continue;
        }
        const content = safeReadFile(fs, candidatePath);
        if (content === undefined) {
          continue;
        }
        yamllint = parseYamllintConfig(content, candidatePath);
        yamllintDir = dir;
        break;
      }
    }

    if (ansibleLint !== undefined && yamllint !== undefined) {
      break;
    }
  }

  const rootDir = ansibleLintDir ?? yamllintDir ?? normalizedWorkspaceRoot ?? documentDir;

  return {
    rootDir,
    ...(ansibleLint !== undefined ? { ansibleLint } : {}),
    ...(yamllint !== undefined ? { yamllint } : {}),
  };
}

/**
 * Linear-time non-backtracking wildcard matcher supporting `*` within a single path segment.
 * Immune to ReDoS / exponential regex backtracking.
 */
function matchWildcardSegment(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < text.length) {
    const pc = pattern.charCodeAt(pi);
    if (pi < pattern.length && pc === text.charCodeAt(ti)) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pc === 42 /* '*' */) {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern.charCodeAt(pi) === 42 /* '*' */) {
    pi++;
  }

  return pi === pattern.length;
}

/**
 * Two-pointer segment matcher supporting `**` across zero or more path segments
 * and `*` within individual segments without backtracking blowup.
 */
function matchGlobSegments(patternSegs: readonly string[], pathSegs: readonly string[]): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < pathSegs.length) {
    const pSeg = patternSegs[pi];
    const tSeg = pathSegs[ti]!;
    if (pi < patternSegs.length && pSeg !== '**' && matchWildcardSegment(pSeg!, tSeg)) {
      pi++;
      ti++;
    } else if (pi < patternSegs.length && pSeg === '**') {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < patternSegs.length && patternSegs[pi] === '**') {
    pi++;
  }

  return pi === patternSegs.length;
}

function splitNonEmptySegments(pathValue: string): readonly string[] {
  return pathValue.split('/').filter((seg) => seg.length > 0 && seg !== '.');
}

function matchesExcludeEntry(
  relativeSegs: readonly string[],
  normalizedDoc: string,
  normalizedRoot: string,
  rawEntry: string,
): boolean {
  const trimmed = rawEntry.trim();
  if (trimmed.length === 0) {
    return false;
  }

  let entry = trimmed.replaceAll('\\', '/');
  if (isDrivePrefix(entry)) {
    entry = `${entry[0]!.toLowerCase()}${entry.slice(1)}`;
  }
  let anchored = false;

  const rootPrefix =
    normalizedRoot === '/' || isDriveRoot(normalizedRoot) ? normalizedRoot : `${normalizedRoot}/`;

  if (entry.startsWith(rootPrefix)) {
    entry = entry.slice(rootPrefix.length);
    anchored = true;
  } else if (entry.startsWith('/') || isDrivePrefix(entry)) {
    const cleanAbs = normalizeFsPath(entry);
    if (
      normalizedDoc === cleanAbs ||
      (cleanAbs !== '/' && !isDriveRoot(cleanAbs) && normalizedDoc.startsWith(`${cleanAbs}/`)) ||
      (isDriveRoot(cleanAbs) && normalizedDoc.startsWith(cleanAbs))
    ) {
      return true;
    }
    if (entry.startsWith('/')) {
      while (entry.startsWith('/')) {
        entry = entry.slice(1);
      }
      anchored = true;
    } else {
      return false;
    }
  } else {
    while (entry.startsWith('./')) {
      entry = entry.slice(2);
      anchored = true;
    }
  }

  const hasTrailingSlash = entry.endsWith('/');
  while (entry.endsWith('/')) {
    entry = entry.slice(0, -1);
  }

  if (entry.length === 0) {
    return false;
  }

  const patSegs = splitNonEmptySegments(entry);
  if (patSegs.length === 0) {
    return false;
  }

  if (patSegs.length > 1) {
    anchored = true;
  }

  const hasGlob = patSegs.some((seg) => seg.includes('*'));

  if (hasTrailingSlash) {
    return anchored
      ? matchGlobSegments([...patSegs, '**'], relativeSegs)
      : matchGlobSegments(['**', ...patSegs, '**'], relativeSegs);
  }

  if (!hasGlob) {
    return anchored
      ? matchGlobSegments([...patSegs, '**'], relativeSegs)
      : matchGlobSegments(['**', ...patSegs, '**'], relativeSegs);
  }

  if (anchored || patSegs[0] === '**') {
    return matchGlobSegments(patSegs, relativeSegs);
  }

  return matchGlobSegments(['**', ...patSegs], relativeSegs);
}

/**
 * Checks whether `documentPathOrUri` is excluded by `config.ansibleLint.excludePaths`
 * relative to `config.rootDir`.
 *
 * Supports trailing `/` directory prefixes (`.cache/`, `tests/fixtures/`), bare
 * directory/file names, and `*` / `**` globs using linear-time non-backtracking
 * segment and wildcard matching.
 */
export function isPathExcludedByConfig(
  documentPathOrUri: string,
  config: AnsibleProjectConfig,
): boolean {
  const excludePaths = config.ansibleLint?.excludePaths;
  if (!excludePaths || excludePaths.length === 0) {
    return false;
  }

  const normalizedRoot = normalizeFsPath(config.rootDir);
  const normalizedDoc = normalizeFsPath(documentPathOrUri);
  if (normalizedDoc.length === 0) {
    return false;
  }

  let relativePath: string;
  if (!isAbsoluteFsPath(normalizedDoc)) {
    relativePath = normalizedDoc;
  } else if (normalizedRoot === '/') {
    if (!normalizedDoc.startsWith('/')) {
      return false;
    }
    relativePath = normalizedDoc.slice(1);
  } else if (isDriveRoot(normalizedRoot)) {
    if (!normalizedDoc.startsWith(normalizedRoot)) {
      return false;
    }
    relativePath = normalizedDoc.slice(normalizedRoot.length);
  } else if (normalizedDoc === normalizedRoot) {
    return false;
  } else if (normalizedDoc.startsWith(`${normalizedRoot}/`)) {
    relativePath = normalizedDoc.slice(normalizedRoot.length + 1);
  } else {
    return false;
  }

  const relativeSegs = splitNonEmptySegments(relativePath);
  if (relativeSegs.length === 0) {
    return false;
  }

  for (const entry of excludePaths) {
    if (matchesExcludeEntry(relativeSegs, normalizedDoc, normalizedRoot, entry)) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves effective {@link FormatterOptions} by combining baseline Ansible Lens defaults,
 * fallback `userSettings` (`ansibleLens.*`), discovered `.yamllint` overrides, and
 * `.ansible-lint` `skip_list` rule overrides.
 *
 * Precedence order for formatting style options:
 * `.ansible-lint` `skip_list` > `.yamllint` rules > `userSettings` fallback > base defaults.
 *
 * Control/context fields (`enabled`, `hasWorkspaceAnsibleCfg`, `forcedKind`, `range`,
 * `projectConfig`) are always preserved from `userSettings` / `projectConfig`.
 */
export function resolveFormatterOptions(
  projectConfig: AnsibleProjectConfig | undefined,
  userSettings?: Partial<FormatterOptions>,
): FormatterOptions {
  const effectiveProjectConfig = projectConfig ?? userSettings?.projectConfig;
  const yamllint = effectiveProjectConfig?.yamllint;
  const skipSet = new Set(effectiveProjectConfig?.ansibleLint?.skipList ?? []);

  let indentSize = extractPositiveInt(userSettings?.indentSize) ?? 2;
  let indentSequences = userSettings?.indentSequences ?? true;
  let documentStart = userSettings?.documentStart ?? true;
  let keyOrder = userSettings?.keyOrder ?? true;
  let jinjaSpacing = userSettings?.jinjaSpacing ?? true;
  let truthy = userSettings?.truthy ?? true;
  let truthyAllowedValues: readonly string[] =
    userSettings?.truthyAllowedValues ?? DEFAULT_TRUTHY_ALLOWED_VALUES;
  let commentsRequireSpace = userSettings?.commentsRequireSpace ?? true;
  let commentsMinSpacesFromContent =
    extractNonNegativeInt(userSettings?.commentsMinSpacesFromContent) ?? 1;
  let bracesSpacesInside = extractNonNegativeInt(userSettings?.bracesSpacesInside) ?? 1;
  let bracketsSpacesInside = extractNonNegativeInt(userSettings?.bracketsSpacesInside) ?? 0;
  let emptyLinesMax = extractNonNegativeInt(userSettings?.emptyLinesMax) ?? 1;
  let lineLength = extractNonNegativeInt(userSettings?.lineLength) ?? 160;

  if (yamllint !== undefined) {
    if (yamllint.lineLengthDisabled === true) {
      lineLength = 0;
    } else if (yamllint.lineLengthMax !== undefined && yamllint.lineLengthMax >= 0) {
      lineLength = yamllint.lineLengthMax;
    }

    if (
      yamllint.indentSpaces !== undefined &&
      Number.isInteger(yamllint.indentSpaces) &&
      yamllint.indentSpaces > 0
    ) {
      indentSize = yamllint.indentSpaces;
    }

    if (yamllint.indentSequences !== undefined) {
      indentSequences = yamllint.indentSequences !== false;
    }

    if (yamllint.truthyDisabled === true) {
      truthy = false;
    } else if (yamllint.truthyDisabled === false) {
      truthy = true;
    }

    if (yamllint.truthyAllowedValues !== undefined) {
      truthyAllowedValues = [...yamllint.truthyAllowedValues];
    }

    if (yamllint.documentStartDisabled === true) {
      documentStart = false;
    } else if (yamllint.documentStartPresent !== undefined) {
      documentStart = yamllint.documentStartPresent;
    } else if (yamllint.documentStartDisabled === false) {
      documentStart = true;
    }

    if (yamllint.commentsDisabled === true) {
      commentsRequireSpace = false;
    } else if (yamllint.commentsRequireStartingSpace !== undefined) {
      commentsRequireSpace = yamllint.commentsRequireStartingSpace;
    } else if (yamllint.commentsDisabled === false) {
      commentsRequireSpace = true;
    }

    if (
      yamllint.commentsMinSpacesFromContent !== undefined &&
      yamllint.commentsMinSpacesFromContent >= 0
    ) {
      commentsMinSpacesFromContent = yamllint.commentsMinSpacesFromContent;
    }

    if (yamllint.emptyLinesMax !== undefined && yamllint.emptyLinesMax >= 0) {
      emptyLinesMax = yamllint.emptyLinesMax;
    }

    if (yamllint.bracesMaxSpacesInside !== undefined) {
      bracesSpacesInside = yamllint.bracesMaxSpacesInside === 0 ? 0 : 1;
    } else if (
      yamllint.bracesMinSpacesInside !== undefined &&
      yamllint.bracesMinSpacesInside >= 1
    ) {
      bracesSpacesInside = 1;
    }

    if (yamllint.bracketsMaxSpacesInside !== undefined) {
      bracketsSpacesInside = yamllint.bracketsMaxSpacesInside === 0 ? 0 : 1;
    } else if (
      yamllint.bracketsMinSpacesInside !== undefined &&
      yamllint.bracketsMinSpacesInside >= 1
    ) {
      bracketsSpacesInside = 1;
    }
  }

  if (skipSet.has('yaml') || skipSet.has('yaml[comments]')) {
    commentsRequireSpace = false;
  }
  if (skipSet.has('yaml') || skipSet.has('yaml[truthy]')) {
    truthy = false;
  }
  if (skipSet.has('yaml') || skipSet.has('yaml[document-start]')) {
    documentStart = false;
  }
  if (
    skipSet.has('key-order') ||
    (skipSet.has('key-order[task]') && skipSet.has('key-order[play]'))
  ) {
    keyOrder = false;
  }
  if (skipSet.has('jinja') || skipSet.has('jinja[spacing]')) {
    jinjaSpacing = false;
  }

  return {
    ...(userSettings?.enabled !== undefined ? { enabled: userSettings.enabled } : {}),
    indentSize,
    indentSequences,
    documentStart,
    keyOrder,
    jinjaSpacing,
    truthy,
    truthyAllowedValues,
    commentsRequireSpace,
    commentsMinSpacesFromContent,
    bracesSpacesInside,
    bracketsSpacesInside,
    emptyLinesMax,
    lineLength,
    ...(userSettings?.hasWorkspaceAnsibleCfg !== undefined
      ? { hasWorkspaceAnsibleCfg: userSettings.hasWorkspaceAnsibleCfg }
      : {}),
    ...(userSettings?.forcedKind !== undefined ? { forcedKind: userSettings.forcedKind } : {}),
    ...(effectiveProjectConfig !== undefined ? { projectConfig: effectiveProjectConfig } : {}),
    ...(userSettings?.range !== undefined ? { range: userSettings.range } : {}),
  };
}
