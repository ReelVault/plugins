# Kitchen Sink (`org.reelvault.test.kitchen-sink`)

> **Development only. Do not install on a production server.** This is a fixture
> for exercising every stable ReelVault plugin extension point end to end. It
> makes no network calls, never touches `node:fs`, and performs no destructive
> library writes.

Unlike [Plugin Probe](../plugin-probe/README.md), which is a v1 observer, this is
a **manifest v2** plugin: every capability is paired with an explicit reason in
`permissions`, and an administrator must approve the declared consent before the
host enables it. Its routes return small, deterministic payloads so the same
calls can be made against the in-memory test host and a dev server.

## Install and approve in a dev server

1. Copy or symlink this directory into the server's plugins directory:

   ```bash
   ln -s /path/to/ReelVault/plugins/test-plugins/kitchen-sink \
     /path/to/ReelVault/reelvault/plugins/org.reelvault.test.kitchen-sink
   ```

   There is no build step: `index.ts` is the backend entry and `ui.json` is
   schema-only (no custom-element bundle).

2. Reload plugins: `POST /v1/admin/plugins/bulk-reload`, or restart the dev server.
3. Read `GET /v1/admin/plugins/org.reelvault.test.kitchen-sink/grant`, then
   approve it with
   `POST /v1/admin/plugins/org.reelvault.test.kitchen-sink/grant/approve`.
   A v2 plugin stays unloaded until consent is granted; revoking consent unloads
   it again. Changing the permission declarations changes the consent hash and
   requires a fresh approval.
4. Enable the plugin under **Admin → Plugins**. The schema-only page is at
   `/plugins/org.reelvault.test.kitchen-sink/page/panel`.

### Configuration

All fields have safe defaults:

| Field            | Default        | Purpose                                                             |
| ---------------- | -------------- | ------------------------------------------------------------------- |
| `verbose`        | `true`         | Log full event payloads and route inputs instead of just ids.       |
| `label`          | `kitchen-sink` | Reported by `/status` and in lifecycle logs.                        |
| `webhookSecret`  | empty          | When set, `/raw` requires a valid HMAC signature over the raw body. |
| `enqueueOnReady` | `false`        | Enqueue the harmless probe job when `media.file.ready` fires.       |

## Route table

Authenticated routes are mounted under
`/v1/ext/org.reelvault.test.kitchen-sink/`. Every route declares its
`access` explicitly (`"user"`, `"admin"` or `"public"`) — the host refuses
to load a route without a declared level.

