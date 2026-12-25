# ReelVault Plugins (catalog repo)

Official plugins live in `plugins/<id>/` (each: own `plugin.json`, `package.json`,
`index.ts`, optional `ui/` + `ui.json`). This repo also holds the catalog builder
and the author-facing plugin checker in `scripts/`. Load the
`karpathy-guidelines` skill before starting; if unavailable, ask.

## Commands (run from this repo root)

```sh
bun install
bun run check-plugin [--dir plugins/<id>] [--strict-tests]   # one plugin; with no --dir inside a plugin dir it checks that plugin, at the repo root it scans plugins/ + test-plugins/, elsewhere it reports the missing plugin.json and stops
bun run bump-plugin <dir> <version> [--write]   # one plugin's version in every mirror + changelog heading (dry-run by default)
bun run bump-sdk <version> [--write]            # the SDK pin in every official plugin (then bun install per dir)
bun run check-catalog-freshness   # warns when a plugin version is not the committed dist catalog version
bun run build-catalog   # zip every plugin + write dist/reelvault-catalog.json (WRITE-heavy; Tier 3 only)
bun run test            # bun test --isolate scripts/ plugins/ test-plugins/  (catalog/checker, official-plugin and test-plugin suites; accepts a file: bun test scripts/<file>.test.ts)
bun run lint            # bun lint: .oxlintrc.json + bunfig [lint] (read-only)
bun run lint:fix        # bun lint --fix + bun fmt (scope it: bun fmt <files>)
bun run check-types     # tsc for this repo AND every plugins/*/tsconfig.json (+ ui) — whole-repo by design
bun run deadcode        # knip
bun lint --no-script <files>       # scoped lint
```

## Verification — proportional to the diff

Classify **your** changes (`git status --porcelain`); unrelated WIP is not yours.

| Tier             | Diff                                                                                                   | Run                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 Docs only      | a plugin `README.md`/`changelog.md`, this guide, comments                                              | Nothing. No check-plugin/test/types/build-catalog. Verify any link/path/command name you touched exists.                                                                                                                                                                      |
| 1 Isolated       | one plugin's source + its test, or one `scripts/*.test.ts` subject                                     | that plugin's tests (`bun test <file>` — co-located `*.test.ts` under `plugins/<id>/src/`, or the owning `scripts/<subject>.test.ts`; find with `rg -l <subject> scripts plugins`) + `bun run check-plugin --dir plugins/<id>` + scoped `bun fmt`/`bun lint` on changed files |
| 2 Behavior       | a plugin operation (route/event/job/UI) or a shared checker/catalog script                             | Tier 1 + `bun run check-types` if types or shared scripts changed + full `bun run test` if `scripts/` (non-e2e), `plugins/` or `test-plugins/` changed                                                                                                                        |
| 3 Release/shared | version bump, `plugin.json`/`ui.json` surface, deps/lockfile, `build-catalog`, checker rules, SDK bump | Tier 2 + `bun run build-catalog` + full `bun run test` + `bun run lint` + `bun run deadcode`. e2e (`scripts/e2e/`) only when the task names it — it needs a running stack.                                                                                                    |

Rules:

- During development run the narrowest check that can fail; widen once at the
  end. An edit invalidates earlier results for its scope only.
- Format/fix scoped to changed files; never whole-repo `--write` on a dirty tree.
- **`build-catalog` never rebuilds an already-packaged version** — servers verify
  the zip checksum. A source change without a version bump in that plugin's
  `plugin.json` (and `package.json` where it mirrors it) will not ship. Bump +
  rebuild is Tier 3, and is a release action: do it only when the task is the
  release, otherwise report the bump as due.
- Never hand-edit `dist/`, any plugin's `dist/`, or generated catalog JSON.
- Pre-existing failure: prove it (failing files outside your diff; scoped checks
  green), report, don't fix drive-by, don't silence.
- Report tier + commands actually run + outcome. "Tier 0 — nothing run, by
  design" is complete.

## Plugin rules (each `plugins/<id>/`)

