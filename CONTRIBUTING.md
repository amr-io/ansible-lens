# Contributing to Ansible Lens

Thank you for contributing to **Ansible Lens**! Please review these engineering, testing, and licensing guidelines before opening a pull request.

> _Ansible Lens is an independent, community-built extension and is not affiliated with or endorsed by Red Hat, Inc. Ansible® is a registered trademark of Red Hat, Inc._

---

## 1. Monorepo Setup

Ansible Lens uses npm workspaces with unidirectional dependency boundaries:

```text
packages/client  ->  packages/server  ->  packages/core
scripts/metadata-builder  ->  packages/core
```

- `packages/core`: Pure TypeScript domain engine (**NO `vscode` or `vscode-languageserver*` imports**). All filesystem, network, clock, and cache I/O must be injected via interfaces so core logic remains 100% deterministic offline.
- `packages/server`: LSP server (`vscode-languageserver`) wrapping `@ansible-lens/core`.
- `packages/client`: Thin VS Code extension client (`Smart Hybrid Activation`, `ansible-lens-docs:` provider, Jinja2 auto-spacing, and TextMate injection grammar).
- `scripts/metadata-builder`: Build-time metadata pack generator (`ansible-doc --metadata-dump`).

### Local Development Commands

```bash
npm ci                               # Install all workspace dependencies
npm run build                        # Build core, server, client, and metadata-builder
npm run typecheck                    # Run strict tsc --noEmit
npm run lint                         # Run flat ESLint with --max-warnings=0
npm test                             # Run test:coverage + test:perf
npm run test:coverage                # Run Vitest unit, fuzz, corpus, and LSP integration tests with coverage
npm run test:perf                    # Run Vitest <20ms performance tests
npm run test:e2e                     # Run headless VS Code E2E tests (on Linux: xvfb-run -a npm run test:e2e)
node scripts/benchmark-playbook.mjs  # Run 300-line parse+lint+format benchmark (<20ms; requires build)
node scripts/oracle-parity.mjs       # Check formatter/Fix-All corpus parity vs. ansible-lint & yamllint (requires build)
node scripts/coverage-summary.mjs    # Print core/server coverage table from coverage/coverage-summary.json
npm run package:vsix                 # Build ansible-lens-<version>.vsix in packages/client/
```

For formatting, run `npx prettier --check` (or `npx prettier --write`) on the files you changed rather than reformatting unrelated files across the repository.

---

## 2. Branch Naming & Conventional Commits 1.0.0

### Branch Naming

- Features: `feat/<issue-id>-<slug>`
- Bug fixes: `fix/<issue-id>-<slug>`
- CI / DevOps: `ci/<slug>`
- Documentation: `docs/<slug>`

### Commit Message Format (Enforced by `commitlint` + `husky`)

Every commit message and PR title **must** strictly follow **Conventional Commits 1.0.0** with a required non-empty scope:

```text
<type>(<scope>): <subject>
```

- **Allowed types:** `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `ci`, `build`, `chore`
- **Examples:**
  - `feat(core): add register return-value inference for loop tasks`
  - `fix(parser): handle unclosed jinja expressions in mapping values`
  - `test(formatter): add corpus fixture for inline # noqa pragmas`
  - `ci(workflows): pin github actions to immutable 40-char commit SHAs`
  - `docs(rules): document key-order comment attachment`

Keep commits **atomic**: each commit should be focused, buildable, and pass `npm run typecheck`, `npm run lint`, and `npm test`.

---

## 3. Code Quality, Coverage & Performance Budgets

