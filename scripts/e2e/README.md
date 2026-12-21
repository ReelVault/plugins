# ReelVault plugins — E2E test harness

End-to-end test suite for 8 of the 9 official plugins (all but Notify Webhook), run against an isolated
ReelVault instance (port **4660**, data under `$E2E_ROOT/data`, web dist built fresh from `../website`).

## Requirements

- Linux (the harness is Linux-only) with `bash` and the shell tools on PATH:
  `curl`, `mktemp`, `seq`, `timeout` (coreutils) and `ss` (iproute2, used by
  the supervisor to stop a stray server on :4660), plus Bun 1.5+, ffmpeg on
  PATH, Playwright's Chromium (`bunx playwright-core install chromium`) or
  `CHROME_PATH` pointing at a Chrome executable for the UI suite, and network
  access (TMDB/OMDb/postman-echo/official plugin catalog).
- The harness expects the standard workspace layout — sibling `reelvault/` and
  `website/` checkouts next to `plugins/`. When they live elsewhere, point
  `E2E_SERVER_DIR` and `E2E_WEB_DIST` at them.
- API keys: `E2E_TMDB_KEY` is **required** for a green run — the bootstrap
  TMDB config and metadata scans, and the `10-tmdb` suite, fail without it
  because later suites depend on TMDB-matched library metadata. `E2E_OMDB_KEY`
  is optional: the OMDb real-API cases SKIP (as does OMDb configuration) when
  it is missing. Provide keys as env vars or in `keys.json` in the run root
  (`{"tmdbApiKey": "...", "omdbApiKey": "..."}`; a fresh run carries over
  `/tmp/rv-plugins-e2e/keys.json` when it exists).

## Run

```bash
cd plugins
bash scripts/e2e/run-all.sh                  # full A-Z: fresh temp root, builds + server + all suites
bash scripts/e2e/run-all.sh --skip-build     # reuse existing website/dist
bash scripts/e2e/run-all.sh --keep           # reuse /tmp/rv-plugins-e2e and keep its data
```

### Isolation and modes

- `--fresh` (default): every run gets a new `mktemp -d` root (`rv-plugins-e2e.XXXXXX`),
  so no data, database, media, cookies or reports survive from an earlier run;
  the root is deleted at exit. Nothing depends on suite leftovers from a previous run.
  Plugins are packaged from the current sources into this run's own temp catalog
  (`$E2E_ROOT/dist`), so the harness never installs a stale committed zip; set
  `E2E_ARTIFACTS_DIR` to copy reports + `server.log` there before cleanup.
- `--keep`: reuse `/tmp/rv-plugins-e2e` (or `$E2E_ROOT` when set), no reset and no
  cleanup. It is for debugging/inspection only — the suites assume `00-bootstrap`
  ran in the same root, and an old server on :4660 is reused when healthy.
- `--skip-build`: reuse the existing `../website/dist` instead of rebuilding it.
- A fresh run refuses to start while another server is already healthy on :4660;
  stop it first or use `--keep` to reuse it.

`run-all.sh` starts a supervisor (`supervisor.ts`, long-lived process owning the
server) and tears it down at the end. Suites can also be run individually against
a kept root — start the supervisor first and run `00-bootstrap.ts` once:

```bash
bun run scripts/e2e/supervisor.ts &        # stays running, owns the server
bun run scripts/e2e/00-bootstrap.ts        # idempotent setup
bun run scripts/e2e/12-media-requests.ts   # any single suite
```

## Suite order and dependencies

`run-all.sh` runs the suites in a fixed order; they share one server and one root,
so they are not independent:

- `00-bootstrap` must run first: first-run setup, accounts, plugin install/config,
  test media, libraries, TMDB-matched scans, and `state.json` (cookies, ids) that
  every later suite reads.
- The provider/feature suites (`10-tmdb` … `23-upgrade-catalog`) build on the
  plugins, config and media created there.
- `40-restart-persistence` restarts the shared server through the supervisor;
  `41-reload-under-load` reloads the plugins under traffic. Anything after them
  sees the restarted/reloaded server, not the bootstrap one.
- `50-ui` needs the plugins and data from all of the above and a working Chrome.

## Suites

