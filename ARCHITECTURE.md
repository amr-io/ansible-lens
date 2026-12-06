# Ansible Lens — System Architecture

> _Ansible Lens is an independent, community-built extension and is not affiliated with or endorsed by Red Hat, Inc. Ansible® is a registered trademark of Red Hat, Inc._

## 1. Architectural Vision

**Ansible Lens** (`ansible-lens`) is a standalone, cross-platform, static-metadata Ansible Language Server, linter, and YAML/Jinja2 CST formatter written in pure TypeScript. Unlike traditional Ansible extensions that spawn Python, `ansible-core`, `ansible-lint`, WSL, or Docker containers, Ansible Lens runs natively on Windows, macOS, and Linux in pure Node.js with **< 20ms** parse + lint + format latency.

## 2. Monorepo Structure & Unidirectional Dependency Flow

```text
ansible-lens/
├── packages/
│   ├── core/                     # Pure TypeScript domain engine (NO vscode imports)
│   │   ├── data/                 # Bundled ansible.builtin.json.gz & manifest.json
│   │   └── src/
│   │       ├── contracts/        # Shared domain types, AST nodes, metadata, config, lint & formatter contracts
│   │       ├── config/           # .ansible-lint & .yamllint discovery, exclude_paths glob matching, option resolution
│   │       ├── parser/           # Fault-tolerant YAML CST cache, !vault/!unsafe tags, Jinja2 lexer, heuristics
│   │       ├── metadata/         # Bundled & cached .json.gz pack loader, SHA-256 verifier, .py docstring extractor
│   │       ├── intelligence/     # Return-value type inference, 22-level variable graph, project integrity checker
│   │       ├── formatter/        # Direct CST formatter, Jinja spacing, key-order, # fmt/# noqa suppressions, minimal diff, Fix-All
│   │       └── linter/           # 30 clean-room MIT static lint & semantic rules + Quick-Fix generation
│   ├── server/                   # LSP server (vscode-languageserver) wrapping @ansible-lens/core
│   └── client/                   # Thin VS Code client, Smart Hybrid Activation, Jinja2 injection grammar, auto-spacing
├── scripts/
│   ├── metadata-builder/         # Build-time CLI generating compressed collection packs via ansible-doc
│   ├── oracle-parity.mjs         # Black-box parity runner against ansible-lint & yamllint on formatter-corpus
│   ├── benchmark-playbook.mjs    # 300-line parse + lint + CST format benchmark (< 20ms budget)
│   └── coverage-summary.mjs      # Per-package Vitest coverage table generator
└── test/
    └── fixtures/
        ├── formatter-corpus/     # Clean-room torture corpus (format-only/, fix-all/, no-touch/)
        ├── nested-monorepo-project/
        └── sample-ansible-project/
```

### Dependency Rules

- `packages/client` -> `packages/server` -> `packages/core`
- `scripts/metadata-builder` -> `packages/core`
- `packages/core` MUST NEVER import `vscode` or `vscode-languageserver*`.
- All external I/O (filesystem, network fetch, clock, cache directory) in `packages/core` is injected via interfaces (`IWorkspaceFs`, `IMetadataFetcher`) for deterministic offline testing.

## 3. Core Subsystems

### 3.1 Fault-Tolerant YAML + Jinja2 CST Parser (`packages/core/src/parser`)

- Parses documents once via `yaml` (`Parser` + `Composer({ keepSourceTokens: true, strict: false, customTags: ANSIBLE_YAML_CUSTOM_TAGS })`) with a single-entry read-only CST cache (`cstCache.ts`) so linter and formatter passes share CST work without double-parsing.
- Registers `!vault` and `!unsafe` custom tags (`customTags.ts`) so Vault ciphertexts and unsafe scalars/collections compose without unresolved-tag errors.
- Tokenizes embedded Jinja2 expressions (`{{ ... }}`), statements (`{% ... %}`), comments (`{# ... #}`), and implicit Jinja expressions inside `when:`, `changed_when:`, `failed_when:`, and `until:` (`jinja.ts`), mapping spans with `OffsetIndex` (`sourceMap.ts`).
- Classifies Ansible document kinds (`playbook`, `tasks`, `handlers`, `role-vars`, `role-defaults`, `group-vars`, `host-vars`, `inventory`, `template`, `vars-files`, `include-vars`, `unknown`) via `heuristics.ts`.

