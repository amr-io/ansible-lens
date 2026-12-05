# ADR 0005: Ruff-Model Clean-Room CST Formatter & Safe/Unsafe Autofix Architecture

- **Status:** Accepted
- **Date:** 2026-12-04

## Context

Ansible developers editing playbooks, role tasks, handlers, and variable files in VS Code expect instant, zero-friction YAML/Jinja2 formatting (`Format Document`, `Format Selection`) and reliable auto-fixes (`source.fixAll`). Existing ecosystems rely either on Python `ansible-lint --fix` (which re-serializes documents through `ruamel.yaml` AST round-tripping and introduces multi-second CLI latency plus Windows/virtualenv friction) or generic YAML formatters like Prettier (which alter Ansible conventions such as multiline Jinja strings, flow mappings, or block scalars without understanding Ansible task/play semantics or `# noqa` / `!vault` / `!unsafe` constructs).

Empirically auditing `ansible-lint 26.11.1` as a black-box CLI oracle and reviewing public `ansible/ansible-lint` and `adrienverge/yamllint` documentation confirmed several systemic pitfalls in AST-round-tripping formatters:

1. Full re-serialization drops or strands leading comments when `key-order` moves `name:` to the top of a task, and drops trailing spaces on comment lines.
2. Re-serializing unquoted Jinja (`msg: {{ x }}`) corrupts YAML into `{ { x: !!null "" }: !!null "" }`.
3. YAML 1.1 loaders coerce `on:` / `yes:` mapping keys (`DuplicateKeyError` crash when mixed) and strip or churn quotes across strings with escape sequences.
4. Re-wrapping lines at 160 columns during formatting frequently breaks Jinja expressions or overshoots to 161–163 chars.

At the same time, Ansible Lens is MIT-licensed and must guarantee strict **clean-room MIT purity** with zero GPLv3 code derived from `ansible/ansible-lint` or `adrienverge/yamllint`, while keeping parse + lint + format latency `< 20ms` in pure TypeScript with zero Python, WSL, or Docker dependencies.

## Decision

1. **Two-Layer Separation (Ruff Model):**
   - **Layer 1 — Pure CST Formatter (`packages/core/src/formatter/`):** Strictly semantics-preserving YAML + Jinja2 layout formatting:
     - Document start (`---`), 2-space block & `+2`/`+4` sequence indentation, trailing whitespace removal on all lines, LF normalization & single final newline.
     - Colon spacing (`key: value`), flow braces (`{ a: 1 }`), flow brackets (`[a, b]`), comma spacing (`a, b`), comment hash spacing (`# foo`, `## foo`), single-space inline comments, and bounded blank lines between plays/tasks.
     - `yaml[truthy]` normalization (`yes`/`no`/`on`/`off`/`True`/`False` -> `true`/`false`) strictly on unquoted plain scalar values (never mapping keys or quoted strings, respecting `.yamllint` `truthy` overrides).
     - `jinja[spacing]` formatting inside single-line scalar `{{ ... }}` / `{{- ... -}}` / `{% ... %}` expressions (skipping `{% raw %}...{% endraw %}`, `{# ... #}`, multiline Jinja blocks, binary `~`, numeric dot chains like `foo.0.bar`, and guarding against `{` + `{{-` merging into `{{{`).
     - Canonical `key-order` matching `ansible-lint` (`name` first, `block` -> `rescue` -> `always` last, preserving original relative order of middle keys across plays, tasks, handlers, and nested blocks).
   - **Layer 2 — Semantic Auto-Fixes (`source.fixAll` vs Manual Quick-Fix):**
     - **Safe fixes** (`fqcn`, `no-free-form`, `jinja[spacing]`, `yaml[truthy]`, `key-order`, `name[casing]`, `no-jinja-when`) run via deterministic multi-pass convergence under `source.fixAll.ansibleLens`.
     - **Unsafe / opinionated fixes** (`var-naming[no-role-prefix]`, `no_log: true`, missing handlers/roles scaffolding, `no-changed-when`, `package-latest`, `risky-file-permissions`) are surfaced strictly as manual `Ctrl+.` CodeActions and never run automatically on save.

