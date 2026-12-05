/**
 * Clean-room Jinja2 expression & statement spacing formatter for single-line YAML scalars.
 *
 * Implements `ansible-lint` `jinja[spacing]` rules while preserving outer YAML scalar quotes,
 * internal string literals (including YAML-escaped quotes), `{% raw %}...{% endraw %}` blocks,
 * `{# ... #}` comments, multiline/unclosed blocks, binary `~` scalars, and numeric dot access.
 *
 * Strictly linear character scanning — zero ReDoS regexes, zero external runtime dependencies.
 */

type JinjaTokenType = 'ident' | 'number' | 'string' | 'operator' | 'punctuation' | 'unknown';

interface ExprToken {
  readonly type: JinjaTokenType;
  readonly logicalValue: string;
  readonly rawValue: string;
}

type TokenRole =
  | 'value'
  | 'keywordOp'
  | 'stmtKeyword'
  | 'binaryOp'
  | 'unaryOp'
  | 'openParen'
  | 'closeParen'
  | 'openBracket'
  | 'closeBracket'
  | 'openBrace'
  | 'closeBrace'
  | 'dot'
  | 'comma'
  | 'dictColon'
  | 'sliceColon'
  | 'kwargEq'
  | 'assignEq';

interface ScalarView {
  readonly outerOpen: string;
  readonly outerClose: string;
  readonly logicalText: string;
  sliceRaw(start: number, end: number): string;
}

const OPERATOR_OR_CLAUSE_KEYWORDS = new Set(['and', 'or', 'not', 'in', 'is', 'if', 'else', 'elif']);

const STATEMENT_KEYWORDS = new Set([
  'for',
  'endfor',
  'endif',
  'set',
  'endset',
  'with',
  'endwith',
  'without',
  'as',
  'from',
  'import',
  'include',
  'block',
  'endblock',
  'macro',
  'endmacro',
  'call',
  'endcall',
  'filter',
  'endfilter',
  'ignore',
  'missing',
  'context',
  'scoped',
  'recursive',
]);

const TWO_CHAR_OPS = new Set(['==', '!=', '<=', '>=', '//', '**', '|>', '~=']);
const SINGLE_CHAR_OPS = new Set(['+', '-', '*', '/', '%', '<', '>', '|', '~', '=']);
const PUNCTUATION_CHARS = new Set(['(', ')', '[', ']', '{', '}', '.', ',', ':']);

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isAsciiDigit(ch);
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function parseHexEscape(text: string, start: number, digitCount: number): string | undefined {
  if (start + digitCount > text.length) {
    return undefined;
  }
  let value = 0;
  for (let i = 0; i < digitCount; i++) {
    const ch = text[start + i] ?? '';
    if (!isHexDigit(ch)) {
      return undefined;
    }
    value = value * 16 + Number.parseInt(ch, 16);
  }
  if (value > 0x10ffff) {
    return undefined;
  }
  return String.fromCodePoint(value);
}

