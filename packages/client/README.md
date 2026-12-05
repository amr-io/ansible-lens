# Ansible Lens

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/amr-io.ansible-lens.svg?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=amr-io.ansible-lens)
[![Open VSX](https://img.shields.io/open-vsx/v/amr-io/ansible-lens?label=Open%20VSX)](https://open-vsx.org/extension/amr-io/ansible-lens)
[![GitHub](https://img.shields.io/badge/GitHub-amr--io%2Fansible--lens-181717?logo=github)](https://github.com/amr-io/ansible-lens)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/amr-io/ansible-lens/badge)](https://scorecard.dev/viewer/?uri=github.com/amr-io/ansible-lens)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**Fast Ansible language server, IntelliSense, <20ms linter, and CST formatter for YAML & Jinja2 — no Python, WSL, or Docker required.**

## Why Ansible Lens?

**Ansible Lens** is a pure TypeScript Ansible Language Server, linter, and formatter for **VS Code, Cursor, Windsurf, and VSCodium**, powered by static collection metadata packs. It runs natively on **Windows, macOS, and Linux** with no Python, WSL, or Docker required.

## See It in Action

### Pylance-Style Hover & `Ctrl+Click` Module Docs

![Hover and Ctrl+Click Module Docs](https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-hover-docs.gif)

### `register:` Return-Value & `.j2` Template Autocomplete

![register Return-Value and Jinja2 Template Autocomplete](https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-autocomplete.gif)

### Instant (<20ms) Linting & 1-Click Quick-Fixes

![Instant Linting and Quick-Fixes](https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-lint-quickfix.gif)

## Key Features

- **Sub-20ms Parse + Lint + Pure CST Formatter:** **30** clean-room MIT-licensed rules plus a semantics-preserving CST YAML/Jinja2 formatter (`Format Document`, `Format Selection`, `Ansible Lens: Format Document`) enforcing canonical `key-order`, `jinja[spacing]`, and `yaml[truthy]` with comment preservation and minimal targeted diffs.
- **Safe vs. Unsafe Auto-Fix Model (`source.fixAll.ansibleLens`):** Automatically applies strictly safe fixes (`fqcn`, `no-free-form`, `jinja[spacing]`, `yaml-truthy`, `key-order`, `name[casing]`, `no-jinja-when`) on save, while keeping opinionated fixes (`hardcoded-secret`, `package-latest`, `risky-file-permissions`, `no-changed-when`, `var-naming[no-role-prefix]`) strictly as manual `Ctrl+.` / `Cmd+.` Quick-Fixes.
- **Native `.ansible-lint` & `.yamllint` Discovery & Protections:** Discovers and live-reloads `.ansible-lint` (`profile`, `skip_list`, `warn_list`, `write_list`, `write_exclude_list`, `exclude_paths`, `extra_vars`) and `.yamllint` (`line-length`, `indentation`, `truthy`, `document-start`, `comments`, `empty-lines`, `braces`, `brackets`), honors `# noqa`, `# fmt: off/on`, `# fmt: skip`, and `# prettier-ignore`, and preserves `!vault |`, `!unsafe`, `{% raw %}`, and syntax-broken YAML verbatim.
- **Pylance-Style Hover & `Ctrl+Click` Docs:** Rich Markdown hover cards with parameter tables, defaults, `choices`, and return schemas, plus configurable `Ctrl+Click` (`renderedPreview`, `openInBrowser`, `disabled`) with no permanent underlines.
- **`register:` Return-Value Inference (`loop:`-Aware):** Autocompletes registered fields (`.stat.*`, `.rc`, `.stdout`, `.results[].*`) across tasks, multi-line `when:` lists, and `.j2` templates.
- **22-Level Cross-File Variable Intelligence & `.j2` Templates:** Tracks `defaults/`, `vars/`, `group_vars/`, `host_vars/`, relative `vars_files:` (with `missing-vars-file` validation & cache eviction), `include_vars:`, inventory, `set_fact:`, and `register:`, with scoped completion ranking and smart `{{ | }}` auto-spacing.
- **Smart Hybrid Activation:** Coexists cleanly with `redhat.vscode-yaml` while ignoring Kubernetes, Docker Compose, and GitHub Actions YAML.
- **Bundled `ansible.builtin` + 90+ Silent Auto-Downloaded Collections:** Works offline out of the box and lazily fetches 90+ collection packs with SHA-256 verification.

## Comparison vs. `redhat.ansible`

| Feature                                   | **Ansible Lens**                                 | **Red Hat Ansible**                  |
| :---------------------------------------- | :----------------------------------------------- | :----------------------------------- |
| **Native Windows (no WSL/Docker)**        | **Yes**                                          | Requires WSL or EE container         |
| **Python / `ansible-lint` required**      | **No**                                           | Required                             |
| **Lint latency (300-line playbook)**      | **~10.7 ms**                                     | ~2,622 ms                            |
| **CST formatting & safe autofix**         | **Yes** (<20ms CST, `source.fixAll.ansibleLens`) | External `ansible-lint --fix` / slow |
| **`register:` return-value autocomplete** | **Yes** (`loop:`-aware)                          | Limited                              |
| **22-level variable precedence hover**    | **Yes**                                          | No                                   |
| **License**                               | **MIT**                                          | GPL-3.0                              |

## Verified Benchmarks

Measured on GitHub Actions `ubuntu-latest` (4 vCPU AMD EPYC 9V45, Node.js `v22.23.5`, `ansible-lint 26.11.0`) over 5 runs on the same 302-line playbook ([benchmark workflow](https://github.com/amr-io/ansible-lens/blob/main/.github/workflows/benchmarks.yml)):

| Tool                              | Runtime                   |         Median |
| :-------------------------------- | :------------------------ | -------------: |
| **Ansible Lens** (in-process LSP) | Pure TypeScript / Node.js |   **10.73 ms** |
| **ansible-lint** (CLI)            | Python                    | **2,622.4 ms** |

## Install

### VS Code Marketplace

Search **`Ansible Lens`** (`amr-io.ansible-lens`) in the VS Code Extensions view, or run:

```bash
code --install-extension amr-io.ansible-lens
```

### Open VSX (Cursor, Windsurf, VSCodium & Cloud IDEs)

Install from the [Open VSX Registry](https://open-vsx.org/extension/amr-io/ansible-lens), search **`Ansible Lens`** in your editor's Extensions view, or run:

```bash
cursor --install-extension amr-io.ansible-lens
# or for VSCodium:
codium --install-extension amr-io.ansible-lens
```

Works across Open VSX-compatible editors including **Cursor, Windsurf, VSCodium, Kiro, Antigravity, Code - OSS, Eclipse Theia**, and cloud IDEs like **Gitpod, Google Cloud Workstations, and Red Hat OpenShift Dev Spaces**.

For offline or SLSA-verified `.vsix` installs, download the release artifacts from [GitHub Releases](https://github.com/amr-io/ansible-lens/releases).

## Documentation

- [Lint & Project Integrity Rules](https://github.com/amr-io/ansible-lens/blob/main/docs/rules.md) — All 30 clean-room rules, `# noqa` pragmas, and Safe vs. Unsafe Quick-Fixes.
- [Configuration Reference](https://github.com/amr-io/ansible-lens/blob/main/docs/configuration.md) — Settings (`lint.*`, `format.*`, `metadata.*`, `jinja.*`, `ansible.*`, `docs.*`), `.ansible-lint`/`.yamllint` discovery, `# fmt`/`# noqa` suppressions, `redhat.vscode-yaml` coexistence, and commands.
- [Troubleshooting Guide](https://github.com/amr-io/ansible-lens/blob/main/docs/troubleshooting.md) — Windows & nested monorepos, `redhat.vscode-yaml` coexistence, and air-gapped mirror setup.

## Privacy

**No Telemetry:** Ansible Lens collects no analytics or crash reports and makes no outbound requests other than optional SHA-256-verified collection metadata pack downloads.

## License

MIT License. See [LICENSE](./LICENSE).

---

<sub>_Ansible Lens is an independent, community-built extension and is not affiliated with or endorsed by Red Hat, Inc. Ansible® is a registered trademark of Red Hat, Inc._</sub>
