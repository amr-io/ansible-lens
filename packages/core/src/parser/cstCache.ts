import { Composer, Parser } from 'yaml';
import type { CST, Document, YAMLParseError } from 'yaml';
import { ANSIBLE_YAML_CUSTOM_TAGS } from './customTags.js';
import { OffsetIndex } from './sourceMap.js';

const MAX_CACHED_TEXT_LENGTH = 262_144;

/** Single-pass CST + composed Document bundle returned by {@link parseYamlCstReadOnly}. */
export interface ParsedYamlCstBundle {
  readonly text: string;
  readonly cstTokens: CST.Token[];
  readonly docs: readonly Document.Parsed[];
  readonly hasDocErrors: boolean;
  readonly streamErrors: readonly YAMLParseError[];
  readonly offsetIndex: OffsetIndex;
}

let cachedEntry: ParsedYamlCstBundle | undefined;

function parseFreshYamlCst(text: string): ParsedYamlCstBundle {
  const offsetIndex = new OffsetIndex(text);
  const parser = new Parser();
  const cstTokens: CST.Token[] = [];
  for (const tok of parser.parse(text)) {
    cstTokens.push(tok);
  }
  const composer = new Composer({
    keepSourceTokens: true,
    strict: false,
    prettyErrors: false,
    customTags: ANSIBLE_YAML_CUSTOM_TAGS,
  });
  const docs: Document.Parsed[] = [];
  let hasDocErrors = false;
  for (const doc of composer.compose(cstTokens, true, text.length)) {
    docs.push(doc);
    if (doc.errors.length > 0) {
      hasDocErrors = true;
    }
  }
  const streamErrors = composer.streamInfo().errors;
  return {
    text,
    cstTokens,
    docs,
    hasDocErrors,
    streamErrors,
    offsetIndex,
  };
}

/**
 * Parses YAML text once into CST tokens and composed documents, storing a single-entry
 * read-only cache entry so an immediately following formatter pass can reuse the CST
 * without double-parsing.
 */
export function parseYamlCstReadOnly(text: string): ParsedYamlCstBundle {
  if (cachedEntry !== undefined && cachedEntry.text === text) {
    return cachedEntry;
  }
  const bundle = parseFreshYamlCst(text);
  if (text.length <= MAX_CACHED_TEXT_LENGTH) {
    cachedEntry = bundle;
  } else {
    cachedEntry = undefined;
  }
  return bundle;
}

/**
 * Transfers ownership of a cached CST token bundle for in-place formatting mutation
 * (evicting the cache slot immediately so mutated CST tokens are never reused), or
 * parses freshly on cache miss.
 */
export function takeYamlCstForFormatting(text: string): ParsedYamlCstBundle {
  if (cachedEntry !== undefined && cachedEntry.text === text) {
    const bundle = cachedEntry;
    cachedEntry = undefined;
    return bundle;
  }
  return parseFreshYamlCst(text);
}

/** Clears the single-entry CST parse cache. */
export function clearCstParseCache(): void {
  cachedEntry = undefined;
}