function unpackYamlScalar(rawScalar: string): ScalarView {
  const len = rawScalar.length;

  // Single-quoted YAML scalar: '...' with '' escaping
  if (len >= 2 && rawScalar.startsWith("'") && rawScalar.endsWith("'")) {
    const logicalChars: string[] = [];
    const rawChunks: string[] = [];
    let validSingleQuoted = true;
    let i = 1;
    while (i < len - 1) {
      const ch = rawScalar[i] ?? '';
      if (ch === "'") {
        if (i + 1 < len - 1 && rawScalar[i + 1] === "'") {
          logicalChars.push("'");
          rawChunks.push("''");
          i += 2;
          continue;
        }
        validSingleQuoted = false;
        break;
      }
      logicalChars.push(ch);
      rawChunks.push(ch);
      i += 1;
    }
    if (validSingleQuoted) {
      const logicalText = logicalChars.join('');
      return {
        outerOpen: "'",
        outerClose: "'",
        logicalText,
        sliceRaw(start: number, end: number): string {
          return rawChunks.slice(start, end).join('');
        },
      };
    }
  }

  // Double-quoted YAML scalar: "..." with backslash escaping
  if (len >= 2 && rawScalar.startsWith('"') && rawScalar.endsWith('"')) {
    const logicalChars: string[] = [];
    const rawChunks: string[] = [];
    let validDoubleQuoted = true;
    let i = 1;
    while (i < len - 1) {
      const ch = rawScalar[i] ?? '';
      if (ch === '"') {
        validDoubleQuoted = false;
        break;
      }
      if (ch === '\\') {
        if (i + 1 >= len - 1) {
          validDoubleQuoted = false;
          break;
        }
        const esc = rawScalar[i + 1] ?? '';
        let decoded: string | undefined;
        let step = 2;
        switch (esc) {
          case '"':
            decoded = '"';
            break;
          case '\\':
            decoded = '\\';
            break;
          case '/':
            decoded = '/';
            break;
          case 'n':
            decoded = '\n';
            break;
          case 'r':
            decoded = '\r';
            break;
          case 't':
            decoded = '\t';
            break;
          case '0':
            decoded = '\0';
            break;
          case 'a':
            decoded = '\x07';
            break;
          case 'b':
            decoded = '\b';
            break;
          case 'e':
            decoded = '\x1b';
            break;
          case 'f':
            decoded = '\f';
            break;
          case 'v':
            decoded = '\v';
            break;
          case ' ':
            decoded = ' ';
            break;
          case '\n':
            decoded = '\n';
            break;
          case '\r':
            if (i + 2 < len - 1 && rawScalar[i + 2] === '\n') {
              step = 3;
            }
            decoded = '\n';
            break;
          case 'x': {
            const hex = parseHexEscape(rawScalar, i + 2, 2);
            if (hex !== undefined) {
              decoded = hex;
              step = 4;
            }
            break;
          }
          case 'u': {
            const hex = parseHexEscape(rawScalar, i + 2, 4);
            if (hex !== undefined) {
              decoded = hex;
              step = 6;
            }
            break;
          }
          case 'U': {
            const hex = parseHexEscape(rawScalar, i + 2, 8);
            if (hex !== undefined) {
              decoded = hex;
              step = 10;
            }
            break;
          }
          default:
            decoded = esc;
            break;
        }
        const rawSlice = rawScalar.slice(i, i + step);
        const charText = decoded ?? esc;
        if (charText.length === 1) {
          logicalChars.push(charText);
          rawChunks.push(rawSlice);
        } else {
          // Handle surrogate pairs cleanly while keeping 1:1 logical index mapping
          logicalChars.push(charText[0] ?? '');
          rawChunks.push(rawSlice);
          for (let k = 1; k < charText.length; k++) {
            logicalChars.push(charText[k] ?? '');
            rawChunks.push('');
          }
        }
        i += step;
        continue;
      }
      logicalChars.push(ch);
      rawChunks.push(ch);
      i += 1;
    }
    if (validDoubleQuoted) {
      const logicalText = logicalChars.join('');
      return {
        outerOpen: '"',
        outerClose: '"',
        logicalText,
        sliceRaw(start: number, end: number): string {
          return rawChunks.slice(start, end).join('');
        },
      };
    }
  }

  return {
    outerOpen: '',
    outerClose: '',
    logicalText: rawScalar,
    sliceRaw(start: number, end: number): string {
      return rawScalar.slice(start, end);
    },
  };
}

function scanNumericLiteral(content: string, start: number): number {
  const len = content.length;
  let i = start;
  const first = content[i] ?? '';
  const second = content[i + 1] ?? '';

  // Hex / Octal / Binary integer literals (0x..., 0o..., 0b...)
  if (
    first === '0' &&
    (second === 'x' ||
      second === 'X' ||
      second === 'o' ||
      second === 'O' ||
      second === 'b' ||
      second === 'B')
  ) {
    i += 2;
    while (i < len && (isHexDigit(content[i] ?? '') || content[i] === '_')) {
      i += 1;
    }
    return i;
  }

  while (i < len && (isAsciiDigit(content[i] ?? '') || content[i] === '_')) {
    i += 1;
  }

  // Fractional part only when '.' is followed by a digit (so `1.bit_length()` keeps `.` separate)
  if (content[i] === '.' && isAsciiDigit(content[i + 1] ?? '')) {
    i += 1;
    while (i < len && (isAsciiDigit(content[i] ?? '') || content[i] === '_')) {
      i += 1;
    }
  }

  // Scientific notation exponent ([eE][+-]?[0-9_]+)
  if (content[i] === 'e' || content[i] === 'E') {
    let expPos = i + 1;
    if (content[expPos] === '+' || content[expPos] === '-') {
      expPos += 1;
    }
    if (expPos < len && isAsciiDigit(content[expPos] ?? '')) {
      i = expPos + 1;
      while (i < len && (isAsciiDigit(content[i] ?? '') || content[i] === '_')) {
        i += 1;
      }
    }
  }

  return i;
}