Same contract as `plugin-template/AGENTS.md` (manifest ↔ `contributes` sync,
narrowest capability + permission reason, host-only APIs):

- Outbound HTTP via `host.http.fetch` (never global `fetch`); config via
  `defineConfig`/`field` + `host.config` (never `process.env`); plugin data via
  `host.storage` (never `node:fs`).
- Every changed operation gets/updates the test that observes its behavior.
  "Docs only" never needs a new test.
- Plugins are trusted in-process code, not a sandbox. Preflight/checker scans are
  narrow lexical safety nets, not a security boundary; the server enforces
  capabilities, permissions, hosts and quotas (HTTP defaults to 60 requests per
  minute when `quotas.httpRequestsPerMinute` is omitted).
- No `any`, no suppression comments, no skipped tests, no config weakening. A
  rule that seems wrong → stop and ask.
- `catalog.json` `sidecar` metadata (category, homepage, changelog, iconUrl) is
  hand-maintained per plugin; `dist/reelvault-catalog.json` is generated from it
  by `build-catalog` — edit the sidecar, regenerate the catalog. The changelog
  text carries no leading `X.Y.Z:` prefix: the catalog entry already has
  `version` and the admin UI renders it beside the text.

## Scripts (`scripts/`)

- `check-plugin.ts` — author-facing checker (manifest, sources, UI); `--strict-tests`
  promotes test-presence warnings. Its library is `scripts/lib/check-plugin/`.
- `bump-plugin.ts` — rewrites one plugin's `plugin.json`/`package.json`/`ui.json`/
  `ui/package.json` versions together and promotes `# Unreleased` (or keeps an
  existing `# v<version>`); never writes changelog prose. Dry-run by default.
- `bump-sdk.ts` — rewrites the `@reelvault/sdk` pin in `plugins/*/package.json`
  (and `ui/package.json` when mirrored); `--write` runs `bun install` per
  directory so `bun.lock` is only ever written by bun.
- `check-catalog-freshness.ts` — comparison of each `plugin.json` version with
  the committed `dist/reelvault-catalog.json` entry; warning-only by default,
  `--strict` exits 1 on stale entries and backs the `v*` tag gate workflow.
  Publishing/rebuilding the catalog stays manual.
- `build-catalog.ts` — bundles each plugin (`@reelvault/sdk/*` stays external),
  builds `ui/`, compiles `ui/schema*.ts`, patches `plugin.json` in the zip, hashes.
- `check-compat.1.7.0.ts` — compatibility audit for a target server version.
- Tests: one `scripts/<subject>.test.ts` per subject (catalog history, checker,
  managers, storage). e2e scripts are numbered scenarios against a live stack.
- Plugin tests are co-located with the module they cover (`<subject>.test.ts`
  beside `<subject>.ts`, e.g. under `plugins/<id>/src/`); plugin-entry or data
  integration tests sit at the plugin root (`index.test.ts`, `events.test.ts`).
  `test-plugins/` follows the same convention. `bun run test` runs the script,
  official-plugin and test-plugin suites; knip treats every plugin `*.test.ts`
  as an entry.

## Cross-repo

Consumes `@reelvault/sdk` as a devDependency per plugin. An SDK contract change
lands in `../sdk/` first, is published by a human, then bumped here per plugin.
Never copy a sibling repo's `dist/` in by hand.

## Changelog

- **Never log a fix or optimization for functionality added in the same
  unreleased version.** A `### Fixes`/`### Performance` entry describes only
  behavior that shipped in the last release tag; if the code it fixes first
  appeared in the current unreleased version, fold the change into that feature's
  entry (or drop it). Check against git before writing an entry:
  `git tag --list 'v*' --sort=-v:refname | head -1`, then
  `git grep -l '<identifier>' <last-tag>`.
- Write for a reader who does not know the codebase: one outcome per entry, 1-2
  short sentences, result first. No implementation history, root causes,
  benchmark-harness details or intermediate measurements; a performance entry
  keeps only its headline Before → After numbers.
