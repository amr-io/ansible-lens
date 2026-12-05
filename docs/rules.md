# Ansible Lens — Clean-Room Lint & Project Integrity Rules Reference

All **30** rules in **Ansible Lens** are implemented clean-room in pure TypeScript under the **MIT License** (no Python, no `ansible-lint`, no GPL code). Every rule runs in memory in under 20ms, supports per-rule severity overrides via `ansibleLens.lint.rules` or `.ansible-lint` / `.yamllint`, and honors inline `# noqa` pragmas.

---

## Configuring Rule Severities & Profiles

In your VS Code `settings.json`:

```json
{
  "ansibleLens.lint.enabled": true,
  "ansibleLens.lint.profile": "moderate",
  "ansibleLens.lint.rules": {
    "var-naming[no-role-prefix]": "off",
    "package-latest": "error"
  },
  "ansibleLens.lint.extraVars": ["env_name", "ci_build_number"]
}
```

### Profiles (`ansibleLens.lint.profile`)

- **`minimal`**: Syntax and schema correctness only (`yaml-syntax`, `unknown-module`, `unknown-param`, `missing-required-param`, `invalid-choice`, `param-type-mismatch`, `duplicate-keys`).
- **`basic`**: All `minimal` rules plus formatting, best-practice, security, idempotency, and undefined-variable checks (excludes `var-naming[no-role-prefix]`).
- **`moderate` (default)**: All **30** lint and project integrity rules at their default severities.
- **`production`**: All **30** rules enabled, with all `warning`-level diagnostics elevated to `error` (unless listed in `.ansible-lint` `warn_list`).

---

## 1. Syntax, YAML & Jinja2 Hygiene Rules

### `yaml-syntax` (`error`)

Reports non-fatal YAML CST or unclosed Jinja2 syntax errors while continuing to analyze the rest of the file.

```yaml
# Bad
- name: Unclosed Jinja expression
  ansible.builtin.debug:
    msg: 'Hello {{ user_name'

# Good
- name: Valid Jinja expression
  ansible.builtin.debug:
    msg: 'Hello {{ user_name }}'
```

### `duplicate-keys` (`error`)

Detects duplicate mapping keys inside the same play, task, or variable dictionary (also matched by `# noqa: yaml[key-duplicates]`).

```yaml
# Bad
- name: Install package
  ansible.builtin.apt:
    name: nginx
    state: present
    state: latest

# Good
- name: Install package
  ansible.builtin.apt:
    name: nginx
    state: present
```

### `yaml-truthy` (`warning` — Safe Autofix & 1-Click Quick-Fix)

Flags legacy YAML 1.1 boolean literals (`yes`, `no`, `on`, `off`, `TRUE`, `FALSE`) on unquoted scalar values and normalizes them to YAML 1.2 `true` / `false`. Respects `.yamllint` `rules.truthy.allowed-values` / `truthy: disable`, `# noqa: yaml[truthy]`, and runs automatically under `source.fixAll.ansibleLens`.

```yaml
# Bad
- name: Enable service
  ansible.builtin.service:
    name: nginx
    enabled: yes

# Good
- name: Enable service
  ansible.builtin.service:
    name: nginx
    enabled: true
```

### `yaml[line-length]` (`warning`)

Flags lines exceeding the configured character limit (default **`160`**, configurable via `ansibleLens.format.lineLength` or `.yamllint` `rules.line-length.max`; set to `0` or `line-length: disable` to turn off). Checks both LF (`\n`) and CRLF (`\r\n`) without counting line-ending bytes and never force-wraps YAML scalars or Jinja expressions during formatting.

**Smart Exemptions:**

- **Long URLs:** `http://` and `https://` tokens when the rest of the line fits within the limit.
- **Ansible Vault payloads:** `!vault |` block ciphertext headers/hex lines and inline `!vault $ANSIBLE_VAULT;...` values.
- **Unbreakable tokens:** Single continuous tokens (standalone, after `key:`, `-`, or `#`) matching `allow-non-breakable-words` conventions.
- **Pragmas & Templates:** Lines suppressed with `# noqa`, `# noqa: yaml`, `# noqa: yaml[line-length]`, or `# yamllint disable-line` / `disable` / `disable-file`, as well as `.j2` template files.