- **Strict TypeScript (`tsconfig.base.json`):** `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `noImplicitOverride: true`, `noFallthroughCasesInSwitch: true`, `noUnusedLocals: true`, `noUnusedParameters: true`.
- **No `any` & No Silent Catches:** ESLint enforces `@typescript-eslint/no-explicit-any: error`, `no-empty: error` (no empty `catch {}`), and `--max-warnings=0`. Do not use `@ts-ignore` or `@ts-expect-error` without an explicit inline justification.
- **Line Endings:** LF (`\n`) is enforced via `.editorconfig` and `.gitattributes` (`* text=auto eol=lf`).
- **Test Coverage (`>= 80%`):** `packages/core` must maintain **at least 80% line, branch, function, and statement coverage** under `npm run test:coverage` (checked in CI by `scripts/coverage-summary.mjs`). Include positive, negative, Windows CRLF path, Unicode, fuzz/resilience, and LSP integration tests where applicable.
- **Performance Budget (`< 20ms`):** No Python, WSL, Docker, or external subprocesses during editing. Parsing, linting, and CST-formatting a 300-line playbook must complete in **< 20ms** in `npm run test:perf` and `node scripts/benchmark-playbook.mjs`.

---

## 4. Clean-Room MIT License Purity & Oracle Parity

Ansible Lens is licensed under the **MIT License**.

- **NEVER** copy, translate, or derive code from GPL-licensed repositories (such as `ansible/ansible`, `ansible/ansible-lint`, or `adrienverge/yamllint`).
- Implement all lint rules, CST formatters, and Quick-Fixes **clean-room** from publicly documented Ansible module specifications, YAML 1.2 standards, and black-box CLI output observation.
- **Torture Corpus & `oracle-parity` CI Job:** Formatter and safe Fix-All fixtures live under [`test/fixtures/formatter-corpus/`](./test/fixtures/formatter-corpus/) (`format-only/`, `fix-all/`, `no-touch/`). The `oracle-parity` job in [`.github/workflows/ci.yml`](./.github/workflows/ci.yml) runs `node scripts/oracle-parity.mjs` against pinned `ansible-lint` and `yamllint` CLIs in CI to verify black-box parity without embedding GPL code, and [`.github/workflows/watch-upstream.yml`](./.github/workflows/watch-upstream.yml) checks weekly for upstream oracle releases.
- Document any permissively licensed (MIT) resource or architectural attribution in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
- Never use Red Hat's Ansible logo; use only original Ansible Lens branding.

---

## 5. Automated Releases (`release-please`)

Releases are fully automated via [`.github/workflows/release.yml`](./.github/workflows/release.yml) and [`release-please-config.json`](./release-please-config.json):

- Merging Conventional Commits to `main` opens or updates a `release-please` Release PR that synchronizes version numbers across `package.json`, `packages/*/package.json`, `scripts/metadata-builder/package.json`, and `package-lock.json`, and updates [`CHANGELOG.md`](./CHANGELOG.md).
- Merging that Release PR creates the `vX.Y.Z` tag, verifies workspace version alignment, runs `npm audit --audit-level=high`, builds, lints, runs `npm test`, packages the `.vsix`, generates `sbom.cdx.json` + `SHA256SUMS.txt` + GitHub SLSA Build Provenance attestation, uploads release assets, and publishes to VS Code Marketplace and Open VSX via OIDC trusted publishing.
- Do not manually edit version fields or `CHANGELOG.md` in feature/fix PRs.

---

## 6. Pull Request Checklist

Every PR must use [`.github/PULL_REQUEST_TEMPLATE.md`](./.github/PULL_REQUEST_TEMPLATE.md), link a GitHub Issue (`Closes #N`), include local verification output, and pass all CI checks:

- [ ] Conventional Commits (`<type>(<scope>): <subject>`) verified by `commitlint`
- [ ] Unidirectional architecture respected (`client -> server -> core`, no `vscode` imports in `packages/core`)
- [ ] `npm run build && npm run typecheck && npm run lint` pass with zero errors or warnings
- [ ] `npx prettier --check <changed-files>` passes on all modified files
- [ ] `npm test` (`test:coverage` + `test:perf`) passes with `>= 80%` coverage on `packages/core` and `< 20ms` playbook benchmark
- [ ] `npm run test:e2e` (and `node scripts/oracle-parity.mjs` when modifying formatter/corpus rules) passes
- [ ] 100% MIT clean-room compliance verified
