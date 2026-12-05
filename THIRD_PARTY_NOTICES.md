# Third-Party Notices & License Attribution

**Ansible Lens** is licensed under the [MIT License](./LICENSE).

> _Ansible Lens is an independent, community-built extension and is not affiliated with or endorsed by Red Hat, Inc. Ansible® is a registered trademark of Red Hat, Inc._

## Clean-Room MIT License Guarantee

All parsing, workspace intelligence, static lint rules, and Quick-Fix code actions in Ansible Lens are implemented from scratch in TypeScript using only publicly documented YAML 1.2 and Ansible module/collection specifications. **No GPL-licensed source code** (including `ansible/ansible` or `ansible/ansible-lint`) is copied, translated, or derived anywhere in this repository.

---

## Runtime & Build Dependencies

### `yaml`

- **Author:** Eemeli Aro
- **Repository:** https://github.com/eemeli/yaml
- **License:** ISC (Permissive, MIT-compatible)
- **Usage:** Concrete Syntax Tree (CST) and fault-tolerant YAML 1.2 parsing in `@ansible-lens/core`.

### `vscode-languageserver`, `vscode-languageclient`, `vscode-languageserver-protocol`, `vscode-languageserver-textdocument`, `vscode-uri`

- **Author:** Microsoft Corporation
- **Repository:** https://github.com/microsoft/vscode-languageserver-node
- **License:** MIT
- **Usage:** Language Server Protocol transport, document synchronization, and VS Code client integration in `@ansible-lens/server` and `packages/client`.

---

## Grammar Inspiration & References

### TextMate Jinja2 Injection Grammar Patterns

- **Reference:** `ansible/vscode-ansible` (https://github.com/ansible/vscode-ansible)
- **License:** MIT License
- **Attribution:** The non-invasive `source.yaml` Jinja2 TextMate injection grammar scope conventions (`{{ ... }}`, `{% ... %}`, `{# ... #}`) in `packages/client` follow standard MIT-licensed VS Code YAML/Jinja2 TextMate injection patterns inspired by `ansible/vscode-ansible`.

---

## Metadata Extraction (Build-Time Only)

- Static module `DOCUMENTATION` and `RETURN` metadata schemas distributed in `.json.gz` packs are generated at build time in CI by querying `ansible-doc -t module --metadata-dump` for factual module signatures, parameter types, choices, and return field schemas. No GPL runtime code is bundled with or executed by Ansible Lens.

---

## Formatter, Autofix & LSP Architecture References

All formatter, `# noqa` / range-suppression, safe/unsafe autofix convergence, and LSP formatting/code-action implementations in Ansible Lens are written from scratch in clean-room TypeScript under the MIT License, informed by the following permissively licensed open-source reference architectures:

### `astral-sh/ruff`

- **Author:** Astral Software Inc. and Ruff Contributors
- **Repository:** https://github.com/astral-sh/ruff
- **License:** MIT License
- **Design Patterns Referenced:**
  - Two-layer separation between the lossless syntax formatter and semantic linter autofixes.
  - Three-tier fix safety classification (`safe`, `unsafe`, `displayOnly`), isolation groups, and deterministic multi-pass fix convergence.
  - Minimal line-trimmed `TextEdit` diffing (`Replacement::between`), `# fmt: off` / `# fmt: on` / `# fmt: skip` suppression regions, and LSP `source.fixAll` / `textDocument/formatting` / `textDocument/rangeFormatting` capabilities.

### `prettier/prettier`

- **Author:** Prettier Contributors
- **Repository:** https://github.com/prettier/prettier
- **License:** MIT License
- **Design Patterns Referenced:**
  - AST/CST comment attachment roles (leading, trailing, dangling/end, and header indicator comments) and zero-comment-loss verification invariants.
  - Opaque node/range ignore directives (`# prettier-ignore`) and escape-preserving YAML scalar quoting heuristics.

### `redhat-developer/vscode-yaml` & `redhat-developer/yaml-language-server`

- **Author:** Red Hat, Inc. and Contributors
- **Repositories:** https://github.com/redhat-developer/vscode-yaml, https://github.com/redhat-developer/yaml-language-server
- **License:** MIT License
- **Design Patterns Referenced:**
  - `yaml` CST mutation and `CST.stringify` minimal-range `TextEdit` code action patterns.
  - Dynamic LSP formatting registration, `[yaml]` / language-scoped editor setting resolution (`tabSize`, `insertSpaces`), and custom YAML tag schema integration.

### `ansible/vscode-ansible`

- **Author:** Red Hat, Inc. and Ansible DevTools Contributors
- **Repository:** https://github.com/ansible/vscode-ansible
- **License:** MIT License
- **Design Patterns Referenced:**
  - VS Code `[ansible]` language contribution defaults and non-conflicting coexistence conventions alongside `[yaml]` formatters and language servers.
