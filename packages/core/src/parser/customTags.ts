import { Scalar } from 'yaml';
import type { CollectionTag, ScalarTag } from 'yaml';

/** Custom YAML tag handler for Ansible Vault encrypted scalars (`!vault |`). */
export const VAULT_SCALAR_TAG: ScalarTag = {
  tag: '!vault',
  resolve(value: string) {
    const scalar = new Scalar(value);
    scalar.tag = '!vault';
    return scalar;
  },
};

/** Custom YAML tag handler for Ansible unsafe scalar values (`!unsafe '...'`). */
export const UNSAFE_SCALAR_TAG: ScalarTag = {
  tag: '!unsafe',
  resolve(value: string) {
    return value;
  },
};

/** Custom YAML tag handler for Ansible unsafe mapping values (`!unsafe`). */
export const UNSAFE_MAP_TAG: CollectionTag = {
  tag: '!unsafe',
  collection: 'map',
  resolve(map) {
    return map;
  },
};

/** Custom YAML tag handler for Ansible unsafe sequence values (`!unsafe`). */
export const UNSAFE_SEQ_TAG: CollectionTag = {
  tag: '!unsafe',
  collection: 'seq',
  resolve(seq) {
    return seq;
  },
};

/** Custom tags registered on `yaml` v2 `Composer` / `parseDocument` for Ansible files. */
export const ANSIBLE_YAML_CUSTOM_TAGS: (ScalarTag | CollectionTag)[] = [
  VAULT_SCALAR_TAG,
  UNSAFE_SCALAR_TAG,
  UNSAFE_MAP_TAG,
  UNSAFE_SEQ_TAG,
];

/** Returns true when a YAML AST node carries an opaque Ansible custom tag (`!vault` or `!unsafe`). */
export function isOpaqueAnsibleTag(tag: unknown): boolean {
  return tag === '!vault' || tag === '!unsafe';
}