```yaml
# Bad (exceeds the 160-character default limit)
- name: Print deployment summary
  ansible.builtin.debug:
    msg: 'Deployment to production cluster eu-west-1 completed successfully across all frontend, backend, worker, and database nodes after running preflight and schema migrations.'

# Good (shortened or split across a folded scalar, while long URLs remain exempt)
- name: Print deployment summary
  ansible.builtin.debug:
    msg: >-
      Deployment to production cluster eu-west-1 completed successfully
      across all nodes after running preflight and schema migrations.
- name: Download release artifact
  ansible.builtin.get_url:
    url: https://artifacts.internal.example.com/releases/very/long/versioned/artifact/path/that/exceeds/one/hundred/sixty/characters/application-linux-amd64.tar.gz
    dest: /opt/app/release.tar.gz
    mode: '0644'
```

### `jinja[spacing]` (`warning` — Safe Autofix)

Enforces canonical spacing inside single-line Jinja2 expressions (`{{ expr }}`, `{{- expr -}}`) and statements (`{% stmt %}`, `{%- stmt -%}`) across scalar values and flow collections while preserving outer YAML quotes. Runs automatically under `source.fixAll.ansibleLens`.

**Smart Exemptions & Formatting Rules:**

- Normalizes binary operators (`|`, `==`, `!=`, `+`, `-`, `*`, `/`, etc.), commas, and dictionary literal colons (`{'k': 1}`), while keeping unary signs (`-1`), scientific notation (`1e-5`), dotted property access, slices (`[1:3]`), and function keyword arguments (`func(a=1)`) compact.
- Skips `{% raw %}...{% endraw %}` blocks, `{# ... #}` Jinja comments, binary `~` concatenation (`{{ a~b }}`), numeric dot access (`{{ foo.0.bar }}`), `!unsafe` / `!vault` tagged values, multiline block scalars (`|` / `>`), multiline flow scalars, unclosed/empty tags, and non-value mapping keys.

```yaml
# Bad
- name: Render greeting
  ansible.builtin.debug:
    msg: '{{greeting|upper}}'
  vars:
    allowed_ports: '{{ports|default([80,443])}}'

# Good
- name: Render greeting
  ansible.builtin.debug:
    msg: '{{ greeting | upper }}'
  vars:
    allowed_ports: '{{ ports | default([80, 443]) }}'
```

---

## 2. Module & Parameter Schema Rules

### `unknown-module` (`error` / `info` — 1-Click Quick-Fix)

Flags unrecognized module names with a Levenshtein _"Replace with `<fqcn>`"_ Quick-Fix. Valid-looking FQCNs from unloaded collections emit a subtle `info` hint and trigger background auto-download when `ansibleLens.metadata.autoDownload` is `true`.

```yaml
# Bad
- name: Copy file
  ansible.builtin.cpy:
    src: app.conf
    dest: /etc/app.conf
    mode: '0644'

# Good
- name: Copy file
  ansible.builtin.copy:
    src: app.conf
    dest: /etc/app.conf
    mode: '0644'
```

### `unknown-param` (`error` — 1-Click Quick-Fix)

Flags unrecognized module options or nested `suboptions` and offers a 1-click replacement with the closest valid option or alias.

```yaml
# Bad
- name: Copy file
  ansible.builtin.copy:
    source_path: app.conf
    dest: /etc/app.conf
    mode: '0644'

# Good
- name: Copy file
  ansible.builtin.copy:
    src: app.conf
    dest: /etc/app.conf
    mode: '0644'
```

### `missing-required-param` (`error` — 1-Click Quick-Fix)

Flags tasks that omit a required module parameter (such as `path` on `ansible.builtin.stat` or `dest` on `ansible.builtin.copy`).

```yaml
# Bad
- name: Check file status
  ansible.builtin.stat: {}

# Good
- name: Check file status
  ansible.builtin.stat:
    path: /etc/nginx/nginx.conf
```

### `invalid-choice` (`error` — 1-Click Quick-Fix)

Validates static scalar values against the option's allowed `choices` list.