interface TokenizeExprResult {
  readonly tokens: readonly ExprToken[];
  readonly balanced: boolean;
  readonly hasTilde: boolean;
  readonly hasNumericDotAccess: boolean;
  readonly hasUnknownOrDanglingError: boolean;
}

function tokenizeExpression(
  logicalContent: string,
  scalar: ScalarView,
  contentBaseOffset: number,
): TokenizeExprResult {
  const tokens: ExprToken[] = [];
  const bracketStack: string[] = [];
  const len = logicalContent.length;
  let i = 0;
  let balanced = true;
  let hasTilde = false;
  let hasNumericDotAccess = false;
  let hasUnknown = false;

  while (i < len) {
    const ch = logicalContent[i] ?? '';
    if (isWhitespace(ch)) {
      i += 1;
      continue;
    }

    // String literal (preserved verbatim via sliceRaw)
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        const cur = logicalContent[i] ?? '';
        if (cur === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (cur === quote) {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        balanced = false;
      }
      tokens.push({
        type: 'string',
        logicalValue: logicalContent.slice(start, i),
        rawValue: scalar.sliceRaw(contentBaseOffset + start, contentBaseOffset + i),
      });
      continue;
    }

    // Numeric literal (only when NOT preceded by '.' dot access)
    const prevTok = tokens[tokens.length - 1];
    if (isAsciiDigit(ch)) {
      if (prevTok?.type === 'punctuation' && prevTok.logicalValue === '.') {
        const beforeDot = tokens[tokens.length - 2];
        if (
          beforeDot !== undefined &&
          (beforeDot.type === 'ident' ||
            beforeDot.type === 'number' ||
            beforeDot.logicalValue === ')' ||
            beforeDot.logicalValue === ']' ||
            beforeDot.logicalValue === '}')
        ) {
          hasNumericDotAccess = true;
        }
      }
      const end = scanNumericLiteral(logicalContent, i);
      const val = logicalContent.slice(i, end);
      tokens.push({ type: 'number', logicalValue: val, rawValue: val });
      i = end;
      continue;
    }

    // Identifier
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(logicalContent[i] ?? '')) {
        i += 1;
      }
      const val = logicalContent.slice(start, i);
      tokens.push({ type: 'ident', logicalValue: val, rawValue: val });
      continue;
    }

    // Two-character operators
    const two = logicalContent.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      if (two === '~=') {
        hasTilde = true;
      }
      tokens.push({ type: 'operator', logicalValue: two, rawValue: two });
      i += 2;
      continue;
    }

    // Single-character operators
    if (SINGLE_CHAR_OPS.has(ch)) {
      if (ch === '~') {
        hasTilde = true;
      }
      tokens.push({ type: 'operator', logicalValue: ch, rawValue: ch });
      i += 1;
      continue;
    }

    // Punctuation
    if (PUNCTUATION_CHARS.has(ch)) {
      if (ch === '(' || ch === '[' || ch === '{') {
        bracketStack.push(ch);
      } else if (ch === ')' || ch === ']' || ch === '}') {
        const expected = ch === ')' ? '(' : ch === ']' ? '[' : '{';
        const top = bracketStack.pop();
        if (top !== expected) {
          balanced = false;
        }
      }
      tokens.push({ type: 'punctuation', logicalValue: ch, rawValue: ch });
      i += 1;
      continue;
    }

    // Unknown/invalid character
    hasUnknown = true;
    tokens.push({ type: 'unknown', logicalValue: ch, rawValue: ch });
    i += 1;
  }

  if (bracketStack.length > 0) {
    balanced = false;
  }

  // Check for dangling binary/unary operators right before closing delimiters or end of expression
  let hasDanglingOp = false;
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const next = tokens[idx + 1];
    const endsOperand =
      next === undefined ||
      next.logicalValue === ')' ||
      next.logicalValue === ']' ||
      next.logicalValue === '}';
    if (
      endsOperand &&
      (tok.type === 'operator' || (tok.type === 'punctuation' && tok.logicalValue === '.'))
    ) {
      hasDanglingOp = true;
      break;
    }
  }

  return {
    tokens,
    balanced,
    hasTilde,
    hasNumericDotAccess,
    hasUnknownOrDanglingError: hasUnknown || hasDanglingOp,
  };
}

