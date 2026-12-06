# Configuration

Configure Ansible Lens in VS Code settings (`File > Preferences > Settings`) or `.vscode/settings.json`. Changes apply immediately without restarting VS Code.

## Quick Setup

### 1. Format on Save + Safe Auto-Fixes (`[ansible]` & `[yaml]`)

Format Ansible YAML files and run the 7 safe auto-fixes automatically on save (`fqcn`, `no-free-form`, `jinja[spacing]`, `yaml-truthy`, `key-order`, `name[casing]`, `no-jinja-when`). Non-Ansible YAML files like Kubernetes manifests, Docker Compose, and GitHub Actions workflows are skipped automatically.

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

### 2. Keep `redhat.vscode-yaml` as `[yaml]` Default Formatter

To keep `redhat.vscode-yaml` formatting generic YAML files while still running Ansible Lens safe auto-fixes on save, leave `redhat.vscode-yaml` as the `[yaml]` default formatter and run **`Ansible Lens: Format Document`** (`ansibleLens.formatDocument`) from the Command Palette or via a keybinding when you want full formatting:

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

### 3. Nested Monorepo (`ansibleLens.ansible.rootPaths`)

Ansible Lens walks upward from open files to find `ansible.cfg` or standard directories (`roles/`, `inventory/`, `group_vars/`, `host_vars/`). For monorepos without `ansible.cfg`, specify explicit roots relative to the workspace or as absolute paths:

```json
{
  "ansibleLens.ansible.rootPaths": ["infra/ansible", "services/webapp/deploy"]
}
```

### 4. Air-Gapped / Custom Metadata Mirror (`ansibleLens.metadata.manifestUrl`)

Point `ansibleLens.metadata.manifestUrl` to an internal HTTP mirror hosting `manifest.json` and `.json.gz` collection packs:

```json
{
  "ansibleLens.metadata.autoDownload": true,
  "ansibleLens.metadata.manifestUrl": "https://mirror.internal.example.com/ansible-lens/manifest.json"
}
```

## Settings Reference

| Setting                              | Type                                                      | Default                                                                                    | Description                                                                                                        |
| ------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `ansibleLens.lint.enabled`           | `boolean`                                                 | `true`                                                                                     | Enable static linting and workspace project integrity checks.                                                      |
| `ansibleLens.lint.profile`           | `"minimal" \| "basic" \| "moderate" \| "production"`      | `"moderate"`                                                                               | Lint profile controlling active rules and warning severity.                                                        |
| `ansibleLens.lint.rules`             | `Record<string, "error" \| "warning" \| "info" \| "off">` | `{}`                                                                                       | Override severity for individual rules by rule ID.                                                                 |
| `ansibleLens.lint.extraVars`         | `string[]`                                                | `[]`                                                                                       | Runtime variables (from `-e` / `--extra-vars` or CI) exempted from `undefined-variable`.                           |
| `ansibleLens.format.enabled`         | `boolean`                                                 | `true`                                                                                     | Enable Ansible YAML document and selection formatting.                                                             |
| `ansibleLens.format.keyOrder`        | `boolean`                                                 | `true`                                                                                     | Canonicalize play, task, handler, and block keys (`name` first; `block`/`rescue`/`always` last).                   |
| `ansibleLens.format.jinjaSpacing`    | `boolean`                                                 | `true`                                                                                     | Normalize spacing inside single-line `{{ ... }}` and `{% ... %}` expressions when formatting.                      |
| `ansibleLens.format.lineLength`      | `integer` (`>= 0`)                                        | `160`                                                                                      | Maximum YAML line length for `yaml[line-length]` when `.yamllint` does not set one (`0` disables).                 |
| `ansibleLens.format.applySafeFixes`  | `boolean`                                                 | `false`                                                                                    | Also apply safe semantic fixes (`fqcn`, `no-free-form`, `name[casing]`, `no-jinja-when`) during `Format Document`. |
| `ansibleLens.metadata.autoDownload`  | `boolean`                                                 | `true`                                                                                     | Download unloaded collection metadata packs in the background with SHA-256 verification.                           |
| `ansibleLens.metadata.manifestUrl`   | `string`                                                  | `"https://github.com/amr-io/ansible-lens/releases/download/metadata-latest/manifest.json"` | Remote or internal mirror URL for `manifest.json` and `.json.gz` collection packs.                                 |
| `ansibleLens.jinja.autoSpaceBraces`  | `boolean`                                                 | `true`                                                                                     | Pad empty `{{}}` to `{{  }}` on Space and collapse back on Backspace.                                              |
| `ansibleLens.ansible.rootPaths`      | `string[]`                                                | `[]`                                                                                       | Explicit Ansible project root directories for monorepos without `ansible.cfg`.                                     |
| `ansibleLens.docs.ctrlClickBehavior` | `"renderedPreview" \| "openInBrowser" \| "disabled"`      | `"renderedPreview"`                                                                        | Action when Ctrl+Clicking a module name (`renderedPreview`, `openInBrowser`, or `disabled`).                       |