```yaml
# Bad
- name: Start nginx
  ansible.builtin.service:
    name: nginx
    state: running

# Good
- name: Start nginx
  ansible.builtin.service:
    name: nginx
    state: started
```

### `param-type-mismatch` (`warning` — 1-Click Quick-Fix)

Checks static YAML scalar/collection types against the module option's declared type (`bool`, `int`, `float`, `list`, `dict`, `str`). Skips values containing Jinja2 `{{ ... }}` expressions.

```yaml
# Bad
- name: Wait for port
  ansible.builtin.wait_for:
    port: 80
    timeout: 'five'

# Good
- name: Wait for port
  ansible.builtin.wait_for:
    port: 80
    timeout: 5
```

### `deprecated-module` (`warning` — 1-Click Quick-Fix)

Warns when a task invokes a deprecated module and offers a 1-click Quick-Fix to replace it with its documented alternative.

---

## 3. Best-Practice, Idempotency & Security Rules

### `fqcn` (`warning` — Safe Autofix, 1-Click Quick-Fix & File-Wide Fix-All)

Encourages Fully Qualified Collection Names (`ansible.builtin.copy` instead of `copy`). Supports per-task Safe Autofix (`source.fixAll.ansibleLens`), manual Quick-Fix, and the file-wide `Ansible Lens: Convert File to FQCN` command.

```yaml
# Bad
- name: Ping host
  ping:

# Good
- name: Ping host
  ansible.builtin.ping:
```

### `no-free-form` (`warning` — Safe Autofix)

Flags tasks that pass inline `key=value` arguments on a single scalar line instead of structured YAML mapping parameters. Its Safe Autofix expands inline `key=value` arguments into a structured YAML mapping, upgrades the module to its canonical FQCN, preserves inline/header comments, and quotes ambiguous numeric/octal/boolean scalars (`"0755"`, `"true"`).

**Smart Exemptions:**

- Plain `command:` / `shell:` strings without module keyword arguments (`command: echo hi` or `shell: FOO=bar echo hi` are exempted, whereas `command: chdir=/tmp echo hi` is expanded into `chdir:` + `cmd:`).
- Pure free-form modules (`meta`, `include_tasks`, `import_tasks`, `include_playbook`, `import_playbook`, `include_vars`, `raw`, `script`, `add_host`, `group_by`, `include`).
- Multiline block scalars (`|` / `>`), `!unsafe` / `!vault` tagged values, Jinja expressions containing `==`, and non-task `vars:` dictionaries.

```yaml
# Bad
- name: Create application directory
  file: path=/opt/app state=directory mode=0755

- name: Run build command in workspace
  command: chdir=/opt/app make build

# Good
- name: Create application directory
  ansible.builtin.file:
    path: /opt/app
    state: directory
    mode: '0755'

- name: Run build command in workspace
  ansible.builtin.command:
    chdir: /opt/app
    cmd: make build

# Also allowed (plain command with no module keyword arguments)
- name: Print greeting
  ansible.builtin.command: echo hi
```

### `key-order` (`warning` — Safe Autofix)

Enforces canonical Ansible mapping key ordering across plays, tasks, pre/post tasks, handlers, and nested `block` items:

- **`name`** always comes first.
- **Middle keys** preserve their original relative order.
- **`block` → `rescue` → `always`** always appear last in that order.

Its Safe Autofix (also executed during `Format Document`) reorders keys directly on the YAML CST while keeping both inline trailing comments and leading own-line comments attached to their corresponding keys. Non-task `vars:` mappings are left untouched, and `.ansible-lint` / `# noqa` supports `key-order`, `key-order[play]`, and `key-order[task]` scopes.

```yaml
# Bad
- hosts: all
  tasks:
    - when: ansible_facts['os_family'] == 'Debian'
      ansible.builtin.apt:
        name: nginx
        state: present
      name: Install nginx
    - always:
        - name: Always cleanup
          ansible.builtin.ping:
      block:
        - name: Run risky step
          ansible.builtin.ping:
      name: Resilient block
  name: Configure web servers

# Good
- name: Configure web servers
  hosts: all
  tasks:
    - name: Install nginx
      when: ansible_facts['os_family'] == 'Debian'
      ansible.builtin.apt:
        name: nginx
        state: present
    - name: Resilient block
      block:
        - name: Run risky step
          ansible.builtin.ping:
      always:
        - name: Always cleanup
          ansible.builtin.ping:
```