### 3.2 Project Config Discovery (`packages/core/src/config`)

- Walks upward from each document to the workspace root (or up to 12 parent directories outside a workspace) to discover `.ansible-lint` and `.yamllint` independently (`projectConfig.ts`).
- Evaluates `.ansible-lint` `exclude_paths` using linear-time non-backtracking segment/wildcard matching.
- Resolves formatting styles via `resolveFormatterOptions` in precedence order: `.ansible-lint` `skip_list` > `.yamllint` rules > `ansibleLens.*` user settings > base defaults.

### 3.3 Static Metadata Pack Engine (`packages/core/src/metadata`)

- Bundles `ansible.builtin.json.gz` out of the box (generated at build time from `ansible-doc -t module --metadata-dump`).
- Lazy-downloads and caches 90+ Ansible collection `.json.gz` packs published to the `metadata-latest` GitHub Release (`ansible.posix`, `community.general`, `community.docker`, `community.crypto`, `ansible.windows`, `amazon.aws`, `kubernetes.core`, `community.mysql`, `community.postgresql`, `ansible.utils`, etc.) with SHA-256 verification against `manifest.json`.
- Extracts `DOCUMENTATION` and `RETURN` YAML docstrings directly from local `.py` module files in workspace `collections/` or `library/` directories without executing Python (`pythonExtractor.ts`).

### 3.4 Workspace Intelligence (`packages/core/src/intelligence`)

- **Return-Value Type Inference (`returnInference.ts`):** Tracks `register: varName` on tasks, binds module `RETURN` schemas plus common task keys (`failed`, `changed`, `skipped`, `rc`, `stdout`, `stdout_lines`, `stderr`, `stderr_lines`, `msg`), and wraps `loop:` / `with_*:` tasks into `varName.results[].<field>` and `item`.
- **22-Level Variable Precedence Graph (`variableGraph.ts`):** Indexes role `defaults/main.yml`, `vars/main.yml`, `group_vars/`, `host_vars/`, inventory, play `vars:`, `vars_files:` (with unreferenced external file eviction), `include_vars:`, task/block `vars:`, `set_fact`, and `register`, resolving winning and shadowed definitions across all 22 Ansible precedence levels.
- **Project Integrity Checker (`projectIntegrity.ts`):** Discovers nested `ansible.cfg` roots (`roles_path`, `inventory`) or layout markers (`roles/`, `inventory/`, `group_vars/`, `host_vars/`) and validates missing roles, `tasks/main.yml`, `notify:` handlers, `copy`/`template` `src:` files, `vars_files:` paths, and `hosts:` targets.

### 3.5 Clean-Room CST Formatter & Safe Auto-Fix Engine (`packages/core/src/formatter`)

See [ADR 0005](./docs/adr/0005-cst-ansible-formatter.md) for design rationale.

