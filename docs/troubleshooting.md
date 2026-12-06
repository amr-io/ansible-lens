# Troubleshooting

Common fixes for formatting, config precedence, nested monorepos, extension coexistence, and offline setups.

## Copying Diagnostics Info

Before opening a bug report, run **`Ansible Lens: Copy Diagnostics Info`** from the VS Code Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`).

It copies your OS version, VS Code version, extension version, detected `ansibleRoot`, configured root paths, loaded collection packs, indexed document/variable counts, and recent errors to the clipboard.

## Formatting Didn't Change My File

If `Format Document` or Format on Save makes no changes, check these causes:

- **Non-Ansible YAML detection:** Files matching Kubernetes (`apiVersion:` + `kind:`), Docker Compose (`services:`), or GitHub Actions (`.github/workflows/*.yml` or `on:` + `jobs:`) are skipped intentionally. For standalone Ansible files with non-standard names and no `ansible.cfg`, switch the VS Code language mode in the bottom-right status bar to `Ansible` or set `ansibleLens.ansible.rootPaths`.
- **`.j2` Jinja2 templates:** Template files get completion, hover, and `undefined-variable` linting, but are never reformatted.
- **YAML syntax errors or unquoted `{{ ... }}`:** Documents with broken YAML syntax or unquoted values like `msg: {{ foo }}` return zero edits so partial edits do not corrupt your file. Quote the value (`msg: '{{ foo }}'`) and format again.
- **Suppression comments or exclusions:** Check for `# fmt: off`, `# fmt: skip`, `# prettier-ignore`, `# ansible-lens-ignore`, or a matching pattern in `.ansible-lint` `exclude_paths`.
- **Formatter disabled or overridden:** Confirm `"ansibleLens.format.enabled": true`. If `redhat.vscode-yaml` or Prettier is your `[yaml]` `editor.defaultFormatter`, either update your language settings or run **`Ansible Lens: Format Document`** from the Command Palette. See [Quick Setup](./configuration.md#quick-setup).

## A Rule or Formatting Style Ignores My VS Code Settings

Project config files take precedence over VS Code fallback settings so team repositories stay consistent:

- **`.yamllint` overrides `ansibleLens.format.*`:** Settings in `.yamllint` (`line-length`, `indentation`, `truthy`, `document-start`, `comments`, `empty-lines`, `braces`, `brackets`) override `ansibleLens.format.lineLength` and default formatting options.
- **`.ansible-lint` `skip_list` overrides formatting rules:** Skipping `yaml[truthy]`, `yaml[document-start]`, `yaml[comments]`, `key-order`, or `jinja[spacing]` in `.ansible-lint` disables those formatting transforms as well.
- **Lint profile vs. `.ansible-lint`:** `.ansible-lint` `profile:` applies whenever `ansibleLens.lint.profile` is left at its `"moderate"` default. To override a project's `.ansible-lint` profile in VS Code, set `ansibleLens.lint.profile` to `"minimal"`, `"basic"`, or `"production"`, or override individual rules in `ansibleLens.lint.rules`.

File watchers automatically reload `.ansible-lint*` and `.yamllint*` whenever they change on disk; no VS Code restart is required.

## Nested Monorepos (Windows, macOS & Linux)

If you open a monorepo root (such as `C:\repos\my-app\` or `/home/user/my-app/`) where Ansible lives in a subfolder (`my-app/ansible/`), Ansible Lens finds the Ansible root in three steps:

1. **Nearest `ansible.cfg`:** Walks upward from each open file toward the workspace root to locate `ansible.cfg` and reads `roles_path` and `inventory` from `[defaults]`.
2. **Directory markers:** If no `ansible.cfg` exists, walks upward to the nearest directory containing `roles/`, `inventory/`, `inventories/`, `group_vars/`, or `host_vars/`.
3. **Explicit `rootPaths`:** For custom folder layouts without `ansible.cfg` or standard markers, configure `ansibleLens.ansible.rootPaths` in `.vscode/settings.json`:

```json
{
  "ansibleLens.ansible.rootPaths": ["infra/ansible"]
}
```

## Coexisting with `redhat.vscode-yaml` & `redhat.ansible`

- **`redhat.vscode-yaml`:** Ansible Lens leaves Kubernetes, Docker Compose, and GitHub Actions YAML files to `redhat.vscode-yaml`, so both extensions can stay enabled together. See [Quick Setup](./configuration.md#quick-setup) for formatter setup options.
- **`redhat.ansible`:** Running both extensions on Ansible files attaches two language servers and produces duplicate hovers and diagnostics. If you use Ansible Lens, disable `redhat.ansible` for the workspace (`Extensions > Ansible > Disable (Workspace)`).

## Offline / Verifiable `.vsix` Install

### Verify and Install the `.vsix`

1. Download `ansible-lens-<version>.vsix`, `sbom.cdx.json`, and `SHA256SUMS.txt` from [GitHub Releases](https://github.com/amr-io/ansible-lens/releases).
2. Verify the SHA-256 checksum and SLSA build provenance:
   ```bash
   sha256sum -c SHA256SUMS.txt
   gh attestation verify ansible-lens-<version>.vsix --repo amr-io/ansible-lens
   ```
3. Install in VS Code:
   ```bash
   code --install-extension ansible-lens-<version>.vsix
   ```

### Air-Gapped Collection Metadata Packs

`ansible.builtin` is bundled inside the `.vsix` and works offline with no configuration. For additional collections (`ansible.posix`, `community.general`, `kubernetes.core`, etc.):

- **Internal HTTP mirror:** Download `manifest.json` and the `.json.gz` packs from the [`metadata-latest` GitHub Release](https://github.com/amr-io/ansible-lens/releases/tag/metadata-latest), host them internally, and set `ansibleLens.metadata.manifestUrl`:
  ```json
  {
    "ansibleLens.metadata.manifestUrl": "https://mirror.internal.example.com/ansible-lens/manifest.json"
  }
  ```
- **Completely offline workstation:** Copy `manifest.json` and the `.json.gz` files into `~/.cache/ansible-lens/metadata/` (or `%USERPROFILE%\.cache\ansible-lens\metadata\` on Windows) and disable background downloads:
  ```json
  {
    "ansibleLens.metadata.autoDownload": false
  }
  ```