### `name-missing` (`warning` — 1-Click Quick-Fix)

Warns when a task omits a descriptive `name:` attribute (also matched by `# noqa: name[missing]`).

```yaml
# Bad
- ansible.builtin.ping:

# Good
- name: Verify host connectivity
  ansible.builtin.ping:
```

### `name[casing]` (`warning` — Safe Autofix)

Warns when a play, task, handler, or `block` `name:` begins with a lowercase ASCII letter (`a`–`z`). Its Safe Autofix capitalizes the initial letter while preserving outer YAML quotes and inline comments.

**Smart Exemptions:** Names starting with digits (`1. First step`), underscores (`_internal helper`), `[` (`[deploy] Start service`), Jinja delimiters (`{{ ... }}`, `{% ... %}`, `{# ... #}`), non-ASCII letters, empty strings, multiline block scalars, `!unsafe` values, and non-task `name:` fields inside `roles:` or module parameters.

```yaml
# Bad
- name: deploy web application
  hosts: all
  tasks:
    - name: install nginx package
      ansible.builtin.package:
        name: nginx
        state: present

# Good
- name: Deploy web application
  hosts: all
  tasks:
    - name: Install nginx package
      ansible.builtin.package:
        name: nginx
        state: present
```

### `no-jinja-when` (`warning` — Safe Autofix)

Flags unnecessary `{{ ... }}` or `{% ... %}` Jinja2 delimiters inside `when:` conditional expressions (in plays, tasks, handlers, blocks, and list items), since Ansible already evaluates `when:` as Jinja2. Its Safe Autofix cleanly unwraps `{{ ... }}` / `{{- ... -}}` while preserving nested dictionary braces and inner quotes.

**Smart Exemptions:** Intentionally leaves `changed_when:`, `failed_when:`, and `until:` untouched, as well as `{% raw %}...{% endraw %}`, multiline scalars, and `!unsafe` values.

```yaml
# Bad
- name: Restart nginx on Debian
  ansible.builtin.service:
    name: nginx
    state: restarted
  when: "{{ ansible_facts['os_family'] == 'Debian' }}"

# Good
- name: Restart nginx on Debian
  ansible.builtin.service:
    name: nginx
    state: restarted
  when: "ansible_facts['os_family'] == 'Debian'"
```

### `no-changed-when` (`warning` — 1-Click Quick-Fix)

Warns when `command`, `shell`, or `raw` tasks omit `changed_when:` (and do not set `creates:` or `removes:`).

```yaml
# Bad
- name: Check service status
  ansible.builtin.command:
    cmd: systemctl status nginx

# Good
- name: Check service status
  ansible.builtin.command:
    cmd: systemctl status nginx
  changed_when: false
```

### `command-instead-of-module` (`warning` — 1-Click Quick-Fix)

Flags `command`/`shell` tasks that invoke tools covered by dedicated idempotent modules (`git`, `curl`/`wget`, `apt`/`apt-get`, `yum`/`dnf`, `systemctl`/`service`, `mkdir`/`chmod`/`chown`, `tar`/`unzip`).

```yaml
# Bad
- name: Restart nginx via shell
  ansible.builtin.shell:
    cmd: systemctl restart nginx
  changed_when: true

# Good
- name: Restart nginx declaratively
  ansible.builtin.service:
    name: nginx
    state: restarted
```

### `package-latest` (`warning` — 1-Click Quick-Fix)

Warns when package managers (`apt`, `dnf`, `yum`, `package`, `pip`, `apk`) use `state: latest` instead of `state: present`.

```yaml
# Bad
- name: Install curl
  ansible.builtin.apt:
    name: curl
    state: latest

# Good
- name: Install curl
  ansible.builtin.apt:
    name: curl
    state: present
```

### `risky-file-permissions` (`warning` — 1-Click Quick-Fix)