- **Layer 1 — Pure CST Layout Formatter (`cstFormatter.ts`):** Mutates CST source tokens directly and serializes via `CST.stringify` (never `YAML.stringify(YAML.parse(text))`), preserving comments, `!vault |` / `!unsafe` tags, `{% raw %}` blocks, multiline block scalars, and outer quotes while normalizing indentation, `---`, spacing, flow collections, `yaml[truthy]`, `jinja[spacing]` (`jinjaSpacing.ts`), and `key-order` (`keyOrder.ts`) with leading/inline comment attachment.
- **Layer 2 — Safe Multi-Pass Fix-All (`fixAll.ts`):** `applySafeAutoFixes` converges over up to 5 passes for strictly semantics-preserving rules in `SAFE_AUTOFIX_RULE_IDS` (`fqcn`, `no-free-form`, `jinja[spacing]`, `yaml-truthy`, `key-order`, `name[casing]`, `no-jinja-when`) + CST formatting, enforcing `.ansible-lint` `write_list` / `write_exclude_list` / `skip_list` / `exclude_paths`, `# noqa` / `# fmt` / `# prettier-ignore` suppressions (`suppression.ts`), and rolling back on syntax or comment-count regressions.
- **Minimal Targeted Diffs (`minimalDiff.ts`):** Uses line prefix/suffix trimming, Patience anchors, and Myers shortest-edit-script diffing to emit minimal non-overlapping `TextEditSpec[]` hunks, supporting partial-task-safe `formatAnsibleRange`.

### 3.6 Clean-Room Static Linter (`packages/core/src/linter`)

- Implements **30** clean-room MIT rules across [Lint & Project Integrity Rules](./docs/rules.md):
  - Syntax, YAML & line length (`index.ts`, `lineLength.ts`): `yaml-syntax`, `duplicate-keys`, `yaml-truthy`, `yaml[line-length]`.
  - Module & parameter schema (`index.ts`): `unknown-module`, `unknown-param`, `missing-required-param`, `invalid-choice`, `param-type-mismatch`, `deprecated-module`.
  - Best-practice, idempotency & security (`index.ts`): `fqcn`, `no-changed-when`, `command-instead-of-module`, `package-latest`, `risky-file-permissions`, `hardcoded-secret`, `name-missing`.
  - Semantic CST rules (`semanticRules.ts`): `no-free-form`, `name[casing]`, `no-jinja-when`, `jinja[spacing]`, `key-order`.
  - Variable & project integrity (`index.ts`, `projectIntegrity.ts`): `undefined-variable`, `var-naming[no-role-prefix]`, `missing-role`, `missing-role-tasks`, `missing-handler`, `missing-src-file`, `missing-vars-file`, `unknown-inventory-host`.
- Filters diagnostics through `# noqa` parent scopes/aliases (`suppression.ts`) and `applyLintConfiguration` (`minimal` / `basic` / `moderate` / `production` profiles, `skip_list`, `warn_list`, and `ansibleLens.lint.rules`).

### 3.7 Smart Hybrid Activation, LSP Server & Verification (`packages/server`, `packages/client`)

- **Smart Hybrid Activation (`packages/client/src/activation.ts` & `packages/server/src/ast-fallback.ts`):** Attaches to `yaml` documents only when Ansible heuristics match while excluding Kubernetes manifests, Docker Compose files, and GitHub Actions workflows.
- **LSP Server (`packages/server`):** `AnsibleLanguageService` + `bindLanguageServer` manage incremental sync, debounced validation (200ms content changes, 400ms watched files), file watchers for `.ansible-lint*` / `.yamllint*` / `ansible.cfg`, `source.fixAll.ansibleLens` and `source.fixAll.ansible-lens.fqcn` code actions, completions, hovers, definitions, and references.
- **VS Code Client (`packages/client`):** Registers the 5 `ansibleLens.*` commands, `ansible-lens-docs:` virtual Markdown preview provider, Jinja2 `{{ | }}` auto-spacing, and TextMate Jinja2 injection grammar.
- **Torture Corpus & Oracle Parity (`test/fixtures/formatter-corpus/`, `scripts/`):** Verifies formatting, Fix-All, and non-interference guards against real `ansible-lint` and `yamllint` CLI outputs via `scripts/oracle-parity.mjs`, tracks `< 20ms` latency via `scripts/benchmark-playbook.mjs`, and enforces `>= 80%` core coverage via `scripts/coverage-summary.mjs`.
