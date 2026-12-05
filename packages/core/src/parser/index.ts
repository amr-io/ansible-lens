export { OffsetIndex, advancePosition } from './sourceMap.js';
export { tokenizeJinjaBlock, extractJinjaBlocksFromText } from './jinja.js';
export { detectAnsibleDocument } from './heuristics.js';
export {
  ANSIBLE_YAML_CUSTOM_TAGS,
  UNSAFE_MAP_TAG,
  UNSAFE_SCALAR_TAG,
  UNSAFE_SEQ_TAG,
  VAULT_SCALAR_TAG,
  isOpaqueAnsibleTag,
} from './customTags.js';
export { parseYamlCstReadOnly, type ParsedYamlCstBundle } from './cstCache.js';
export { parseAnsibleDocument } from './yamlParser.js';
