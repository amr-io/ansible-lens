# Lint & Project Integrity Rules

Ansible Lens includes 30 built-in rules under the MIT License that run locally in pure TypeScript without Python or `ansible-lint`. Every rule honors `.ansible-lint`, `.yamllint`, VS Code `ansibleLens.lint.*` settings, and inline `# noqa` comments.

## Profiles

Configure the active rule set with `ansibleLens.lint.profile` or `profile:` in `.ansible-lint`, and override individual rules with `ansibleLens.lint.rules` or `skip_list`:

- `minimal`: syntax and module schema checks (`yaml-syntax`, `unknown-module`, `unknown-param`, `missing-required-param`, `invalid-choice`, `param-type-mismatch`, `duplicate-keys`).
- `basic`: all rules except `var-naming[no-role-prefix]`.
- `moderate` (default): all 30 rules at their default severities.
- `production`: all 30 rules enabled, elevating default `warning` diagnostics to `error` unless listed in `.ansible-lint` `warn_list`.

```json
{
  "ansibleLens.lint.profile": "moderate",
  "ansibleLens.lint.rules": {
    "var-naming[no-role-prefix]": "off",
    "package-latest": "error"
  },
  "ansibleLens.lint.extraVars": ["env_name", "ci_build_number"]
}
```

## Safe Auto-Fixes vs. Manual Quick-Fixes

Ansible Lens separates semantics-preserving auto-fixes from edits that require human review:

- **Safe auto-fixes (7 rules):** run automatically on `source.fixAll.ansibleLens` (for example, on Save) and when `ansibleLens.format.applySafeFixes` is `true`. These are `fqcn`, `no-free-form`, `jinja[spacing]`, `yaml-truthy`, `key-order`, `name[casing]`, and `no-jinja-when`. Three of them (`yaml-truthy`, `jinja[spacing]`, and `key-order`) also run during normal layout formatting unless disabled. Safe auto-fixes honor `.ansible-lint` `write_list`, `write_exclude_list`, `skip_list`, `exclude_paths`, `# noqa`, and `# fmt` comments.
- **Manual Quick-Fixes (13 rules):** never run automatically on Save; trigger them individually via VS Code Quick-Fix (`Ctrl+.` on Windows/Linux, `Cmd+.` on macOS).
- **Diagnostic only (10 rules):** report problems in the editor without automated edits.

## Suppressing Rules (`# noqa`)

Add `# noqa` at the end of a line, on the line above a task or play, or on a task header (`- name: ... # noqa: fqcn`) to suppress the entire task. You can separate multiple rules with commas or spaces, omit the colon (`# noqa fqcn`), use bare `# noqa` / `# noqa: *` for all rules, or combine pragmas (`# fmt: skip # noqa: fqcn`). `#` characters inside quoted strings or block scalars are ignored.

```yaml
---
# noqa: key-order[play]
- hosts: all
  name: legacy play layout # noqa: name[casing]
  tasks:
    # noqa: key-order[task], no-free-form[raw]
    - when: '{{ legacy_flag }}' # noqa: no-jinja-when
      copy: src=app.conf dest=/etc/app.conf
      name: Deploy config

    - name: Keep compact expression # fmt: skip # noqa: fqcn
      debug:
        msg: '{{a+b}}' # noqa: jinja

    - name: Suppress all rules on this line
      ansible.builtin.service:
        name: nginx
        enabled: yes # noqa
```

Both `# noqa` and `.ansible-lint` (`skip_list`, `warn_list`, `write_list`) match parent scopes and legacy aliases:

| Scope / Alias                               | Matched Rule ID(s)                                                                            |
| ------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `yaml`                                      | `yaml[line-length]`, `yaml-truthy` (`yaml[truthy]`), `yaml[comments]`, `yaml[document-start]` |
| `name`                                      | `name[casing]`, `name-missing` (`name[missing]`)                                              |
| `fqcn`, `fqcn[action]`, `fqcn[action-core]` | `fqcn`                                                                                        |
| `key-order`                                 | `key-order` (both `key-order[play]` and `key-order[task]`)                                    |
| `key-order[play]`, `key-order[task]`        | `key-order` scoped to plays or tasks                                                          |
| `jinja`                                     | `jinja[spacing]`                                                                              |
| `var-naming`                                | `var-naming[no-role-prefix]`                                                                  |
| `yaml[truthy]`                              | `yaml-truthy`                                                                                 |
| `name[missing]`                             | `name-missing`                                                                                |
| `yaml[key-duplicates]`                      | `duplicate-keys`                                                                              |
| `no-free-form[raw]`                         | `no-free-form`                                                                                |

