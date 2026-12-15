# Intro/Outro Detect (development only)

A proof plugin for the ReelVault 1.4.0 plugin contract. It is **not** in the official catalog and is intended for local development/testing only.

## Install

1. Copy this directory into the server's plugin directory (or load it from a development plugin root).
2. Install/enable `org.reelvault.test.intro-detect`. Manifest v2 requires the administrator to consent to every capability permission at enable time.
3. Optionally adjust configuration: `autoRun`, `minConfidence`, `maxIntroSeconds`, `maxCreditsSeconds`, `analysisWindowSeconds`, `verbose`.
4. Open the admin page `Intro detection status` (plugin page `status`) to see cache/detection counts.

## What it detects

- **Intro** — a prefix segment (up to `maxIntroSeconds`, by default 180 s) whose normalized energy envelope recurs across at least two sibling episodes in the same season/group. Similarity is measured window by window; with fewer than two comparable siblings the confidence is capped below the default 0.6 threshold, so no marker is invented.
- **Credits** — a sustained low-energy or fading tail near the end of the file (up to `maxCreditsSeconds`, by default 300 s). A uniform or loud ending produces no marker.

Audio is extracted with `host.ffmpeg.runAnalyse` as mono 16-bit PCM at 16 kHz:

```
-i <filePath> -vn -ac 1 -ar 16000 -f s16le -
```

The output stays in server-managed stdout capture; no media file is modified. Markers are native `intro` / `credits` markers with `source: "automatic"`. `host.markers.set` replaces only markers owned by this plugin, so user and other-plugin markers are preserved.

## Cache keys and freshness

The logical key is `fingerprint:<mediaFileId>:<revision>`. Plugin storage keys may only contain letters, digits, `.`, `_` and `-` (max 128 chars), so it is encoded as:

```
intro-detect.fingerprint.<idHash1>.<idHash2>.<revisionHash>
```

Both hashes are stable 32-bit FNV-1a digests. The stored value is a small TypeBox-validated record containing the media file id, group key, revision key, duration, window size, a quantized 0–255 energy envelope (at most 2048 windows, aggressively trimmed below 48 KiB) and the accepted detections. A file is re-analyzed when its `getRevision()` snapshot changes or when a manual re-run is requested.

Siblings are found by comparing cached fingerprints with the same group key. The group key comes from `listEpisodeFilesBySeason()` when the file belongs to a season, otherwise from the file's `metadataId`. Cached fingerprints recorded with a different `analysisWindowSeconds` are ignored.

## Jobs, events and surfaces

Three jobs are registered via `host.jobs.register` without author-invented job or task IDs; the server identifies them (there is no `contributes.jobs` entry and no separate/legacy task registration for this plugin):

- "Analyze intro/credits" — enqueued from `media.file.ready` / `media.file.technical-data-updated` when `autoRun` is on, with a per-file dedupe key `intro-detect.analyze.<mediaFileId>`.
- "Backfill intro detection" — pages `host.media.listAllMediaFiles({ limit, offset })` and enqueues deduplicated analyses; defaults to a bound of 2000 files and respects `job.signal`, reporting progress via `updateProgress`.
- "Cleanup intro cache" — scheduled by a daily top-level trigger (03:00) with a server-assigned trigger id; removes fingerprints for files that no longer exist or whose revision changed, defaulting to a bound of 500 cache keys.
- `GET /status` (admin) — JSON summary, TypeBox response schema.
- `POST /analyze` (user) — body `{ mediaFileId }`, enqueues a forced analysis; TypeBox request/response schemas. No route has `public` access.
- Schema-only UI: admin status page plus a `player-footer` / `details-action-bar` button that opens a dialog calling `/analyze`. The dialog's media-file-id field is populated from dialog params when the host supplies them; otherwise paste the id.

## Limits and known API gaps

- Detection is energy-envelope only: no silence detection, fingerprinting of audio content, or visual intro detection. Very short files (< ~25 s) cannot produce credits markers.
- The algorithm is deterministic but heuristic; confidence thresholds are configurable and should be tuned per library.
- The SDK test host cannot seed `getRevision()` (always `null`), `listAllMediaFiles()` (always empty) or `listEpisodeFilesBySeason()` (always empty), and its `ffmpeg.runAnalyse()` returns no stdout. Tests therefore stub those host calls and cover the pure algorithm with synthetic PCM/envelopes. Production behavior with real ffmpeg and populated libraries is not covered here.
- `PluginMediaFile.filePath` is optional and absent from many test fixtures; analysis returns a `skipped` result with reason `missing_file_path` instead of throwing.
- Manifest v2 needs `httpRoute` in addition to the analysis capabilities because the two admin/user routes are registered through `host.routes.register`; every capability has an explicit permission reason.