Warns when `file`, `copy`, `template`, or `lineinfile` tasks omit `mode:` or grant world-writable `0777` / `777` / `a+rwx` permissions.

```yaml
# Bad
- name: Deploy config
  ansible.builtin.template:
    src: app.conf.j2
    dest: /etc/app.conf

# Good
- name: Deploy config
  ansible.builtin.template:
    src: app.conf.j2
    dest: /etc/app.conf
    mode: '0644'
```

### `hardcoded-secret` (`warning` — 1-Click Quick-Fix)

Detects plaintext credentials assigned to secret-like keys (`password`, `passwd`, `secret`, `token`, `api_key`, `private_key`, `passphrase`) without Jinja2 `{{ ... }}` or `!vault` encryption.

```yaml
# Bad
- name: Configure database user
  ansible.builtin.debug:
    msg: 'ok'
  vars:
    db_password: 'SuperSecretPlaintext123!'

# Good
- name: Configure database user
  ansible.builtin.debug:
    msg: 'ok'
  vars:
    db_password: '{{ vault_db_password }}'
```

---

## 4. Variable Intelligence Rules

### `undefined-variable` (`warning` — 1-Click Levenshtein Quick-Fix)

Flags Jinja2 variables in playbooks, tasks, and `.j2` templates that are not defined anywhere in the 22-level workspace variable graph (`defaults/`, `vars/`, `group_vars/`, `host_vars/`, `vars_files:`, `include_vars:`, inventory, play/block/task `vars:`, `set_fact:`, `register:`).

**Smart Noise Exclusions:**

- `item`, `ansible_loop`, and custom `loop_control.loop_var` identifiers
- Ansible magic variables (`hostvars`, `groups`, `group_names`, `inventory_hostname`, `playbook_dir`, `role_path`, `omit`, etc.) and `ansible_*` facts
- Jinja2 keywords (`raw`, `endraw`, `block`, `endblock`, `macro`, `endmacro`, `set`, `with`, `endwith`, `include`, `import`, `from`, `as`, `recursive`, `scoped`), `{% raw %}...{% endraw %}` blocks, builtins (`range`, `dict`, `lookup`, `query`, `now`), and template-local `{% for x in ... %}` / `{% set x = ... %}` bindings
- Variables guarded by `| default(...)` / `| d(...)` or `is defined` / `is not defined`
- User-configured `ansibleLens.lint.extraVars`

```yaml
# Bad (typo in variable name)
- name: Open firewall ports
  ansible.builtin.debug:
    msg: 'Allow {{ item }}'
  loop: '{{ securit_ufw_allowed_ports }}'

# Good
- name: Open firewall ports
  ansible.builtin.debug:
    msg: 'Allow {{ item }}'
  loop: '{{ security_ufw_allowed_ports }}'
```

### `var-naming[no-role-prefix]` (`warning` — 1-Click Quick-Fix)

Warns when variables declared in `roles/<role>/defaults/`, `roles/<role>/vars/`, or `register:` / `set_fact:` inside `roles/<role>/tasks/` lack the `<role>_` prefix (hyphenated role names normalize to underscores; leading `_` private variables are exempt).

```yaml
# Bad (in roles/webapp/defaults/main.yml)
---
http_port: 8080

# Good (in roles/webapp/defaults/main.yml)
---
webapp_http_port: 8080
```

---

## 5. Workspace Project Integrity Rules

### `missing-role` (`error`)

Flags role references in `roles:` or `include_role` / `import_role` that cannot be found in `ansible.cfg` `roles_path`, `<ansibleRoot>/roles/`, or `<workspaceRoot>/roles/`.

### `missing-role-tasks` (`error`)

Flags roles whose directory exists on disk but lacks `tasks/main.yml` (or `tasks/main.yaml`).

### `missing-handler` (`error`)

Flags `notify:` handler names that do not match any handler `name:` or `listen:` topic across the play, referenced roles, or workspace handler files.

### `missing-src-file` (`warning`)

Flags static `src:` file references in `copy` or `template` tasks (without `remote_src: true`) that do not exist in role `files/` / `templates/` or playbook directories.