| Suite                    | Covers                                                                                                                                                                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `00-bootstrap`           | server start, first-run setup, accounts, install of all 8 plugin zips, config (TMDB/OMDb/trailers/cinemamode), test media (ffmpeg), libraries, TMDB-matched scan                                                                                                                                  |
| `10-tmdb` / `11-omdb`    | provider registration, real search/identify by external id, contract errors, broken-key graceful degradation                                                                                                                                                                                      |
| `12-media-requests`      | discover/search/genres/details/seasons, request CRUD + per-user limits, admin approval flow, coming-soon, **auto-fulfilment via `media.file.ready`**, notifications, ownership rules                                                                                                              |
| `13-cinemamode`          | pre-roll endpoint (real TMDB recommendations ∩ library), 400s, admin preview, enable toggle with secret preservation                                                                                                                                                                              |
| `14-community-markers`   | segment CRUD + validation, race-lock, vote approve/reject thresholds, native `media_markers` sync, voter-privacy projection, admin routes                                                                                                                                                         |
| `15-trailers`            | trailer lookup by metadataId/tmdbId/title, stats, role checks                                                                                                                                                                                                                                     |
| `16-webhooks`            | real delivery to a public echo endpoint, SSRF-blocked deliveries recorded as failures, broken Discord creds degrade cleanly, history                                                                                                                                                              |
| `17-bug-reports`         | report CRUD, per-user visibility, filters, admin status workflow, per-user limits, notifications, delete permissions                                                                                                                                                                              |
| `19-auth-abuse`          | isolated fresh server on :4661 with `SETUP_TOKEN_ENABLED=true`: setup status, missing/wrong token rejected, valid token creates the admin, login returns 429 after 5 failed attempts                                                                                                              |
| `20-install-abuse`       | hostile uploads: garbage, empty, RAR-magic, traversal, zip bomb, truncated, manifest-less, bad id, duplicate upgrade, uninstall/reinstall                                                                                                                                                         |
| `21-config-abuse`        | range/pattern validation, unknown-field stripping, secret redaction, roundtrip, role checks                                                                                                                                                                                                       |
| `22-routes-abuse`        | auth on plugin routes, 404s, wrong methods, encoded traversal scoping, oversized bodies, injection probes, 300/min rate limit                                                                                                                                                                     |
| `23-upgrade-catalog`     | catalog listing + install status, config preservation across upgrade, catalog install after uninstall, unknown id rejection                                                                                                                                                                       |
| `30-roles-realtime`      | adminOnly surfaces filtered from user UI manifest, realtime `requests.changed` over WS, fan-out payload leak check                                                                                                                                                                                |
| `40-restart-persistence` | server restart → all plugins/config/storage/routes restored                                                                                                                                                                                                                                       |
| `41-reload-under-load`   | reload-all under traffic (no 5xx), disable/enable cycle, UI manifest updates                                                                                                                                                                                                                      |
| `50-ui`                  | Playwright (Chrome headless): admin plugins/installed/catalog/config pages, revision-history dialog, dashboard coming-soon widget, discover page, filtered-empty clear search (discover + admin), bug-report overlay, details trailer action, realtime propagation into Shadow DOM without reload |

Results land in `$E2E_ROOT/reports/` (`summary.jsonl`, per-suite JSON,
UI screenshots, videos and traces in `reports/ui/`, plus `page-errors.log`);
a fresh run deletes them at exit, so use `--keep` or `E2E_ARTIFACTS_DIR` when
you want to inspect them. Every suite prints PASS/FAIL per case and exits
non-zero on failure; `run-all.sh` fails if any suite crashes or any case fails.
The UI suite fails the run on uncaught page errors or `console.error` output.

## CI

`.github/workflows/e2e-nightly.yml` runs this harness nightly (schedule and
manual dispatch only, never on PRs). It checks out `plugins`, `reelvault` and
`website` side by side, installs ffmpeg and Playwright Chromium when needed,
passes `E2E_TMDB_KEY`/`E2E_OMDB_KEY` from repository secrets, and uploads the
reports directory (screenshots, videos, traces) as an artifact even on failure.

## Notes

- Test accounts: `admin-e2e@`, `user-a-e2e@`, `user-b-e2e@reelvault.local`
  (passwords in `lib/state.ts`). Bootstrap enables `auth.allowRegistration`.
- The harness caches session cookies in `$E2E_ROOT/state.json`;
  re-login happens automatically on 401.
- Server rate limits stay enabled at their defaults on the shared server (for
  example install 5/min, upload 10/min, catalog 5/min, login 5/min, plugin
  routes 300/min) — the suites retry on 429 where a wait is expected. Only
  `SETUP_TOKEN_ENABLED=false` is set on the shared server so `00-bootstrap` can
  finish first-run setup from loopback; `19-auth-abuse` starts its own fresh
  server with the token enabled and verifies token rejection and login 429s.
- Scope: this harness covers the official plugins workspace. The plugin
  template, docs sites and SDK client docs intentionally rely on unit and type
  checks instead of a live-stack E2E suite (accepted gap for 1.7).
