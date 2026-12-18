# Notes for agents

OpenPS is a VS Code extension for PowerShell 5.1 through 7.5 as a general
scripting and module language, MIT licensed, with zero third-party runtime
dependencies.

## Rules that do not bend

- **Never name another PowerShell extension**, in code, comments, commits, docs
  or the marketplace listing. Their features are fair to study; their names,
  source and documentation text do not appear here.
- **No third-party code at run time.** The lexer, parser, type analyzer,
  formatter, debugger adapter and built-in PowerShell/Pester/.NET stubs are
  built for this project. Build and test tooling is exempt.
- **Never execute external PowerShell scripts.** Analysis, indexing, manifest
  parsing, corpus runs and unit tests operate purely in TypeScript without
  running untrusted scripts. Runtime execution is strictly user-triggered and
  gated on VS Code Workspace Trust.
- **More code is a liability.** Add a mechanism once and drive it from data:
  the AST walker is generic (`eachChild`, `children`, `walk`, `pathAt`), every
  name lookup goes through `Service.resolve`, and tools/launchpad/settings are
  table-driven.
- **Say nothing rather than guess.** An unresolved name gets no hover, no
  definition and no diagnostic. A false warning is worse than a missing one.
- **Speed has budgets.** Interactive operations: <16 ms p99 (<100 ms max).
  File-wide operations: <50 ms p99 (<1 s max). Cold indexing: >20 MB/s.
  1 to 2 MB generated file end-to-end: <1 s. No walk may be quadratic in file length.
- **Confirm a package exists before adding it**, and pin it exactly.

## Commands

    npm run check             type check, build, l10n check, unit tests (the gate)
    npm test                  unit tests only (vitest, src/core/*.test.ts)
    npm run test:integration  builds, then drives a real VS Code
    npm run l10n              rewrites l10n/bundle.l10n.json from src/

## Releasing

1. `npm run check` and `npm run test:integration`, both green.
2. Bump the version in package.json and turn the CHANGELOG's Unreleased
   section into a `## X.Y.Z` section: Publish takes the release notes from it
   and fails without one. Merge that to `main`.
3. Tag the merged commit `vX.Y.Z` and push the tag. Publish builds the VSIX in
   CI, scans it, signs its provenance, creates the GitHub release, and
   publishes that exact VSIX to the VS Code Marketplace via OIDC Trusted
   Publishing (`environment: marketplace`) and to Open VSX via OIDC Trusted
   Publishing (`environment: open-vsx`, while the `OPEN_VSX_PUBLISH`
   repository variable is `true`).
4. Never publish a local build. If a manual fallback upload is ever needed,
   download the VSIX from the GitHub release and publish it with
   `--packagePath`.

### Open VSX

VSCodium, Gitpod, Theia and other VS Code builds install from
[Open VSX](https://open-vsx.org). The `open-vsx` job in Publish uploads the
release's VSIX there with `ovsx`, installed from `package-lock.json`. It stores
no token: Open VSX exchanges the run's OIDC token for a short-lived publishing
token (trusted publishing). The job uploads only on a `v*` tag while the
`OPEN_VSX_PUBLISH` repository variable is `true`; otherwise, and on every dry
run, it installs `ovsx`, locates the VSIX, and stops cleanly.

- The `open-vsx` environment admits only `main` (for dry runs) and `v*` tags,
  so a copy of the workflow on any other branch cannot publish.
- Never add an `OVSX_PAT` secret: `ovsx` would use it in place of trusted
  publishing.
- To pause Open VSX uploads, set `OPEN_VSX_PUBLISH` to anything other than
  `true`. A missed release can be uploaded by hand from the GitHub release:

      gh release download vX.Y.Z --pattern '*.vsix'
      npx ovsx publish --packagePath openps-X.Y.Z.vsix -p <token>

<!-- repo-standards:begin. Copied from WilliamSmithEdward/repo-standards, templates/agents/AGENTS-block.md. Change it there; the weekly rescan fails a copy that differs. -->
## Releases, CI and security

These rules are the same in every WilliamSmithEdward repository.

- **How a release happens here:** pushing a `vX.Y.Z` tag runs Publish, which builds the release files in CI and creates the GitHub release with them, their signed provenance and the security reports. Any other step, such as a marketplace upload, is described elsewhere in this file.
- **Starting a workflow by hand never releases anything.** Publish and every
  release report are dry runs when started with `gh workflow run` or the Run
  workflow button. They build, scan and assemble the release files exactly
  as a release would, and upload them as the `release-preview` artifact
  instead. Run one after changing anything on the release path:
  `gh workflow run <file> --ref main`, then
  `gh run download <run-id> -n release-preview`.
- **Do not create, publish, edit or delete a release or a `v*` tag** unless
  the owner asks for it. A `v*` tag cannot be moved or deleted once pushed.
- **Every change to `main` goes through a pull request** that passes CI
  passed, Security passed and Malware scan passed. No one can push to `main`
  directly or skip the checks, admins included. Push a branch, open a pull
  request, and let it merge itself: `gh pr merge --auto --squash <number>`.
- **Pins.** Actions by full commit SHA with the version as a comment. Images
  by digest, in `.github/security/<tool>/Dockerfile`. Python tools from the
  hash-locked `.github/requirements/<purpose>.txt`, compiled from the `.in`
  beside it with
  `uv pip compile <purpose>.in --universal --generate-hashes --python-version 3.12 -o <purpose>.txt`.
  Runners are named releases, never `-latest`.
- **Updates merge themselves.** Dependabot and the Update YARA rules workflow
  open pull requests that merge once the three checks pass, except a
  third-party major version, which waits for the owner. Leave them alone
  unless asked.
- **A scanner finding is fixed or accepted with a written reason** in the
  repository's accepted list. Never silence a scanner without one.
<!-- repo-standards:end -->