### `missing-vars-file` (`warning`)

Flags static file paths listed in play `vars_files:` (e.g. `../../version.yml`) that do not exist on disk relative to the playbook, Ansible root, or workspace root. Unreferenced external `vars_files` are also evicted immediately from the workspace variable graph.

### `unknown-inventory-host` (`warning`)

Flags static play `hosts:` targets (other than `all` and `localhost`) that do not match any host or group in the workspace inventory when an inventory file is present.

---

## 6. `# noqa` Suppression Pragmas

You can suppress individual rules (or all rules) inline without editing project-wide config files:

- **End-of-line `# noqa: <rule>`:** Suppresses matching diagnostics on the current line. When placed on a task's leading line (`- name: ... # noqa: fqcn`), it also suppresses task-level diagnostics across that task.
- **Own-line `# noqa: <rule>` above a target:** Suppresses matching diagnostics on the next non-blank, non-comment line (or the entire task/play starting on that line), even when stacked with other comments such as `# prettier-ignore`.
- **Rule lists & bare `# noqa`:** Separate multiple rules by commas and/or spaces (`# noqa: yaml[truthy], name[casing] key-order`), omit the colon (`# noqa fqcn`), or use bare `# noqa` / `# noqa:` / `# noqa: *` to suppress all rules on that line/task.
- **Combined `#` pragmas:** Split `#` segments so formatting and lint directives compose cleanly on one line (for example, `# fmt: skip # noqa: fqcn`).
- **YAML literal safety:** `#` tokens inside quoted YAML strings (`"..."`, `'...'`) or multiline block scalars (`|` / `>`) are never misinterpreted as `# noqa` comments.
- **`# yamllint` inline directives:** `yaml[line-length]` also honors `# yamllint disable-line`, `# yamllint disable` / `# yamllint enable` (for `rule:line-length` or all rules), and `# yamllint disable-file` on line 1.

```yaml
---
# noqa: key-order[play]
- hosts: all
  name: legacy play layout # noqa: name[casing]
  tasks:
    # noqa: key-order[task] no-free-form[raw]
    - when: '{{ legacy_flag }}' # noqa: no-jinja-when
      copy: src=app.conf dest=/etc/app.conf
      name: Deploy config

    - name: Run custom script # noqa: fqcn[action-core]
      shell: /opt/scripts/bootstrap.sh
      changed_when: false

    - name: Keep compact Jinja expression
      ansible.builtin.debug:
        msg: '{{a+b}}' # noqa: jinja

    - name: Suppress all rules on this line
      ansible.builtin.service:
        name: nginx
        enabled: yes # noqa
```

### Parent Scopes & Legacy `ansible-lint` Aliases

`# noqa` (and `.ansible-lint` `skip_list` / `warn_list` / `write_list`) supports parent rule families and legacy `ansible-lint` rule IDs interchangeably:

| Scope / Alias                                 | Matched Rule ID(s)                                                                 |
| --------------------------------------------- | ---------------------------------------------------------------------------------- |
| `yaml` (parent scope)                         | `yaml[line-length]`, `yaml-truthy` / `yaml[truthy]`, `yaml[comments]`, `yaml[...]` |
| `name` (parent scope)                         | `name[casing]`, `name-missing` / `name[missing]`                                   |
| `fqcn` / `fqcn[action]` / `fqcn[action-core]` | `fqcn`                                                                             |
| `key-order` (parent scope)                    | `key-order` (both `key-order[play]` and `key-order[task]`)                         |
| `jinja` (parent scope)                        | `jinja[spacing]`                                                                   |
| `var-naming` (parent scope)                   | `var-naming[no-role-prefix]`                                                       |
| `yaml[truthy]` ↔ `yaml-truthy`                | `yaml-truthy`                                                                      |
| `name[missing]` ↔ `name-missing`              | `name-missing`                                                                     |
| `yaml[key-duplicates]` ↔ `duplicate-keys`     | `duplicate-keys`                                                                   |
| `no-free-form[raw]` ↔ `no-free-form`          | `no-free-form`                                                                     |

---

## 7. Safe vs. Unsafe Auto-Fixes (`source.fixAll.ansibleLens`)

