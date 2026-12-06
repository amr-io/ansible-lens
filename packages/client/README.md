# Ansible Lens

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/amr-io.ansible-lens.svg?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=amr-io.ansible-lens)
[![Open VSX](https://img.shields.io/open-vsx/v/amr-io/ansible-lens?label=Open%20VSX)](https://open-vsx.org/extension/amr-io/ansible-lens)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/amr-io/ansible-lens/badge)](https://scorecard.dev/viewer/?uri=github.com/amr-io/ansible-lens)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/amr-io/ansible-lens/blob/main/LICENSE)

**Ansible language server, IntelliSense, linter, and YAML/Jinja2 formatter with no Python, WSL, or Docker.**

Ansible Lens adds module autocomplete, hover docs, linting, and YAML/Jinja2 formatting as soon as you open an Ansible repository. Everything runs natively on Windows, macOS, and Linux in pure TypeScript without Python virtualenvs, WSL, or Docker containers. It works out of the box across VS Code, Cursor, Windsurf, and VSCodium.

## Install & Quick Start

Install from the VS Code Marketplace or the [Open VSX Registry](https://open-vsx.org/extension/amr-io/ansible-lens) for Cursor, Windsurf, VSCodium, and cloud IDEs:

```bash
code --install-extension amr-io.ansible-lens
cursor --install-extension amr-io.ansible-lens
codium --install-extension amr-io.ansible-lens
```

Add this snippet to `.vscode/settings.json` to enable Format on Save and safe auto-fixes:

```json
{
  "[ansible]": {
    "editor.defaultFormatter": "amr-io.ansible-lens",
    "editor.formatOnSave": true,
    "editor.codeActionsOnSave": { "source.fixAll.ansibleLens": "explicit" }
  },
  "[yaml]": {
    "editor.defaultFormatter": "amr-io.ansible-lens",
    "editor.formatOnSave": true,
    "editor.codeActionsOnSave": { "source.fixAll.ansibleLens": "explicit" }
  }
}
```

Existing `.ansible-lint` and `yamllint` (`.yamllint`) configurations are discovered automatically.

For offline or SLSA-verified `.vsix` installs, see [Offline & Verifiable VSIX Install](https://github.com/amr-io/ansible-lens/blob/main/docs/troubleshooting.md#offline--verifiable-vsix-install).

## What You Get

- **Module & parameter autocomplete + hover docs:** `ansible.builtin` is bundled offline, and 90+ collections download on demand with SHA-256 verification.
- **`register:` & `.j2` template autocomplete:** Understands `.stat.*`, `.rc`, `.stdout`, `loop:` `.results[]`, and `defaults/`, `vars/`, `group_vars/`, `host_vars/`, and `vars_files:` precedence.
- **Fast linting across 30 built-in rules:** Runs in-process with no `ansible-lint` subprocesses while honoring `# noqa`, `.ansible-lint`, and `.yamllint`.
- **Comment-safe YAML & Jinja2 formatter + safe auto-fixes:** Supports `Format Document`, `Format Selection`, and save-time fixes for FQCN (`fqcn`), `no-free-form`, `jinja[spacing]`, `yaml-truthy`, `key-order`, `name[casing]`, and `no-jinja-when`.
- **Nested monorepo support:** Discovers `ansible.cfg` upward and validates `roles/`, handlers, templates, and `vars_files:`.

## What It Won't Touch

- **Non-Ansible YAML & `.j2` formatting:** Leaves Kubernetes manifests, Docker Compose, GitHub Actions, and `.j2` template formatting alone, coexisting cleanly with `redhat.vscode-yaml`.
- **Protected & syntax-broken blocks:** Preserves `!vault |`, `!unsafe`, `{% raw %}...{% endraw %}`, `# fmt: off/on`, `# fmt: skip`, `# prettier-ignore`, and files with YAML syntax errors verbatim.
- **Risky or opinionated fixes:** Rules like `hardcoded-secret`, `package-latest`, `risky-file-permissions`, `no-changed-when`, and `var-naming[no-role-prefix]` stay manual `Ctrl+.` / `Cmd+.` quick-fixes and are never applied silently on save.
- **Workspace execution:** Never runs `ansible-playbook` or executes Python code in your repository.

## See It in Action

### Hover & `Ctrl+Click` Module Docs

![Hover and Ctrl+Click Module Docs](https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-hover-docs.gif)

### `register:` & `.j2` Template Autocomplete

![register Return-Value and Jinja2 Template Autocomplete](https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-autocomplete.gif)

### Fast Linting & Quick-Fixes

![Fast Linting and Quick-Fixes](https://raw.githubusercontent.com/amr-io/ansible-lens/main/docs/assets/demo-lint-quickfix.gif)

## Ansible Lens vs. `redhat.ansible`

| Capability                                            | Ansible Lens (`amr-io.ansible-lens`)                                                                                    | `redhat.ansible`                                  |
| :---------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------ |
| Native Windows without WSL or Docker                  | Yes                                                                                                                     | Requires WSL or execution environment             |
| Python or `ansible-lint` required                     | No                                                                                                                      | Yes (for linting and full docs)                   |
| Speed                                                 | In-process TypeScript ([benchmarks](https://github.com/amr-io/ansible-lens/blob/main/.github/workflows/benchmarks.yml)) | Spawns Python `ansible-lint` subprocesses         |
| Comment-safe formatting & safe auto-fix               | Built in (`Format Document`, `source.fixAll.ansibleLens`)                                                               | External tools / CLI                              |
| `redhat.vscode-yaml` coexistence, license & telemetry | Auto-skips non-Ansible YAML; MIT; zero telemetry                                                                        | Needs `ansible` mode; GPL-3.0; optional telemetry |

## Documentation

- [Configuration Reference](https://github.com/amr-io/ansible-lens/blob/main/docs/configuration.md): `ansibleLens.*` settings, Format on Save, `.ansible-lint`/`.yamllint` discovery, and suppressions.
- [Lint Rules Reference](https://github.com/amr-io/ansible-lens/blob/main/docs/rules.md): All 30 built-in rules, profiles, `# noqa` pragmas, and quick-fixes.
- [Troubleshooting Guide](https://github.com/amr-io/ansible-lens/blob/main/docs/troubleshooting.md): Nested monorepos, `redhat.vscode-yaml` coexistence, and offline installs.
- [Architecture](https://github.com/amr-io/ansible-lens/blob/main/ARCHITECTURE.md): Monorepo structure and subsystem boundaries.
- [Contributing](https://github.com/amr-io/ansible-lens/blob/main/CONTRIBUTING.md): Local dev commands, tests, and MIT clean-room rules.

## Privacy & License

Ansible Lens collects zero telemetry and only makes outbound requests for optional SHA-256-verified collection metadata downloads (`ansibleLens.metadata.autoDownload`).

Licensed under the [MIT License](https://github.com/amr-io/ansible-lens/blob/main/LICENSE). See [SECURITY.md](https://github.com/amr-io/ansible-lens/blob/main/SECURITY.md) and [THIRD_PARTY_NOTICES.md](https://github.com/amr-io/ansible-lens/blob/main/THIRD_PARTY_NOTICES.md).

<sub>_Ansible Lens is an independent, community-built extension and is not affiliated with or endorsed by Red Hat, Inc. Ansible® is a registered trademark of Red Hat, Inc._</sub>