## `.ansible-lint` & `.yamllint` Discovery

For each open file, Ansible Lens walks upward to the workspace root (or up to 12 parent directories if outside a workspace) and picks the first match in each folder:

- **`.ansible-lint` search order:** `.ansible-lint`, `.ansible-lint.yml`, `.ansible-lint.yaml`, `.config/ansible-lint.yml`, `.config/ansible-lint.yaml`
- **`.yamllint` search order:** `.yamllint`, `.yamllint.yml`, `.yamllint.yaml`

`.ansible-lint` and `.yamllint` are discovered independently, so a subdirectory `.ansible-lint` still inherits a root `.yamllint` (and vice versa).

Supported `.ansible-lint` keys:

- `profile`: maps `min` -> `minimal`, `basic` -> `basic`, `moderate` / `safety` / `shared` -> `moderate`, `production` -> `production`.
- `skip_list`: disables matching rules and parent scopes (`yaml`, `name`, `fqcn`, `jinja`, `key-order`, `key-order[play]`, `key-order[task]`, `var-naming`). Also turns off matching formatter transforms (`yaml[truthy]`, `yaml[document-start]`, `yaml[comments]`, `key-order`, `jinja[spacing]`).
- `warn_list`: keeps matched rules at `warning` even under `profile: production`.
- `write_list` / `write_exclude_list`: controls which safe rules `source.fixAll.ansibleLens` may auto-fix (`all`, `none`, or specific rule IDs).
- `exclude_paths`: skips matching files and directories during linting and formatting.
- `extra_vars`: dictionary keys exempt from `undefined-variable` (merged with `ansibleLens.lint.extraVars`).

Supported `.yamllint` `rules:` keys:

- `line-length`: `max`, `disable`/`false`, `enable`/`true`
- `indentation`: `spaces`, `indent-sequences` (`true`, `false`, `whatever`, `consistent`)
- `truthy`: `disable`/`false`, `enable`/`true`, `allowed-values`, `check-keys`
- `document-start`: `present`, `disable`/`false`, `enable`/`true`
- `comments`: `min-spaces-from-content`, `require-starting-space`, `disable`/`false`, `enable`/`true`
- `empty-lines`: `max`, `max-end`
- `braces`: `min-spaces-inside`, `max-spaces-inside`
- `brackets`: `min-spaces-inside`, `max-spaces-inside`

**Precedence & live reload:** For formatting style, `.ansible-lint` `skip_list` overrides `.yamllint` rules, and `.yamllint` rules override `ansibleLens.format.*` defaults. For linting, setting `ansibleLens.lint.profile` to anything other than `"moderate"` overrides `.ansible-lint` `profile`, and `ansibleLens.lint.rules` overrides individual rule severities. File watchers monitor `.ansible-lint*` and `.yamllint*` and reload open documents automatically when config files are created, edited, or deleted.

## Inline Suppressions & Protected Blocks

Use inline comments to skip formatting or linting on specific lines or blocks:

- `# fmt: off` / `# fmt: on` (or `# ansible-lens: fmt-off` / `# ansible-lens: fmt-on`): keeps everything between the markers untouched (through end-of-file if `# fmt: on` is omitted).
- `# fmt: skip`: skips formatting on the current line (end-of-line) or the next non-blank line (own line above).
- `# prettier-ignore` / `# ansible-lens-ignore`: keeps the following YAML task, play, mapping, or sequence item untouched across formatting and safe auto-fixes.
- `# noqa`: suppresses lint rules and prevents safe auto-fixes from modifying suppressed lines. See [Rules Reference](./rules.md).

The following constructs are protected automatically and never modified by formatting:

- `!vault |` blocks and inline `!vault` payloads.
- `!unsafe` scalar, mapping, and sequence values.
- `{% raw %}...{% endraw %}` tags, `{# ... #}` Jinja comments, and multiline block scalars (`|` / `>`).
- Files with YAML syntax errors, unquoted brace-colon lines (`msg: {{ x }}`), `.j2` templates, and non-Ansible YAML (Kubernetes, Docker Compose, GitHub Actions).

## Commands

Run from the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`):

| Command ID                        | Title                                       | Description                                                                                 |
| --------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `ansibleLens.formatDocument`      | `Ansible Lens: Format Document`             | Formats the active Ansible YAML document even if another formatter owns `[yaml]`.           |
| `ansibleLens.openOfficialDocs`    | `Ansible Lens: Open Official Docs`          | Opens `https://docs.ansible.com` in your browser.                                           |
| `ansibleLens.refreshMetadata`     | `Ansible Lens: Refresh Collection Metadata` | Re-indexes workspace files, configs, and loaded metadata packs.                             |
| `ansibleLens.convertFileToFqcn`   | `Ansible Lens: Convert File to FQCN`        | Expands all short module names in the active file to FQCNs.                                 |
| `ansibleLens.copyDiagnosticsInfo` | `Ansible Lens: Copy Diagnostics Info`       | Copies environment, root detection, loaded collections, and recent errors to the clipboard. |