| Method | Path         | Access | What it proves                                                                                                                                                 |
| ------ | ------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/status`    | user   | Registration summary: events, routes, providers, jobs, task, operations, playback and webhook mode, plus the resolved `probeService` (`ping` and `startedAt`). |
| `GET`  | `/admin`     | admin  | Admin-only route authorization; rejects a non-admin caller.                                                                                                    |
| `POST` | `/echo`      | user   | TypeBox JSON body parsing and returning the parsed body unchanged.                                                                                             |
| `POST` | `/raw`       | public | Exact `rawBody` echo + SHA-256 hash, and optional HMAC webhook verification via `createWebhookVerifier`.                                                       |
| `GET`  | `/sse`       | user   | `sse()` streaming: three JSON data frames, then the stream closes.                                                                                             |
| `GET`  | `/storage`   | user   | Validated read (`readStored`) of one plugin-owned KV key.                                                                                                      |
| `POST` | `/storage`   | user   | Atomic increment (`updateStored`) with optional `label`/`updatedAt`.                                                                                           |
| `POST` | `/blob`      | user   | Small blob write to plugin-owned storage.                                                                                                                      |
| `GET`  | `/blob`      | user   | Blob read-back and UTF-8 decode.                                                                                                                               |
| `POST` | `/markers`   | user   | One safe `chapter` marker for an explicit `mediaFileId`; rejects an inverted range.                                                                            |
| `POST` | `/notify`    | user   | Notification attribution to the calling user/profile.                                                                                                          |
| `GET`  | `/artifacts` | user   | Artifact listing through the host's artifact store.                                                                                                            |
| `POST` | `/artifact`  | user   | Tiny JSON artifact write (`kind: "preview"`, `application/json`).                                                                                              |
| `POST` | `/job`       | user   | Job enqueue with a dedupe key.                                                                                                                                 |
| `GET`  | `/room`      | user   | Idempotent room open and member listing with presence.                                                                                                         |
| `POST` | `/room/join` | user   | Room membership add, scoped to the caller's supplied user id.                                                                                                  |
| `POST` | `/room/send` | user   | One message on the fixed `plugin:<pluginId>:room` event to current members.                                                                                    |
| `POST` | `/access`    | user   | Calls the registered abstaining policy for a synthesized playback context.                                                                                     |
| `POST` | `/playback`  | user   | Calls the installed allow-only authorization hook for the caller's session.                                                                                    |
| `GET`  | `/metadata`  | user   | Read-only title lookup through `host.metadata.get`.                                                                                                            |
| `GET`  | `/revision`  | user   | Source-revision fingerprint through `host.media.getRevision`.                                                                                                  |
| `GET`  | `/frame`     | user   | Small frame extraction through `host.ffmpeg.extractFrame` (webp or jpeg).                                                                                      |
| `GET`  | `/analyzer`  | user   | Registered analyzer info plus a fixture `analyze()` result.                                                                                                    |
| `GET`  | `/search`    | user   | One fixture item for the UI `searchProvider` endpoint.                                                                                                         |
| `GET`  | `/pre-roll`  | user   | Empty entries array for the UI `playbackPreRoll` endpoint.                                                                                                     |

## Extension points registered at setup

- **Events**: every `PluginEventName` (24) is logged; a separate
  `media.file.ready` handler enqueues the probe job when `enqueueOnReady` is on.
- **Providers**: metadata `kitchensink.metadata` (one title), subtitles
  `kitchensink.subtitles` (one fake SRT), analyzer `kitchensink.analyzer`
  (source `kitchen-sink`), auth `kitchensink.auth` (always returns `null`),
  notification channel `kitchensink.channel` (logs deliveries).
- **Hooks**: `beforeArtifactCreate`, `beforeMediaRecognition` and
  `beforeMetadataSave` log and abstain.
- **Operations**: `before`/`after` on `search.query` log and return the exact
  input/output objects, so search behavior never changes.
- **Access policy**: `kitchensink.access` logs and abstains (`undefined`).
- **Playback**: `authorize` is replaced with an allow-only hook; `terminate`
  stays host-owned.
- **Plugin service**: publishes `org.reelvault.test.kitchen-sink.probe@1.0.0`
  through `host.services.provide` (a `ping()` returning `"pong"` and a
  `startedAt` timestamp) and resolves it with
  `host.services.get(id, "^1.0.0")` in setup and in `/status`. Service values
  are **trusted in-process objects, not a sandbox**: the host does not clone,
  validate or time-box them, so a consumer must never treat one as isolated
  data. Only the fixture's own known `ping()` method is called.
- **Jobs**: a probe job (enqueued by `/job` and `media.file.ready`) and a
  scheduled tick job (hourly interval trigger, log only). Both are registered
  via `host.jobs.register` and get server-owned ids.
- **Lifecycle**: `setup`, `onEnable`, `onDisable` and `onUnload` all log.

## UI surfaces

- Page `/panel`: status card, `tabs` node, refresh/echo/notify buttons and an
  `openDialog` action.
- Dialog `/info`: read-only status summary.
- Tab in the `admin-plugin` host pointing at the same page.
- Slots: `player-footer` (page button), `details-action-bar` (dialog button) and
  `dashboard-section` (schema-only status card rendered by the host).
- `searchProvider` → `/search`; `playbackPreRoll` → `/pre-roll` (empty entries).

## Tests and checks

```bash
bun test test-plugins/kitchen-sink
bun scripts/check-plugin.ts --dir test-plugins/kitchen-sink --strict-tests
bun fmt --no-script test-plugins/kitchen-sink
bun lint --no-script test-plugins/kitchen-sink
bun check --no-script -p test-plugins/kitchen-sink/tsconfig.json
```

`index.test.ts` uses `createPluginTestHost({ capabilities: { declared: [...], granted: [...] } })`,
`callRoute` for user/admin/public routes, `runJob`, room drivers, raw
body bytes, hook drivers, operation handlers and two capability-denied paths.
Assertions use literal expected values. The SSE frames are asserted from the
`callRoute` response via `readRouteStream` from `@reelvault/sdk/testing`; the
test host now forwards the live stream unbuffered.

## Using it with Plugin Probe

Install both fixtures in the same dev server, approve both v2 grants where
applicable (Probe is v1 and is auto-granted), and enable both. Calls to Kitchen
Sink routes produce core events that both plugins log:

- `POST /artifact` → `artifact.created`
- `POST /notify` → `notification.created`
- `POST /markers` → `media.markers.updated`
- `POST /job` → worker output from the host

Compare the `setup`/lifecycle logs and the `/status` summaries to see what each
fixture registers. Keep both plugins disabled on anything but a dev server.

## Limits and intentional non-goals

- One storage key and one blob key, one room id, one marker per call, one tiny
  artifact; blob retention is five minutes.
- No global `fetch`, `node:fs`, `process.env`, `Bun.spawn`, `any` or suppression
  comments. Every host call goes through a guarded capability.
- **No destructive writes**: no `mediaWrite`, no `metadataWrite`, no marker
  clearing, no artifact/blob deletion routes, no filesystem or real ffmpeg
  process in the plugin code.
- **Fake auth**: the auth provider always returns `null`; it cannot grant a
  session. Playback authorization always allows — never use this to test denials.
- Metadata/subtitle/analyzer results are fixtures; no provider makes an
  outbound request.

## Known gaps and API deviations

1. **Three provider capabilities were added to the requested list.** Registering
   the metadata provider, subtitle provider and analyzer requires
   `metadataProvider`, `subtitleProvider` and `mediaAnalyzer`; without them the
   host refuses `setup()` at the first registration.
2. **The installed SDK build is stale for route streams.** The source in
   `sdk/testing/index.ts` exports `readRouteStream` and `callRoute` forwards a
   handler's live `stream`, but the built `dist/testing/index.mjs` and its
   `.d.mts` still export only `PluginTestHost`, `PluginTestHostError`,
   `createPluginTestHost` and `createTestLogger`, and its `callRoute` returns
   only `status`, `headers` and `body`. The SSE test imports `readRouteStream`
   from `@reelvault/sdk/testing` as requested, so it fails to load until the
   SDK is rebuilt (and would otherwise read an empty stream). No fixture-local
   shim is used.
3. **`playbackPreRoll` is safe but global.** `GET /pre-roll` returns
   `{ "entries": [] }`, so it starts no trailers, but the player consults the
   first plugin declaring pre-roll. In a dev server this fixture can mask
   another plugin's pre-roll provider.

## Changelog

See [changelog.md](changelog.md).
