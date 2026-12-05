# Ansible Lens — Configuration Reference

All **Ansible Lens** settings live under the `ansibleLens.*` namespace in VS Code (`File > Preferences > Settings` or `.vscode/settings.json`). Changes take effect live without restarting VS Code.

---

## Settings Overview

| Setting                              | Type                                                      | Default                                                                                    | Description                                                                                                                                                                                                             |
| ------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ansibleLens.lint.enabled`           | `boolean`                                                 | `true`                                                                                     | Enable or disable static Ansible linting and project integrity checks.                                                                                                                                                  |
| `ansibleLens.lint.profile`           | `"minimal" \| "basic" \| "moderate" \| "production"`      | `"moderate"`                                                                               | Lint strictness profile across all 30 rules. In `"production"` mode, all warnings are elevated to errors (unless listed in `.ansible-lint` `warn_list`).                                                                |
| `ansibleLens.lint.rules`             | `Record<string, "error" \| "warning" \| "info" \| "off">` | `{}`                                                                                       | Per-rule severity overrides keyed by Rule ID.                                                                                                                                                                           |
| `ansibleLens.lint.extraVars`         | `string[]`                                                | `[]`                                                                                       | Extra variable names (injected via `-e` / `--extra-vars` or CI) exempted from `undefined-variable`.                                                                                                                     |
| `ansibleLens.format.enabled`         | `boolean`                                                 | `true`                                                                                     | Enable or disable the pure CST Ansible YAML/Jinja2 formatter (`Format Document`, `Format Selection`, and `Ansible Lens: Format Document`).                                                                              |
| `ansibleLens.format.keyOrder`        | `boolean`                                                 | `true`                                                                                     | Reorder play, task, handler, and block keys into canonical order (`name` first; `block` → `rescue` → `always` last) while keeping comments attached.                                                                    |
| `ansibleLens.format.jinjaSpacing`    | `boolean`                                                 | `true`                                                                                     | Normalize spacing inside single-line `{{ ... }}` and `{% ... %}` expressions/statements while sparing `{% raw %}`, `~`, numeric dot access, and `!unsafe`.                                                              |
| `ansibleLens.format.lineLength`      | `integer` (`>= 0`)                                        | `160`                                                                                      | Maximum YAML line length enforced by `yaml[line-length]` when `.yamllint` does not configure one (`0` disables; the formatter never force-wraps scalars or Jinja expressions).                                          |
| `ansibleLens.format.applySafeFixes`  | `boolean`                                                 | `false`                                                                                    | Also apply deterministic safe semantic fixes (`fqcn`, `no-free-form`, `name[casing]`, `no-jinja-when`) during `Format Document`. Leave `false` for pure layout formatting and run them via `source.fixAll.ansibleLens`. |
| `ansibleLens.metadata.autoDownload`  | `boolean`                                                 | `true`                                                                                     | Automatically lazy-download unloaded collection metadata packs (such as `ansible.posix`) in the background on first FQCN encounter with SHA-256 verification.                                                           |
| `ansibleLens.metadata.manifestUrl`   | `string`                                                  | `"https://github.com/amr-io/ansible-lens/releases/download/metadata-latest/manifest.json"` | Remote or internal mirror URL for `manifest.json` and `.json.gz` collection metadata packs.                                                                                                                             |
| `ansibleLens.jinja.autoSpaceBraces`  | `boolean`                                                 | `true`                                                                                     | Automatically pad `{{ \| }}` on `Space` (keeping the cursor centered) and collapse empty `{{ \| }}` back on `Backspace`.                                                                                                |
| `ansibleLens.ansible.rootPaths`      | `string[]`                                                | `[]`                                                                                       | Explicit Ansible project root directories (relative to workspace root or absolute) for monorepos without an `ansible.cfg`.                                                                                              |
| `ansibleLens.docs.ctrlClickBehavior` | `"renderedPreview" \| "openInBrowser" \| "disabled"`      | `"renderedPreview"`                                                                        | Controls `Ctrl+Click` (Go to Definition) on module names (with no permanent underlines): `"renderedPreview"` opens rendered Markdown in VS Code, `"openInBrowser"` opens `docs.ansible.com`, `"disabled"` does nothing. |

---

## Automatic Project Config Discovery (`.ansible-lint` & `.yamllint`)

Ansible Lens automatically discovers and parses `.ansible-lint` and `.yamllint` files in pure TypeScript — no Python CLI required.

### Discovery Order & Independent Inheritance

For every open document, Ansible Lens walks upward from the document's directory to the workspace root (or up to 12 parent directories if opened outside a workspace) and checks candidate filenames in priority order within each directory:

- **`.ansible-lint` discovery order:**
  1. `.ansible-lint`
  2. `.ansible-lint.yml`
  3. `.ansible-lint.yaml`
  4. `.config/ansible-lint.yml`
  5. `.config/ansible-lint.yaml`
- **`.yamllint` discovery order:**
  1. `.yamllint`
  2. `.yamllint.yml`
  3. `.yamllint.yaml`

`.ansible-lint` and `.yamllint` are discovered **independently**, so a nested subproject's `.ansible-lint` automatically inherits a repository-root `.yamllint` (or vice versa).

### Supported `.ansible-lint` Keys

- **`profile`**: Maps `min` → `minimal`, `basic` → `basic`, `moderate` / `safety` / `shared` → `moderate`, and `production` → `production`.
- **`skip_list`**: Suppresses matching rules, parent scopes (`yaml`, `name`, `fqcn`, `jinja`, `key-order`, `var-naming`), `key-order[play]` / `key-order[task]`, and legacy aliases (also disables corresponding CST formatter transforms such as `yaml[truthy]`, `yaml[document-start]`, `yaml[comments]`, `key-order`, and `jinja[spacing]`).
- **`warn_list`**: Keeps matched rules at `warning` severity even when `profile: production` is active.
- **`write_list` / `write_exclude_list`**: Controls which safe rules `source.fixAll.ansibleLens` may auto-fix (`all`, `none`, or specific rule IDs/scopes).
- **`exclude_paths`**: Skips matching paths (for example `.cache/`, `tests/fixtures/`, `**/*.yml`) in formatting, safe auto-fix, `yaml[line-length]`, and semantic linting.
- **`extra_vars`**: Automatically exempts dictionary keys defined under `extra_vars:` from `undefined-variable` diagnostics (merged with `ansibleLens.lint.extraVars`).

### Supported `.yamllint` `rules:` Keys

- **`line-length`**: `max: <int>` or `disable` / `false` (`enable` / `true`).
- **`indentation`**: `spaces: <int>` and `indent-sequences: true | false | whatever | consistent`.
- **`truthy`**: `disable` / `false`, `enable` / `true`, `allowed-values: [...]`, and `check-keys`.
- **`document-start`**: `present: true | false` or `disable` / `false` (`enable` / `true`).
- **`comments`**: `min-spaces-from-content: <int>`, `require-starting-space: true | false`, or `disable` / `false`.
- **`empty-lines`**: `max: <int>` and `max-end: <int>`.
- **`braces`**: `min-spaces-inside: <int>` and `max-spaces-inside: <int>`.
- **`brackets`**: `min-spaces-inside: <int>` and `max-spaces-inside: <int>`.

### Precedence & Live File Watcher Reload

- **Precedence:** Discovered **`.yamllint` rules override built-in defaults and fallback `ansibleLens.format.*` settings** (for example, `.yamllint` `line-length.max: 120` or `indentation.spaces: 4` takes precedence over the default `160` / `2`), while `.ansible-lint` `skip_list` overrides individual formatting rules such as `yaml[truthy]` or `key-order`. Explicit VS Code `ansibleLens.lint.profile` / `ansibleLens.lint.rules` settings override `.ansible-lint` when specified.
- **Live Reload:** Built-in workspace file watchers monitor `.ansible-lint*` and `.yamllint*` for create, edit, and delete events, invalidating cached config and re-validating all open documents immediately without restarting VS Code.

---

## Inline Formatter & Linter Suppressions

The CST formatter and linter recognize standard inline directives and protect opaque Ansible constructs automatically:

- **Block suppression (`# fmt: off` / `# fmt: on`):** Preserves everything between `# fmt: off` and `# fmt: on` (or `# ansible-lens: fmt-off` / `# ansible-lens: fmt-on`) verbatim; if unclosed, protection extends through end-of-file.
- **Single-line suppression (`# fmt: skip`):** End-of-line `# fmt: skip` preserves the current line; a standalone `# fmt: skip` line preserves the next non-blank line.
- **Node suppression (`# prettier-ignore` / `# ansible-lens-ignore`):** Leaves the following YAML node (task, play, mapping, or sequence item) untouched across formatting and safe auto-fixes.
- **Linter & combined pragmas (`# noqa`):** `# noqa`, `# noqa: <rule>`, and `# noqa <rules...>` suppress matching diagnostics and prevent `source.fixAll.ansibleLens` / formatting from rewriting suppressed rules on that line/task. Combined `#` segments such as `# fmt: skip # noqa: fqcn` apply both directives cleanly. See [`docs/rules.md` — `# noqa` Suppression Pragmas](./rules.md#6-noqa-suppression-pragmas).
- **Automatic Opaque & Safety Protections:**
  - **`!vault |` and inline `!vault` payloads:** Encrypted ciphertexts are preserved verbatim (only adjusting parent indent if needed) and excluded from `yaml[line-length]` and `jinja[spacing]`.
  - **`!unsafe` tags:** Scalar, map, and sequence values tagged with `!unsafe` are never mutated by formatting, `jinja[spacing]`, `no-free-form`, `name[casing]`, or `no-jinja-when`.
  - **`{% raw %}...{% endraw %}` and block scalars (`|` / `>`):** Raw Jinja sections, `{# ... #}` comments, and literal/folded multiline block scalars are never altered.
  - **Syntax-broken YAML, non-Ansible YAML, and `.j2` templates:** Documents with YAML syntax errors, unquoted brace-colon collisions (`msg: {{ x }}`), non-Ansible YAML (Kubernetes, Docker Compose, GitHub Actions), or `.j2` extensions immediately return zero edits so partial files are never corrupted.

---

## VS Code Format on Save & `redhat.vscode-yaml` Coexistence

### Recommended: Format on Save + Safe Auto-Fixes (`[ansible]` & `[yaml]`)

To format Ansible files and apply safe auto-fixes (`fqcn`, `no-free-form`, `jinja[spacing]`, `yaml-truthy`, `key-order`, `name[casing]`, `no-jinja-when`) automatically on save:

```json
{
  "[ansible]": {
    "editor.defaultFormatter": "amr-io.ansible-lens",
    "editor.formatOnSave": true,
    "editor.codeActionsOnSave": {
      "source.fixAll.ansibleLens": "explicit"
    }
  },
  "[yaml]": {
    "editor.defaultFormatter": "amr-io.ansible-lens",
    "editor.formatOnSave": true,
    "editor.codeActionsOnSave": {
      "source.fixAll.ansibleLens": "explicit"
    }
  }
}
```

> **Smart Hybrid Activation:** Even when `amr-io.ansible-lens` is set as your `[yaml]` default formatter, Kubernetes manifests, Docker Compose files, and GitHub Actions workflows are automatically ignored with zero edits.

### Coexisting with `redhat.vscode-yaml` as `[yaml]` Default Formatter

If you prefer keeping `redhat.vscode-yaml` (or Prettier) as your default formatter for `[yaml]` files, keep `redhat.vscode-yaml` as `editor.defaultFormatter` for `[yaml]`, run **Ansible Lens** Safe Auto-Fixes on save (`"source.fixAll.ansibleLens": "explicit"`), and invoke **`Ansible Lens: Format Document`** (`ansibleLens.formatDocument`) explicitly via the Command Palette or a keybinding on Ansible YAML files:

```json
{
  "[yaml]": {
    "editor.defaultFormatter": "redhat.vscode-yaml",
    "editor.formatOnSave": true,
    "editor.codeActionsOnSave": {
      "source.fixAll.ansibleLens": "explicit"
    }
  },
  "[ansible]": {
    "editor.defaultFormatter": "amr-io.ansible-lens",
    "editor.formatOnSave": true,
    "editor.codeActionsOnSave": {
      "source.fixAll.ansibleLens": "explicit"
    }
  }
}
```

---

## Example `.vscode/settings.json`

### Standard Project

```json
{
  "ansibleLens.lint.enabled": true,
  "ansibleLens.lint.profile": "moderate",
  "ansibleLens.lint.extraVars": ["deploy_release_sha", "vault_master_token"],
  "ansibleLens.lint.rules": {
    "package-latest": "error",
    "var-naming[no-role-prefix]": "warning"
  },
  "ansibleLens.format.enabled": true,
  "ansibleLens.format.lineLength": 160,
  "ansibleLens.format.applySafeFixes": false,
  "ansibleLens.jinja.autoSpaceBraces": true
}
```

### Nested Monorepo (e.g. `repo-root/infra/ansible/`)

Ansible Lens automatically walks upward from each open file toward the workspace root to locate the nearest `ansible.cfg` (parsing `roles_path` and `inventory`) or nearest parent containing `roles/`, `inventory/`, or `group_vars/`. If your nested monorepo does not use `ansible.cfg` or standard directory markers, specify `ansibleLens.ansible.rootPaths`:

```json
{
  "ansibleLens.ansible.rootPaths": ["infra/ansible", "services/webapp/deploy"]
}
```

### Air-Gapped / Corporate Mirror Environment

```json
{
  "ansibleLens.metadata.autoDownload": true,
  "ansibleLens.metadata.manifestUrl": "https://artifacts.internal.example.com/ansible-lens/metadata-latest/manifest.json"
}
```

---

## Commands

Open the VS Code Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`):

| Command ID                        | Title                                         | Description                                                                                                                                                             |
| --------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ansibleLens.formatDocument`      | **Ansible Lens: Format Document**             | Formats the active Ansible YAML document using the pure CST formatter (useful alongside `redhat.vscode-yaml` when `ansibleLens` is not the default `[yaml]` formatter). |
| `ansibleLens.openOfficialDocs`    | **Ansible Lens: Open Official Docs**          | Opens `https://docs.ansible.com` in your browser.                                                                                                                       |
| `ansibleLens.refreshMetadata`     | **Ansible Lens: Refresh Collection Metadata** | Re-indexes workspace playbooks, roles, `vars_files`, `.j2` templates, `.ansible-lint`/`.yamllint` configs, and metadata packs.                                          |
| `ansibleLens.convertFileToFqcn`   | **Ansible Lens: Convert File to FQCN**        | Converts all short module names in the active file to their canonical `ansible.builtin.*` FQCNs in one click.                                                           |
| `ansibleLens.copyDiagnosticsInfo` | **Ansible Lens: Copy Diagnostics Info**       | Copies OS, VS Code version, extension version, detected `ansibleRoot`, loaded collection packs, and recent errors to the clipboard for bug reports.                     |