Following the Ruff two-layer safety model, **Ansible Lens** separates **Safe Auto-Fixes** (strictly semantics-preserving) from **Unsafe / Opinionated Quick-Fixes** (which change runtime behavior, permissions, variable contracts, or require developer judgment):

### Safe Auto-Fixes (Run Automatically on `source.fixAll.ansibleLens`)

These 7 rules run deterministically (converging in up to 5 passes) via **`source.fixAll.ansibleLens`** (for example on Save), respect `.ansible-lint` `write_list` / `write_exclude_list` / `skip_list` / `exclude_paths` and `# noqa` / `# fmt` pragmas, and automatically roll back if syntax or comment counts would ever change:

| Rule ID                        | Safe Automated Transform                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `fqcn`                         | Expands short module names (`copy`, `ping`) to canonical FQCN (`ansible.builtin.*`).   |
| `no-free-form`                 | Converts inline `key=value` task args into structured YAML mappings + canonical FQCN.  |
| `jinja[spacing]`               | Normalizes single-line `{{ ... }}` / `{% ... %}` spacing while respecting exemptions.  |
| `yaml-truthy` (`yaml[truthy]`) | Normalizes unquoted YAML 1.1 `yes`/`no`/`on`/`off` scalars to `true`/`false`.          |
| `key-order`                    | Reorders play/task/handler/block keys (`name` first; `block`/`rescue`/`always` last).  |
| `name[casing]`                 | Capitalizes initial lowercase ASCII letters on play/task/handler/block `name:` values. |
| `no-jinja-when`                | Unwraps redundant `{{ ... }}` delimiters inside `when:` expressions.                   |

### Unsafe / Opinionated Fixes (Manual `Ctrl+.` / `Cmd+.` Quick-Fix Only)

These 13 rules are **never** modified automatically on `source.fixAll.ansibleLens` and require explicit manual confirmation via VS Code Quick-Fix (**`Ctrl+.`** on Windows/Linux, **`Cmd+.`** on macOS):

| Rule ID                      | Manual Quick-Fix Action                                      | Why Manual Confirmation Is Required                                      |
| ---------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `var-naming[no-role-prefix]` | Rename variable with `<role>_` prefix                        | Renaming a public role variable can break external callers/playbooks.    |
| `hardcoded-secret`           | Replace literal with `'{{ vault_* }}'` or add `no_log: true` | Requires choosing between Ansible Vault variable extraction or `no_log`. |
| `no-changed-when`            | Insert `changed_when: false`                                 | Only the author knows whether a command reports changes or is read-only. |
| `package-latest`             | Replace `state: latest` with `state: present`                | Changes package upgrade policy at runtime.                               |
| `risky-file-permissions`     | Insert `mode: '0644'` or restrict `0777` to `'0755'`         | File permissions depend on target binary/config security requirements.   |
| `name-missing`               | Insert placeholder `name: Run <module>`                      | Placeholder task description should be reviewed and customized.          |
| `unknown-module`             | Replace typo with closest Levenshtein module FQCN            | Typo suggestion must be verified against intended module.                |
| `unknown-param`              | Replace typo with closest parameter or alias                 | Parameter guess must be verified against intended option.                |
| `invalid-choice`             | Replace invalid scalar with closest allowed choice           | Behavioral option change requires author confirmation.                   |
| `deprecated-module`          | Replace deprecated module with documented alternative        | Alternative module may have different option or return semantics.        |
| `command-instead-of-module`  | Replace `command`/`shell` with suggested module              | Arguments must be restructured for the target declarative module.        |
| `undefined-variable`         | Replace typo with closest workspace variable                 | Variable name correction requires confirming intended scope/precedence.  |
| `missing-handler`            | Replace `notify:` target with closest workspace handler      | Handler selection must match the intended service reload/restart target. |

> **Note:** The remaining 10 rules (`yaml-syntax`, `duplicate-keys`, `yaml[line-length]`, `missing-required-param`, `param-type-mismatch`, `missing-role`, `missing-role-tasks`, `missing-src-file`, `missing-vars-file`, and `unknown-inventory-host`) report diagnostics only without automated edits.