## All 30 Rules

| Rule ID                      | Default                             | Fix              | Checks                                                                                          |
| ---------------------------- | ----------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `yaml-syntax`                | `error`                             | Diagnostic only  | YAML syntax errors and unclosed Jinja2 delimiters                                               |
| `duplicate-keys`             | `error`                             | Diagnostic only  | Duplicate YAML keys in the same mapping                                                         |
| `yaml-truthy`                | `warning`                           | Safe auto-fix    | Unquoted YAML 1.1 booleans (`yes`, `no`, `on`, `off`, `TRUE`, `FALSE`)                          |
| `yaml[line-length]`          | `warning`                           | Diagnostic only  | Lines exceeding the configured character limit (default `160`)                                  |
| `jinja[spacing]`             | `warning`                           | Safe auto-fix    | Spacing inside single-line `{{ ... }}` and `{% ... %}` expressions/tags                         |
| `unknown-module`             | `error` (`info` if unloaded)        | Manual Quick-Fix | Unrecognized module names and unloaded collection FQCNs                                         |
| `unknown-param`              | `error`                             | Manual Quick-Fix | Unrecognized module parameters and nested `suboptions`                                          |
| `missing-required-param`     | `error`                             | Diagnostic only  | Required module parameters omitted from a task                                                  |
| `invalid-choice`             | `error`                             | Manual Quick-Fix | Static values outside a parameter's allowed `choices`                                           |
| `param-type-mismatch`        | `warning`                           | Diagnostic only  | Static scalar/collection types that mismatch a parameter's type                                 |
| `deprecated-module`          | `warning`                           | Manual Quick-Fix | Deprecated modules that have a documented replacement                                           |
| `fqcn`                       | `warning`                           | Safe auto-fix    | Short module names (`copy`) instead of FQCNs (`ansible.builtin.copy`)                           |
| `no-free-form`               | `warning`                           | Safe auto-fix    | Inline `key=value` task arguments instead of structured YAML mappings                           |
| `key-order`                  | `warning`                           | Safe auto-fix    | Play, task, handler, and `block` keys out of canonical order                                    |
| `name-missing`               | `warning`                           | Manual Quick-Fix | Tasks missing a `name:` key                                                                     |
| `name[casing]`               | `warning`                           | Safe auto-fix    | Play, task, handler, or `block` `name:` starting with lowercase `a`-`z`                         |
| `no-jinja-when`              | `warning`                           | Safe auto-fix    | Unnecessary `{{ ... }}` or `{% ... %}` delimiters in `when:`                                    |
| `no-changed-when`            | `warning`                           | Manual Quick-Fix | `command`, `shell`, or `raw` tasks missing `changed_when:`, `creates:`, or `removes:`           |
| `command-instead-of-module`  | `warning`                           | Manual Quick-Fix | `command`/`shell` calls covered by idempotent modules (`git`, `curl`, `apt`, `systemctl`, etc.) |
| `package-latest`             | `warning`                           | Manual Quick-Fix | Package tasks (`apt`, `dnf`, `yum`, `package`, `pip`, `apk`) using `state: latest`              |
| `risky-file-permissions`     | `warning`                           | Manual Quick-Fix | `file`, `copy`, `template`, or `lineinfile` missing `mode:` or using `0777` / `a+rwx`           |
| `hardcoded-secret`           | `warning`                           | Manual Quick-Fix | Plaintext strings assigned to secret-like keys (`password`, `token`, `api_key`, etc.)           |
| `undefined-variable`         | `warning`                           | Manual Quick-Fix | Jinja2 variables not defined in the workspace variable graph                                    |
| `var-naming[no-role-prefix]` | `warning`                           | Manual Quick-Fix | Role variables missing the `<role>_` prefix (names starting with `_` are exempt)                |
| `missing-role`               | `warning` (`error` if invalid path) | Diagnostic only  | Role names in `roles:` or `include_role`/`import_role` missing on disk                          |
| `missing-role-tasks`         | `warning`                           | Diagnostic only  | Role directories missing `tasks/main.yml` or `tasks/main.yaml`                                  |
| `missing-handler`            | `warning`                           | Manual Quick-Fix | `notify:` targets not matching any handler `name:` or `listen:` topic                           |
| `missing-src-file`           | `warning`                           | Diagnostic only  | Static `copy` or `template` `src:` files missing from `files/` or `templates/`                  |
| `missing-vars-file`          | `warning`                           | Diagnostic only  | Static play `vars_files:` paths missing on disk                                                 |
| `unknown-inventory-host`     | `warning`                           | Diagnostic only  | Static play `hosts:` targets missing from workspace inventory (`all` and `localhost` exempt)    |