function isUnaryPosition(prevRole: TokenRole | undefined): boolean {
  return (
    prevRole === undefined ||
    prevRole === 'binaryOp' ||
    prevRole === 'unaryOp' ||
    prevRole === 'keywordOp' ||
    prevRole === 'stmtKeyword' ||
    prevRole === 'openParen' ||
    prevRole === 'openBracket' ||
    prevRole === 'openBrace' ||
    prevRole === 'comma' ||
    prevRole === 'dictColon' ||
    prevRole === 'sliceColon' ||
    prevRole === 'kwargEq' ||
    prevRole === 'assignEq'
  );
}

function classifyRole(
  tok: ExprToken,
  nextTok: ExprToken | undefined,
  prevRole: TokenRole | undefined,
  containerStack: readonly ('(' | '[' | '{')[],
): TokenRole {
  const top = containerStack[containerStack.length - 1];
  const inParens = top === '(';

  if (tok.type === 'number' || tok.type === 'string') {
    return 'value';
  }

  if (tok.type === 'ident') {
    if (prevRole === 'dot') {
      return 'value';
    }
    if (inParens && nextTok?.logicalValue === '=') {
      return 'value';
    }
    if (OPERATOR_OR_CLAUSE_KEYWORDS.has(tok.logicalValue)) {
      return 'keywordOp';
    }
    if (STATEMENT_KEYWORDS.has(tok.logicalValue)) {
      return 'stmtKeyword';
    }
    return 'value';
  }

  if (tok.type === 'punctuation') {
    switch (tok.logicalValue) {
      case '(':
        return 'openParen';
      case ')':
        return 'closeParen';
      case '[':
        return 'openBracket';
      case ']':
        return 'closeBracket';
      case '{':
        return 'openBrace';
      case '}':
        return 'closeBrace';
      case '.':
        return 'dot';
      case ',':
        return 'comma';
      case ':':
        return top === '[' ? 'sliceColon' : 'dictColon';
      default:
        return 'value';
    }
  }

  if (tok.type === 'operator') {
    if (tok.logicalValue === '=') {
      return inParens ? 'kwargEq' : 'assignEq';
    }
    if (
      (tok.logicalValue === '-' ||
        tok.logicalValue === '+' ||
        tok.logicalValue === '*' ||
        tok.logicalValue === '**') &&
      isUnaryPosition(prevRole)
    ) {
      return 'unaryOp';
    }
    return 'binaryOp';
  }

  return 'value';
}

function needsSpaceBetween(prevRole: TokenRole | undefined, currRole: TokenRole): boolean {
  if (prevRole === undefined) {
    return false;
  }
  if (prevRole === 'openParen' || prevRole === 'openBracket' || prevRole === 'openBrace') {
    return false;
  }
  if (currRole === 'closeParen' || currRole === 'closeBracket' || currRole === 'closeBrace') {
    return false;
  }
  if (prevRole === 'dot' || currRole === 'dot') {
    return false;
  }
  if (currRole === 'comma') {
    return false;
  }
  if (prevRole === 'comma') {
    return true;
  }
  if (prevRole === 'unaryOp') {
    return false;
  }
  if (prevRole === 'kwargEq' || currRole === 'kwargEq') {
    return false;
  }
  if (prevRole === 'assignEq' || currRole === 'assignEq') {
    return true;
  }
  if (prevRole === 'sliceColon' || currRole === 'sliceColon') {
    return false;
  }
  if (currRole === 'dictColon') {
    return false;
  }
  if (prevRole === 'dictColon') {
    return true;
  }
  if (currRole === 'openParen') {
    return !(prevRole === 'value' || prevRole === 'closeParen' || prevRole === 'closeBracket');
  }
  if (currRole === 'openBracket') {
    return !(
      prevRole === 'value' ||
      prevRole === 'closeParen' ||
      prevRole === 'closeBracket' ||
      prevRole === 'closeBrace'
    );
  }
  return true;
}

function formatExpressionTokens(tokens: readonly ExprToken[]): string {
  const containerStack: ('(' | '[' | '{')[] = [];
  const parts: string[] = [];
  let prevRole: TokenRole | undefined;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const nextTok = tokens[i + 1];
    const role = classifyRole(tok, nextTok, prevRole, containerStack);

    if (needsSpaceBetween(prevRole, role)) {
      parts.push(' ');
    }
    parts.push(tok.rawValue);

    if (role === 'openParen') {
      containerStack.push('(');
    } else if (role === 'openBracket') {
      containerStack.push('[');
    } else if (role === 'openBrace') {
      containerStack.push('{');
    } else if (
      (role === 'closeParen' || role === 'closeBracket' || role === 'closeBrace') &&
      containerStack.length > 0
    ) {
      containerStack.pop();
    }

    prevRole = role;
  }

  return parts.join('');
}