2. **Direct `yaml` v2 CST Pipeline (NEVER `YAML.stringify(YAML.parse(text))`):**
   - Parse every document once with `yaml@2.9.1` (`Parser` + `Composer({ keepSourceTokens: true, strict: false, customTags: ANSIBLE_YAML_CUSTOM_TAGS })`) and serialize formatted CST token trees via `CST.stringify`.
   - Register `!vault` and `!unsafe` custom YAML tags (`ScalarTag` and `CollectionTag`) so Vault and unsafe payloads parse cleanly with zero unresolved-tag warnings.

3. **Mandatory CST Blind-Spot Protections:**
   - **Opaque `!vault |` & `!unsafe` zones:** Vault ciphertexts and `!unsafe` scalars/collections are preserved verbatim (only adjusting parent base indent if needed).
   - **CST Comment Attachment:** Both inline trailing comments (`notify: Restart zramswap # comment`) and contiguous leading own-line comments immediately above a key remain attached to that key-value CST entry and move with it during `key-order` (lifting leading comments cleanly above `- ` when a key moves to index 0).
   - **Protected Opaque Zones:** `{% raw %}...{% endraw %}`, multiline block scalars (`|` / `>`), `# noqa` / `# noqa: ...`, `# fmt: off`..`# fmt: on`, `# fmt: skip`, and `# prettier-ignore` are preserved verbatim without mangling.
   - **Non-Ansible & `.j2` Guard:** Smart Hybrid Activation (`detectAnsibleDocument`) ensures `.j2` templates and non-Ansible YAML (`docker-compose.yml`, `.github/workflows/*.yml`, Kubernetes manifests, generic non-Ansible YAML) always return `[]` edits.
   - **Fatal Syntax-Error Guard:** Documents with YAML CST `ErrorToken`s, parser syntax errors, or unquoted Jinja brace-colon collisions (`msg: {{ x }}`) immediately return `[]` edits without corrupting partial edits.
   - **Minimal Targeted `TextEdit[]` & Partial-Task-Safe `rangeFormatting`:** Emit line-trimmed minimal diff hunks (Ruff `Replacement::between` pattern) instead of full-file replacements; `rangeFormatting` only reorders keys for mappings completely enclosed within the selected line range and clips edits to the selection.
   - **`lineLength` (default `160`) as Lint Diagnostic Only:** Enforce `yaml[line-length]` in the linter (excluding URLs, unbreakable tokens, vault hex lines, and `# noqa`), never force-wrapping scalars or Jinja expressions in the formatter.
   - **Config Discovery (`.ansible-lint` & `.yamllint`):** Discover and honor `.ansible-lint` (`profile`, `skip_list`, `warn_list`, `enable_list`, `write_list`, `write_exclude_list`, `exclude_paths`, `var_naming_pattern`, `task_name_prefix`, `extra_vars`) and `.yamllint` (`line-length`, `indentation`, `truthy`, `document-start`, `comments`, `empty-lines`, `braces`, `brackets`) via injected `IWorkspaceFs`, falling back cleanly to `ansibleLens.*` user settings.

4. **Clean-Room MIT Attribution:**
   - All formatter, suppression, convergence, and LSP modules are authored clean-room in TypeScript. Permissively licensed architectural patterns adapted from `astral-sh/ruff` (MIT), `prettier/prettier` (MIT), `redhat-developer/vscode-yaml` / `yaml-language-server` (MIT), and `ansible/vscode-ansible` (MIT) are documented in `THIRD_PARTY_NOTICES.md`.

## Consequences

- **Positive:** Semantics-preserving `< 20ms` formatting with zero Python/Docker dependencies, zero comment loss, safe range formatting, non-interference on polyglot YAML, and parity with `ansible-lint --fix` without inheriting `ruamel.yaml` round-trip bugs.
- **Negative:** Subtle parity edge cases against upstream `ansible-lint` require ongoing black-box oracle testing (`test/fixtures/formatter-corpus/`) and weekly upstream drift tracking.