## Rule Notes & Edge Cases

### `yaml[line-length]`

Line length defaults to `160` (`ansibleLens.format.lineLength` or `.yamllint` `rules.line-length.max`; `0` disables). The formatter never force-wraps lines. Exempt lines include:

- `http://` and `https://` URLs where the rest of the line fits within the limit.
- `!vault |` ciphertext headers/hex lines and inline `!vault $ANSIBLE_VAULT;...` payloads.
- Single unbreakable tokens (`allow-non-breakable-words`), `.j2` templates, `# noqa`, and `# yamllint disable-line` / `disable` / `enable` / `disable-file` (line 1).

```yaml
# Exempt long URL and yamllint directive
url: https://artifacts.internal.example.com/releases/very/long/versioned/artifact/path/that/exceeds/one/hundred/sixty/characters/app-amd64.tar.gz
# yamllint disable-line rule:line-length
long_message: 'Diagnostic exemption for an intentionally long single-line string value exceeding the configured column limit.'
```

### `jinja[spacing]`

Normalizes single-line `{{ expr }}`, `{{- expr -}}`, `{% stmt %}`, and `{%- stmt -%}` values while keeping outer YAML quotes, unary signs (`-1`), scientific notation (`1e-5`), slices (`[1:3]`), and function kwargs (`func(a=1)`) intact. Leaves `{% raw %}...{% endraw %}`, `{# ... #}` comments, `~` string concatenation (`{{ a~b }}`), numeric dot access (`{{ items.0.name }}`), `!unsafe`/`!vault` values, and multiline scalars untouched.

```yaml
# Formatted vs. intentionally preserved
formatted: '{{ app_name | default("web") }}'
raw_kept: '{% raw %}{{unspaced}}{% endraw %}'
tilde_kept: '{{ prefix~suffix }}'
dot_kept: '{{ items.0.name }}'
```

### `key-order`

Orders play, task, handler, and block mappings with `name` first, middle keys in their original order, and `block`, `rescue`, `always` last. Inline and leading comments stay attached to each key. Non-task `vars:` dictionaries are not reordered.

```yaml
# Before
- when: ansible_facts['os_family'] == 'Debian'
  # Keep comment attached to apt task
  ansible.builtin.apt:
    name: nginx
    state: present
  name: Install web stack

# After (Safe auto-fix / Format Document)
- name: Install web stack
  when: ansible_facts['os_family'] == 'Debian'
  # Keep comment attached to apt task
  ansible.builtin.apt:
    name: nginx
    state: present
```

### `no-free-form`

Converts inline `key=value` task arguments into a YAML mapping and upgrades the module to its FQCN. Plain `command:` / `shell:` strings without module kwargs (such as `command: echo hi`) and pure free-form modules (`meta`, `include_tasks`, `import_tasks`, `include_playbook`, `import_playbook`, `include_vars`, `raw`, `script`, `add_host`, `group_by`, `include`) are exempt, while `command: chdir=/tmp echo hi` expands into `chdir:` and `cmd:`.

```yaml
# Before
- name: Create app directory
  file: path=/opt/app state=directory mode=0755

# After (Safe auto-fix)
- name: Create app directory
  ansible.builtin.file:
    path: /opt/app
    state: directory
    mode: '0755'
```

### `undefined-variable`

Skips `item`, `ansible_loop`, custom `loop_control.loop_var`, Ansible magic variables (`hostvars`, `groups`, `inventory_hostname`, `playbook_dir`, `omit`, etc.), `ansible_*` facts, template-local `{% for %}` / `{% set %}` bindings, expressions guarded with `| default(...)`, `| d(...)`, `is defined`, or `is undefined`, and names listed in `ansibleLens.lint.extraVars` or `.ansible-lint` `extra_vars`.

```yaml
# Ignored (guarded with default)
- name: Print optional port
  ansible.builtin.debug:
    msg: '{{ custom_port | default(8080) }}'
```