interface ParsedBlockChunk {
  readonly kind: 'literal' | 'tag';
  readonly rawText: string;
  readonly openDelim?: string;
  readonly closeDelim?: string;
  readonly formattedInner?: string;
}

function isRawTagContent(content: string, tagName: 'raw' | 'endraw'): boolean {
  return content.trim() === tagName;
}

function findMatchingRawCloseEnd(logicalText: string, fromIdx: number): number | undefined {
  const len = logicalText.length;
  let i = fromIdx;
  while (i < len) {
    if (logicalText[i] === '{' && logicalText[i + 1] === '%') {
      const start = i;
      let cursor = i + 2;
      if (logicalText[cursor] === '-' || logicalText[cursor] === '+') {
        cursor += 1;
      }
      const closeIdx = logicalText.indexOf('%}', cursor);
      if (closeIdx === -1) {
        return undefined;
      }
      const contentEnd =
        closeIdx > cursor && logicalText[closeIdx - 1] === '-' ? closeIdx - 1 : closeIdx;
      const content = logicalText.slice(cursor, contentEnd);
      if (isRawTagContent(content, 'endraw')) {
        return closeIdx + 2;
      }
      i = Math.max(closeIdx + 2, start + 2);
      continue;
    }
    i += 1;
  }
  return undefined;
}

/**
 * Normalizes Jinja2 spacing inside a single-line YAML scalar (preserving outer `'...'` or
 * `"..."` delimiters, or unquoted plain text).
 *
 * Follows `ansible-lint` `jinja[spacing]` semantics:
 * - Normalizes `{{ expr }}`, `{{- expr -}}`, `{% stmt %}`, and `{%- stmt -%}` symmetrically.
 * - Spaces binary operators (`|`, `==`, `!=`, `>=`, `<=`, `+`, `-`, `*`, `/`, `//`, `%`, `**`, `<`, `>`),
 *   commas, assignment `=`, and dict literal `: `, while keeping unary `-`, scientific notation (`1e-5`),
 *   dotted access, indexing/slicing, and function call keyword-argument `=` tight.
 * - Preserves `{% raw %}...{% endraw %}`, `{# ... #}` comments, string literals inside Jinja,
 *   multiline/unclosed blocks, and `#5102` `{ {{- ... -}} }` spacing verbatim.
 * - Skips formatting the scalar if any active Jinja block uses binary `~` concatenation or
 *   numeric dot access (`foo.0.bar`).
 *
 * @param rawScalar Raw YAML scalar text (including outer quotes if quoted) or single-line text.
 * @returns Formatted scalar text with identical outer YAML scalar delimiters.
 */
