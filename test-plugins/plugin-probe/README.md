# Plugin Probe (`org.reelvault.test.plugin-probe`)

> **Development only. Do not install on a production server.** This is a fixture
> for exercising and observing the ReelVault plugin host API in a dev server. It
> makes no external calls, stores no secrets and never writes library media or
> metadata.

The plugin uses **manifest v1**: `plugin.json` omits `apiVersion` and
`permissions`. Manifest v2 validation is still being finalized in parallel, and
v1 auto-grants the declared capabilities, so this fixture loads on today's
servers. Do not add v2 fields to this fixture while that work is in flight.

## Install in a dev server

1. Copy or symlink this directory into the server's plugins directory:

   ```bash
   ln -s /path/to/ReelVault/plugins/test-plugins/plugin-probe \
     /path/to/ReelVault/reelvault/plugins/org.reelvault.test.plugin-probe
   ```

   A plain copy works too. There is no build step: `index.ts` is the backend
   entry and `ui.json` is schema-only (no custom element bundle).

2. Reload plugins: `POST /v1/admin/plugins/bulk-reload`, or restart the dev server.
3. Enable **Plugin Probe** under **Admin → Plugins**, then watch the server log.
   The schema-only page is at `/plugins/org.reelvault.test.plugin-probe/page/probe`.

A symlink is convenient during development, but remember that the host reads
`plugin.json` and `ui.json` from the resolved plugin directory at load time.

## HTTP endpoints

All routes are mounted under `/v1/ext/org.reelvault.test.plugin-probe/`
and declare an access level explicitly (the host refuses routes without
one). They require an authenticated user, except `POST /webhook`, which is
`access: "public"` and instead requires a valid HMAC signature.

| Method | Path          | Description                                                                                                                                                                                                                                                                                                                                       |
| ------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/status`     | Summary of every registration, plus which optional namespaces exist.                                                                                                                                                                                                                                                                              |
| `POST` | `/echo`       | Returns the parsed request body unchanged.                                                                                                                                                                                                                                                                                                        |
| `GET`  | `/storage`    | Validated read of the probe counter (`readStored`).                                                                                                                                                                                                                                                                                               |
| `POST` | `/storage`    | Atomic increment of the probe counter (`updateStored`); optional `label`.                                                                                                                                                                                                                                                                         |
| `POST` | `/notify`     | Creates an in-app notification for the calling user; optional `message`.                                                                                                                                                                                                                                                                          |
| `POST` | `/markers`    | Writes one safe `chapter` marker for `mediaFileId`; optional `startSeconds`/`endSeconds` (defaults 5/10).                                                                                                                                                                                                                                         |
| `POST` | `/realtime`   | Sends a `plugin-probe.ping` event to the calling user and profile; optional `broadcast: true`.                                                                                                                                                                                                                                                    |
| `POST` | `/room`       | Joins the fixed `plugin-probe.room` room (capability `realtimeRooms`), sends a `presence.ping` room message and returns the presence snapshot; optional `message`.                                                                                                                                                                                |
| `GET`  | `/room`       | Lists open probe rooms and the current presence snapshot without joining.                                                                                                                                                                                                                                                                         |
| `POST` | `/room/leave` | Removes the calling user from the probe room and returns the remaining snapshot.                                                                                                                                                                                                                                                                  |
| `POST` | `/webhook`    | Public inbound webhook (capability `httpPublicRoute`): verifies `x-webhook-timestamp`/`x-webhook-signature` (`sha256=` HMAC-SHA256 over `<unix-seconds>.<raw body>` using the timestamp header value, fixture secret exported as `PROBE_WEBHOOK_SECRET`) via `createWebhookVerifier`; `401` with the verifier code as `reason` on failure/replay. |
| `POST` | `/job`        | Enqueues the probe job; optional `message`.                                                                                                                                                                                                                                                                                                       |

A scheduled tick job is registered at setup via `host.jobs.register` with a
one-hour interval trigger (server-owned id); it only writes a log line.

## What it logs

- Lifecycle: `setup`, `onEnable`, `onDisable`, `onUnload`.
- Every current `PluginEventName` (all 24 events), with the full payload when
  `verbose` is enabled and just the envelope ids otherwise.
- Each route call, job execution, scheduled tick, provider/channel/policy
  registration, notification channel delivery, access-policy consultation,
  auth-provider consultation and playback authorization.
- Presence or absence of the optional `playback`, `authProviders`, `mediaWrite`
  and `metadataWrite` namespaces. `mediaWrite` and `metadataWrite` are never
  called.

The `verbose` and `label` settings are in the plugin's admin configuration.

## Fixtures registered at setup

- Metadata provider `plugin-probe.metadata`: deterministic title
  `Plugin Probe Title`, no network.
- Subtitle provider `plugin-probe.subtitles`: one fake English result and a tiny
  valid SRT download.
- Media analyzer `plugin-probe.analyzer`: returns `{ source: "plugin-probe" }`.
- Notification channel `plugin-probe.channel`: logs each delivery.
- Access policy `plugin-probe.access`: logs and abstains (`undefined`).
- Auth provider `plugin-probe.auth`: always returns `null`, so it cannot grant a
  session.
- Playback authorization: replaced with an allow-only hook; `terminate` is left
  untouched.
- Operations: pass-through before/around/after hooks for `search.query`
  (requires the `searchHooks` capability).
- Room/presence: the `plugin-probe.room` room is opened on first join via
  `host.realtime.rooms` (requires the `realtimeRooms` capability); joins,
  presence snapshots, room sends and leaves are logged.
- Inbound webhook: `POST /webhook` verifies each delivery with the SDK
  `createWebhookVerifier` helper over the raw request bytes (requires the
  `httpPublicRoute` capability); only the verifier code/timestamp is logged.

## Intentionally not touched

`mediaWrite`, `metadataWrite`, `host.http.fetch`, artifact reads/writes, ffmpeg,
blob storage, hooks, admin-wide notifications, marker clearing, token/session
writes, external authentication and any real network or filesystem writes.

`host.operations` before/around/after hooks for `search.query` are registered
(capability `searchHooks`) as pass-through observers: they log and abstain, so a
search on a dev server is never altered by the probe.

Similarly, current host UIs only render `dashboard-section` slot entries as
custom elements; a declarative schema card cannot be placed in that slot yet.
The slot is therefore left empty and the schema card lives on the `/probe` page.
`TODO(probe)` tracks this UI gap as well.