export function formatJinjaSpacingInScalar(rawScalar: string): string {
  if (!rawScalar.includes('{')) {
    return rawScalar;
  }

  const scalar = unpackYamlScalar(rawScalar);
  const text = scalar.logicalText;
  const len = text.length;
  const chunks: ParsedBlockChunk[] = [];

  let literalStart = 0;
  let i = 0;

  while (i < len) {
    const ch = text[i];
    if (ch !== '{') {
      i += 1;
      continue;
    }

    const next = text[i + 1];
    if (next !== '{' && next !== '%' && next !== '#') {
      i += 1;
      continue;
    }

    const blockStart = i;

    // Comment block: {# ... #} — always left verbatim
    if (next === '#') {
      const closeIdx = text.indexOf('#}', blockStart + 2);
      if (closeIdx === -1) {
        // Unclosed comment: leave remainder verbatim
        break;
      }
      const blockEnd = closeIdx + 2;
      if (blockStart > literalStart) {
        chunks.push({ kind: 'literal', rawText: scalar.sliceRaw(literalStart, blockStart) });
      }
      chunks.push({ kind: 'literal', rawText: scalar.sliceRaw(blockStart, blockEnd) });
      literalStart = blockEnd;
      i = blockEnd;
      continue;
    }

    const isExpr = next === '{';
    const closeChar0 = isExpr ? '}' : '%';
    const closeChar1 = '}';

    let openDelim = isExpr ? '{{' : '{%';
    let contentStart = blockStart + 2;
    if (contentStart < len && text[contentStart] === '-') {
      openDelim += '-';
      contentStart += 1;
    } else if (!isExpr && contentStart < len && text[contentStart] === '+') {
      openDelim += '+';
      contentStart += 1;
    }

    // Scan to matching closing delimiter, respecting string quotes and brace nesting
    let cursor = contentStart;
    let inQuote: '"' | "'" | undefined;
    let braceDepth = 0;
    let closeStart = -1;

    while (cursor < len) {
      const cur = text[cursor] ?? '';
      if (inQuote !== undefined) {
        if (cur === '\\' && cursor + 1 < len) {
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

      if (cur === closeChar0 && text[cursor + 1] === closeChar1) {
        if (braceDepth > 0 && isExpr) {
          // Closing brace belongs to an inner dict literal `{ ... }`
          braceDepth -= 1;
          cursor += 1;
          continue;
        }
        closeStart = cursor;
        break;
      }

      if (cur === '}' && braceDepth > 0) {
        braceDepth -= 1;
        cursor += 1;
        continue;
      }

      cursor += 1;
    }

    // Unclosed block: leave remainder verbatim
    if (closeStart === -1) {
      break;
    }

    const blockEnd = closeStart + 2;
    let closeDelim = isExpr ? '}}' : '%}';
    let contentEnd = closeStart;
    if (contentEnd > contentStart && text[contentEnd - 1] === '-') {
      closeDelim = '-' + closeDelim;
      contentEnd -= 1;
    }

    const rawBlockSlice = scalar.sliceRaw(blockStart, blockEnd);
    const logicalContent = text.slice(contentStart, contentEnd);

    // Track {% raw %} / {% endraw %} regions verbatim
    if (!isExpr && isRawTagContent(logicalContent, 'raw')) {
      const rawEnd = findMatchingRawCloseEnd(text, blockEnd);
      const verbatimEnd = rawEnd ?? len;
      if (blockStart > literalStart) {
        chunks.push({ kind: 'literal', rawText: scalar.sliceRaw(literalStart, blockStart) });
      }
      chunks.push({ kind: 'literal', rawText: scalar.sliceRaw(blockStart, verbatimEnd) });
      literalStart = verbatimEnd;
      i = verbatimEnd;
      continue;
    }

    // Multiline blocks (in logical or raw text) stay verbatim
    if (
      rawBlockSlice.includes('\n') ||
      rawBlockSlice.includes('\r') ||
      logicalContent.includes('\n') ||
      logicalContent.includes('\r')
    ) {
      if (blockStart > literalStart) {
        chunks.push({ kind: 'literal', rawText: scalar.sliceRaw(literalStart, blockStart) });
      }
      chunks.push({ kind: 'literal', rawText: rawBlockSlice });
      literalStart = blockEnd;
      i = blockEnd;
      continue;
    }

    const tokenized = tokenizeExpression(logicalContent, scalar, contentStart);

    // Binary tilde concatenation (~) or numeric dot access (foo.0.bar): skip formatting the whole scalar
    if (tokenized.hasTilde || tokenized.hasNumericDotAccess) {
      return rawScalar;
    }

    if (blockStart > literalStart) {
      chunks.push({ kind: 'literal', rawText: scalar.sliceRaw(literalStart, blockStart) });
    }

    // Leave empty tags ({{}}, {%%}, {{- -}}), unbalanced tags, or malformed tags verbatim
    if (
      tokenized.tokens.length === 0 ||
      !tokenized.balanced ||
      tokenized.hasUnknownOrDanglingError
    ) {
      chunks.push({ kind: 'literal', rawText: rawBlockSlice });
    } else {
      const formattedInner = formatExpressionTokens(tokenized.tokens);
      chunks.push({
        kind: 'tag',
        rawText: rawBlockSlice,
        openDelim,
        closeDelim,
        formattedInner,
      });
    }

    literalStart = blockEnd;
    i = blockEnd;
  }

  if (literalStart < len) {
    chunks.push({ kind: 'literal', rawText: scalar.sliceRaw(literalStart, len) });
  }

  const body = chunks
    .map((chunk) => {
      if (chunk.kind === 'literal') {
        return chunk.rawText;
      }
      return `${chunk.openDelim} ${chunk.formattedInner} ${chunk.closeDelim}`;
    })
    .join('');

  return `${scalar.outerOpen}${body}${scalar.outerClose}`;
}
