# ReelVault Plugin Backlog

**Detailed plans, demand evidence, and required extension points**

- Status: planning only; not part of the 1.4.0 deliverable
- Scope: movies and TV only
- Date: 2026-11-30
- Demand snapshot: vote counts, star counts, and thread sizes are as observed on 2026-11-30 unless noted
- Related platform plan: `~/.opencode/plan/reelvault-plugin-platform-1.4.md`

> This document is intentionally not a commitment to build every plugin. Its purpose is to prove that the platform's extension points cover the real demand, and to give a future implementer a complete brief.

> **Explicitly excluded:** the AI Discovery plugin mentioned in earlier discussions was an example, not a planned deliverable. Music, audiobooks, books, comics, podcasts, photos, and Live TV are out of scope. DRM bypass, piracy, paid-site scraping, paywall bypass, and ad-skipping on ad-supported tiers are out of scope.

---

## Priority legend

| Priority | Meaning                                                         |
| -------- | --------------------------------------------------------------- |
| **P0**   | In 1.4.0 as proof plugins.                                      |
| **P1**   | Strong demand; build after the platform primitives land.        |
| **P2**   | Valuable but depends on a missing primitive or a larger design. |
| **P3**   | Nice to have; no current plan.                                  |

## Summary

| #   | Plugin                               | Priority | Primary demand                                            | Required extension points                                         |
| --- | ------------------------------------ | -------- | --------------------------------------------------------- | ----------------------------------------------------------------- |
| 1   | Watch Together Plus                  | **P0**   | Social viewing, invites, chat, ready state                | rooms, presence, player control, UI slots, notifications          |
| 2   | Intro/Outro Skip                     | **P0**   | Segment skipping, intro/credits detection                 | ffmpeg, mediaRead, markers, jobs, events                          |
| 3   | Notify Hub                           | P1       | Multi-channel notifications and templates                 | notificationChannel, events, templates                            |
| 4   | Trakt/Simkl/MAL Scrobbler            | P1       | Watch-state and rating sync                               | events, metadataWrite, httpFetch                                  |
| 5   | Subtitle AI                          | P1       | Subtitle search, generation, translation                  | subtitleProvider, jobs, ffmpeg, artifacts                         |
| 6   | Anime/Regional Metadata              | P1       | Anime and regional metadata gaps                          | metadataProvider, metadataWrite                                   |
| 7   | Smart Collections & Playlists        | P1       | Rule-based collections and playlists                      | metadataRead, query DSL, collection write, jobs                   |
| 8   | Auth Pack                            | P1       | OIDC/SAML/Passkey/QR login                                | authProvider flows, user hooks                                    |
| 9   | Requests Bridge                      | P1       | Request/approval workflow                                 | routes, storage, jobs, notifications, external IDs                |
| 10  | Watch Analytics                      | P1       | Playback stats and dashboards                             | historyRead, events, UI, jobs                                     |
| 11  | Home Assistant Bridge                | P1       | Automation and presence                                   | events, public webhooks, httpFetch                                |
| 12  | Stream Limits & Parental Controls    | P1       | Concurrency, time limits, content rules                   | playbackAuthorize, playback.decide, accessPolicy                  |
| 13  | Share Links                          | P1       | Temporary read-only links                                 | public routes, tokens, storage, rate limits                       |
| 14  | Bulk Editor / Media Cleaner          | P1       | Batch tags, dedupe, cleanup                               | metadataWrite bulk, mediaWrite, jobs                              |
| 15  | Transcode Profiles / Pre-transcoding | P2       | Quality ladders and offline prep                          | playback.decide, transcode.args, jobs                             |
| 16  | Custom CSS / Themes                  | P2       | Branding and layout                                       | UI slots, CSP, theme tokens                                       |
| 17  | Calendar / Upcoming                  | P2       | Release calendar and digests                              | metadataRead, jobs, notifications, UI                             |
| 18  | JustWatch Availability               | P2       | Streaming availability badges                             | metadataProvider, httpFetch, UI                                   |
| 19  | Fanart.tv Artwork Provider           | P2       | Community logos, backdrops, and art for titles TMDB lacks | metadataProvider (getImages), SDK linking method, logo image type |

---

## 1. Watch Together Plus

**Priority:** P0 — 1.4.0 proof plugin  
**Status:** build with the platform; no core watch-together logic.

### Goal

Create a room, invite people, pick a title, and keep play/pause/seek synchronized across participants, with chat, ready state, late join, reconnect, and host transfer.

### Demand evidence

- Community requests for invite links, chat, ready state, and multi-account watch parties: feature-request tracker entries 971, 740, 3251, 389 (votes observed 2026-11-30).
- Community threads about the removal of a built-in watch-together feature show sustained demand; link in Sources.
- Existing implementations are either bundled into the client or rely on external chat; a server-side room plugin is missing.

### Scope

- Room lifecycle: create, join by code/link, leave, close, TTL cleanup.
- Roles: host, co-host, guest; host transfer on disconnect.
- State: `roomId`, `hostUserId`, `mediaFileId`, `position`, `playing`, `rate`, `updatedAt`, `members`.
- Sync: host action → room message with server timestamp → guests compute target position and apply via the player bridge.
- Drift correction: seek when `abs(target - current) > 0.5 s`.
- Buffering: guest reports buffering; host pauses; resume when all ready.
- Late join: fetch state, seek, play if playing.
- Chat: text messages, rate limited, moderation hooks.
- Invites: notification and share link; optional password/PIN.
- UI: room lobby page, player overlay, participant list, chat panel, ready button.
- Permissions: room membership; profile ownership; no cross-profile leakage.

### Non-goals

- Voice/video chat.
- Cross-server federation.
- DRM or external streaming services.
- Server-side video mixing.

### Required extension points

- `host.realtime.rooms`: open, add/remove member, send, close, presence.
- `PluginUiHost`: play/pause/seek/setRate/getPlayerState/onPlayerState.
- UI slots: `player-overlay`, `player-controls`.
- `host.routes`: user routes for join/leave/state/chat.
- `host.storage`: room state and chat history (bounded).
- `host.notifications`: invites.
- `host.events`: playback lifecycle for cleanup.

### Data / API / UI

- Storage keys: `room:<id>:state`, `room:<id>:members`, `room:<id>:chat`, `room:<id>:invite`.
- Routes: `POST /rooms`, `POST /rooms/:id/join`, `POST /rooms/:id/leave`, `GET /rooms/:id`, `POST /rooms/:id/message`, `POST /rooms/:id/ready`, `POST /rooms/:id/transfer`.
- Realtime: `room.state`, `room.member`, `room.chat`, `room.ready`, `room.sync`.
- UI: `rv-watch-together-lobby`, `rv-watch-together-overlay`.

### Permissions

`realtimeRooms`, `playerControl`, `httpRoute`, `storage`, `notification`, `eventHandler`.

### Acceptance criteria

- Two browser contexts join the same room; host play/pause/seek keeps both within 0.5 s.
- Late join starts at the room position.
- Host leaves; co-host is promoted; room continues.
- Reconnect restores state.
- Chat messages are delivered only to members.
- Room cleanup removes state after TTL or when empty.
- Rate limits prevent message flooding.

### Effort / dependencies

- Effort: M–L (plugin) + platform rooms/player (1.4.0).
- Depends on rooms and player bridge.

### Sources

- `https://features.jellyfin.org/posts/971`
- `https://features.jellyfin.org/posts/740`
- `https://features.jellyfin.org/posts/3251`
- `https://features.jellyfin.org/posts/389`
- Community forum threads linked in Sources.

---

## 2. Intro/Outro Skip

**Priority:** P0 — 1.4.0 proof plugin  
**Status:** build with the platform.

### Goal

Detect intros and credits for TV episodes (and movies where applicable), cache fingerprints, and write `intro` / `credits` markers so the player can offer skip/auto-skip.

### Demand evidence

- Feature-request entry 45 (skip intro/outro/credits): 1,089 votes, 2019, completed but still a top plugin category in 2025–26 coverage.
- Segment-skipping extensions remain among the most recommended plugins despite archived implementations.
- SponsorBlock-style crowd-sourced skipping has very large adoption in the broader ecosystem (GitHub snapshot in Sources).

### Scope

- Audio extraction: mono PCM 16 kHz via `ffmpeg.runAnalyse` with `captureStdout`.
- Fingerprint: spectral peaks/chroma; store per file revision.
- Season clustering: find repeated intro segments across episodes.
- Credits detection: fade/silence/scene heuristics; optional chapter hints.
- Markers: `intro` and `credits` with confidence; replace only the plugin's own markers.
- Cache: key `mediaFileId + revision`; invalidate on `media.file.technical-data-updated`.
- Backfill: scheduled task over the library; progress and cancellation.
- Admin page: detections, confidence, manual override, re-run.
- Player: native marker rendering and auto-skip preferences.

### Non-goals

- Video frame fingerprinting as a hard requirement.
- Detecting ads in external streams.
- Crowd-sourced voting (separate community-markers plugin).

### Required extension points

- `host.ffmpeg.runAnalyse` with `captureStdout`.
- `host.media.get` / `getRevision`.
- `host.jobs` / `host.tasks`.
- `host.markers`.
- `host.events` (`media.file.ready`, `media.file.technical-data-updated`).
- Optional `MediaAnalysis.markers` for light analyzers.

### Data / API / UI

- Storage: `fingerprint:<mediaFileId>:<revision>`, `detection:<mediaFileId>`, index keys.
- Job: `analyze-intro` (per file), `backfill-intros` (library), `cleanup-intros`.
- Admin page: list detections, confidence, actions.
- Player: no new UI required; existing marker button/auto-skip.

### Permissions

`mediaRead`, `ffmpegRun`, `markers`, `jobs`, `eventHandler`, `storage`.

### Acceptance criteria

- Fixture audio with a known intro/outro produces markers within tolerance.
- Revision change re-runs analysis and replaces markers.
- No duplicate markers across runs.
- Backfill respects concurrency and cancellation.
- Player auto-skips per profile preference.
- Failures are isolated and visible in the admin page.

### Effort / dependencies

- Effort: L (algorithm + tests).
- Depends on ffmpeg job reliability and marker storage; no new core UI.

### Sources

- `https://features.jellyfin.org/posts/45`
- `https://github.com/ConfusedPolarBear/intro-skipper`
- `https://github.com/ajayyy/SponsorBlock`
- Community plugin coverage linked in Sources.

---

## 3. Notify Hub

**Priority:** P1

**Status (owner decision 2026-12-19):** built-in ntfy/Discord channels are deferred to 1.8; native push stays opt-in. The Webhooks plugin already covers Discord and Telegram, and Notify Webhook forwards any JSON endpoint including ntfy.

### Goal

Deliver notifications to Discord, Gotify, ntfy, email, generic webhooks, and push providers with templates, retries, filters, and delivery logs.

### Demand evidence

- Notification/webhook plugins are repeatedly among the most-installed categories; community requests for multi-channel delivery and templates (entries 2897, 74, 3883).
- Existing plugins are single-purpose; users want one configurable hub.

### Scope

- Channel registry: webhook, Discord, Telegram, Gotify, ntfy, SMTP, Apprise-compatible.
- Templates: per event, localized, with safe interpolation.
- Filters: event type, library, user/profile, severity.
- Retry/backoff, timeout, delivery log, drop counter.
- Secret storage in config; no secrets in logs.
- Test delivery from admin UI.

### Non-goals

- Push notification infrastructure for native apps (core/client).
- Marketing email.

### Required extension points

- `notificationChannel` provider.
- `host.events` subscriptions.
- `host.http.fetch`.
- `host.storage` for logs/state.
- `host.config` secrets.
- Admin UI page/dialog.

### Permissions

`notificationChannel`, `eventHandler`, `httpFetch`, `storage`.

### Acceptance criteria

- Each channel passes a real test payload.
- Template render is escaped and localized.
- Retries respect 429/5xx; no infinite loops.
- Delivery log shows status and reason.
- Rate limits prevent floods.

### Effort / dependencies

- Effort: M.
- Depends on the existing notification channel API and event bus.

### Sources

- `https://features.jellyfin.org/posts/2897`
- `https://features.jellyfin.org/posts/74`
- `https://features.jellyfin.org/posts/3883`
- Official notification/webhook plugin docs linked in Sources.

---

## 4. Trakt/Simkl/MAL Scrobbler

**Priority:** P1

### Goal

Scrobble playback and synchronize watched state and ratings with Trakt, Simkl, and MAL/AniList.

### Demand evidence

- Community plugins for Trakt and Simkl are among the most installed official/community extensions; MAL sync has ~3k GitHub stars (snapshot in Sources).
- Users ask for two-way watch-state and rating sync.

### Scope

- Watch events: start/pause/resume/stop/complete.
- Scrobble with progress; handle offline queue.
- Pull watched state/ratings; push local changes with conflict policy.
- External ID mapping (IMDb/TMDB/TVDB/MAL/AniList).
- Per-profile opt-in; privacy controls.
- Rate limits and backoff.

### Non-goals

- Bypassing provider terms or scraping.
- Syncing entire library without consent.

### Required extension points

- `host.events` (`playback.*`).
- `host.metadataWrite` (watched, ratings).
- `host.http.fetch`.
- `host.storage` queue.
- `host.jobs` retry.
- `metadata.findByExternalId` / `findManyByExternalIds`.

### Permissions

`eventHandler`, `metadataWrite`, `httpFetch`, `storage`, `jobs`, `metadataRead`.

### Acceptance criteria

- A play/pause/complete sequence produces the expected scrobble.
- Offline events queue and replay once.
- Conflict policy is deterministic and documented.
- Tokens are stored as secrets.
- Rate limits respected.

### Effort / dependencies

- Effort: L.
- Depends on metadataWrite and external ID mapping.

### Sources

- Community Trakt/Simkl plugins and MAL sync repository linked in Sources.
- Feature-request entries for watch-state sync linked in Sources.

---

## 5. Subtitle AI

**Priority:** P1

### Goal

Search and download subtitles, generate missing subtitles with Whisper, translate them, and store them as trackable artifacts.

### Demand evidence

- On-demand subtitle search and Whisper auto-subtitles are recurring requests (entries 3385, 2143).
- Whisper subtitle tools have ~1.5k GitHub stars (snapshot in Sources).
- OpenSubtitles-style providers are among the most installed plugins.

### Scope

- Provider search/download (OpenSubtitles, Podnapisi, etc.).
- Whisper transcription job; GPU/CPU scheduling; language detection.
- Translation via configurable provider; preserve timing.
- Subtitle artifact storage and association with media file.
- Progress, cancellation, retries.
- Admin page and per-title action.

### Non-goals

- Burning subtitles into video by default.
- Uploading user media to third parties without explicit consent.

### Required extension points

- `subtitleProvider`.
- `host.jobs` / `host.tasks`.
- `host.ffmpeg` for audio extraction.
- `artifactsWrite` for subtitle files.
- `host.http.fetch` for providers.
- UI action slot/dialog.

### Permissions

`subtitleProvider`, `jobs`, `ffmpegRun`, `artifactsWrite`, `httpFetch`, `storage`.

### Acceptance criteria

- Search returns provider results with language/format.
- Download stores a valid subtitle and associates it with the file.
- Whisper job produces a valid SRT/VTT for a fixture.
- Translation preserves cue timing.
- Cancellation stops work.
- No media leaves the server without consent.

### Effort / dependencies

- Effort: L.
- Depends on job reliability and artifact storage.

### Sources

- `https://features.jellyfin.org/posts/3385`
- `https://features.jellyfin.org/posts/2143`
- `https://github.com/McCloudS/subgen`
- OpenSubtitles plugin sources linked in Sources.

---

## 6. Anime/Regional Metadata

**Priority:** P1

### Goal

Provide anime and regional metadata: AniList, MAL, Kitsu, Bangumi, Kinopoisk, Douban, with absolute episode ordering and external ID mapping.

### Demand evidence

- Regional/anime metadata plugins have very large adoption (MetaTube ~4.5k stars; Bangumi/Kinopoisk plugins in official catalogs).
- Users ask for absolute numbering and anime-specific fields.

### Scope

- Metadata provider(s): search, details, seasons/episodes, images, ratings.
- Absolute episode numbers and season mapping.
- External IDs: anilist, mal, kitsu, bangumi, kinopoisk, imdb, tmdb.
- Merge policy and field locks.
- Caching and rate limits.
- Admin config for provider priority.

### Non-goals

- Scraping sites that forbid it.
- Adult content sources.

### Required extension points

- `metadataProvider`.
- `metadataWrite` for corrections.
- `httpFetch`.
- `metadata.findByExternalId`.
- `providers` priority/config.

### Permissions

`metadataProvider`, `metadataWrite`, `httpFetch`, `metadataRead`.

### Acceptance criteria

- Search/details return a title with external IDs.
- Absolute episode number maps correctly.
- Provider priority and field locks are respected.
- Rate limits and failures are isolated.

### Effort / dependencies

- Effort: M–L per provider.
- Depends on metadata provider contract and write API.

### Sources

- `https://github.com/metatube-community/jellyfin-plugin-metatube`
- Official provider repositories linked in Sources.

---

## 7. Smart Collections & Playlists

**Priority:** P1

### Goal

Create rule-based collections and playlists that refresh automatically: genres, decades, actors, keywords, ratings, watch state, release windows, and custom rules.

### Demand evidence

- Smart collections and smart playlists are recurring requests (entries 683, 593, 147); multiple community plugins exist.
- Users want dynamic rows without manual curation.

### Scope

- Rule DSL: AND/OR, fields, operators, sorting, limits.
- Collection/playlist write API.
- Scheduled refresh; incremental updates.
- Preview/dry-run.
- UI builder and admin page.
- Home row/slot integration.

### Non-goals

- Full SQL access.
- Arbitrary code rules.

### Required extension points

- `metadataRead` / library query API.
- Collection write capability (new `libraryWrite` or `metadataWrite` extension).
- `host.jobs` / `host.tasks`.
- UI page/slot.

### Permissions

`metadataRead`, `libraryWrite` (new), `jobs`, `storage`.

### Acceptance criteria

- A rule produces the expected set on a fixture library.
- Refresh is incremental and idempotent.
- Invalid rules are rejected with actionable errors.
- Collections appear in the UI and survive restart.

### Effort / dependencies

- Effort: M–L.
- Depends on a query DSL and collection write API (platform addition).

### Sources

- `https://features.jellyfin.org/posts/683`
- `https://features.jellyfin.org/posts/593`
- Community smart-playlist repositories linked in Sources.

---

## 8. Auth Pack

**Priority:** P1

### Goal

Add OIDC/SAML/LDAP, Passkey/WebAuthn, QR/device login, and group-to-permission mapping.

### Demand evidence

- SSO plugin reached ~1.4k stars and was archived; LDAP is a long-standing official plugin.
- Requests for QR login and Passkey are open (entries 3825, 4174).
- Community reports that clients cannot discover login methods and that redirect/device flows are missing.

### Scope

- Auth method discovery endpoint.
- Redirect flow (OIDC/SAML).
- Device/QR flow.
- LDAP bind.
- Claims mapping: groups → roles/permissions.
- Account linking and audit.
- Admin config and test connection.

### Non-goals

- Replacing core session/token management.
- Storing raw passwords outside the authentication call.

### Required extension points

- Extended `authProvider`:
  - `getMethods()`
  - `begin()` / `complete()`
  - `mapClaims()`
- User/profile hooks for provisioning.
- Admin UI.

### Permissions

`authProvider`, `eventHandler`, `httpFetch` (for OIDC), `storage`.

### Acceptance criteria

- Login methods appear in the client/bootstrap.
- Redirect and device flows complete and create/link a user.
- Claims map to permissions deterministically.
- Failed auth is audited and rate-limited.
- Core sessions/tokens remain host-owned.

### Effort / dependencies

- Effort: L.
- Depends on the auth flow extension (platform addition).

### Sources

- `https://github.com/9p4/jellyfin-plugin-sso`
- `https://features.jellyfin.org/posts/3825`
- `https://features.jellyfin.org/posts/4174`
- Community auth-provider discussions linked in Sources.

---

## 9. Requests Bridge

**Priority:** P1

### Goal

Let users request missing titles, approve/deny requests, track availability, and notify users when a title lands in the library.

### Demand evidence

- Request-management apps have very large adoption (Seerr ~13k stars; earlier Overseerr ~5k).
- A 2026 feature request asks for built-in request integration in official clients (entry 4297).
- The existing `media-requests` plugin is a strong base.

### Scope

- Request entity: title, type, seasons/episodes, requester, status, external IDs.
- Approval workflow and roles.
- Availability check against library.
- External provider search/details.
- Notifications on status changes.
- Admin UI and user page.
- Webhook/Arr integration.

### Non-goals

- Downloading or acquiring content.
- Bypassing indexers or legal sources.

### Required extension points

- `httpRoute`.
- `storage` / optional plugin DB.
- `jobs` / `tasks`.
- `notification`.
- `providerAccess` / `metadataRead`.
- `media.file.ready` event.
- Optional external webhooks.

### Permissions

`httpRoute`, `storage`, `jobs`, `notification`, `providerAccess`, `metadataRead`, `eventHandler`.

### Acceptance criteria

- A user requests a title; an admin approves.
- Availability flips when the file lands; the requester is notified.
- Duplicate requests are deduped.
- External IDs map correctly.
- Audit trail exists.

### Effort / dependencies

- Effort: M (existing plugin) / L for a new one.
- Depends on existing provider and notification APIs.

### Sources

- `https://github.com/seerr-team/seerr`
- `https://features.jellyfin.org/posts/4297`
- Existing `media-requests` plugin.

---

## 10. Watch Analytics

**Priority:** P1

### Goal

Provide per-user/profile playback analytics: watch time, completion, devices, streaks, heatmaps, top titles, and export.

### Demand evidence

- Analytics/monitoring tools have very large adoption (Tautulli ~6.6k stars; Tracearr ~2.7k).
- Playback reporting is an official plugin category.
- Users ask for server status and playback history.

### Scope

- Consume playback events and progress.
- Aggregate per profile/media/device/day.
- Retention policy and pruning.
- Dashboard page and CSV/JSON export.
- Admin privacy controls.
- Optional scheduled digest.

### Non-goals

- Cross-server analytics.
- Selling data.

### Required extension points

- `historyRead` / playback events.
- `host.storage` or plugin DB.
- `jobs` / `tasks`.
- UI pages/dashboard-section.
- Export route.

### Permissions

`historyRead`, `eventHandler`, `storage`, `jobs`, `httpRoute`.

### Acceptance criteria

- Known playback fixture produces exact aggregates.
- Per-profile isolation holds.
- Retention deletes old rows.
- Export matches dashboard.
- No PII leaks.

### Effort / dependencies

- Effort: M.
- Depends on historyRead and event retention.

### Sources

- `https://github.com/Tautulli/Tautulli`
- Official playback-reporting plugin docs linked in Sources.

---

## 11. Home Assistant Bridge

**Priority:** P1

### Goal

Expose playback, library, and user events to Home Assistant; allow automations such as lights dimming on play and resume on pause.

### Demand evidence

- Home Assistant has a very large integration ecosystem (thousands of manifests).
- Webhook/HA bridge plugins are recurring requests.
- Users want presence-driven automations.

### Scope

- Outbound webhooks with signatures.
- Optional MQTT/HA discovery.
- Event filters: playback, library, user, system.
- Test button and delivery log.
- Secret rotation.

### Non-goals

- Full HA entity model in core.
- Bidirectional device control beyond documented actions.

### Required extension points

- `eventHandler`.
- Public webhook route + signature.
- `httpFetch`.
- `storage` for logs.
- Admin UI.

### Permissions

`eventHandler`, `httpPublicRoute`, `httpFetch`, `storage`.

### Acceptance criteria

- A signed event is accepted by a mock HA endpoint.
- Replay is rejected.
- Filters work.
- Secret rotation invalidates old signatures.
- Delivery failures are logged.

### Effort / dependencies

- Effort: S–M.
- Depends on public routes + signature verification.

### Sources

- `https://www.home-assistant.io/integrations/`
- Community webhook/HA bridge discussions linked in Sources.

---

## 12. Stream Limits & Parental Controls

**Priority:** P1

### Goal

Enforce concurrent stream limits, per-user time windows, content ratings, and transcode policies.

### Demand evidence

- Users ask for Continue Watching control and stream limits; parental controls and time limits are recurring.
- Access policy and playback authorization are already in the SDK, but the policy surface is narrow.

### Scope

- Concurrent stream limits per user/profile/IP.
- Time-of-day and daily limits.
- Content rating and tag rules.
- Per-device policies.
- Admin UI and audit.
- Graceful denial messages/codes.

### Non-goals

- Network-level firewall.
- DRM enforcement.

### Required extension points

- `playbackAuthorize` (fail-closed).
- `playback.decide` (force transcode/quality).
- `accessPolicy` with scoped context.
- `host.storage` for counters.
- Admin UI.

### Permissions

`playbackAuthorize`, `accessPolicy`, `playbackHooks`, `storage`.

### Acceptance criteria

- N+1 concurrent stream is denied with a stable code.
- Time window denial works.
- Rating rules apply per profile.
- Counters reset correctly.
- Audit shows the decision.

### Effort / dependencies

- Effort: M.
- Depends on scoped access policies and playback decisions.

### Sources

- `https://features.jellyfin.org/posts/517`
- Community parental-control/stream-limit discussions linked in Sources.

---

## 13. Share Links

**Priority:** P1

### Goal

Create temporary, read-only links to a title or file with expiry, password, download/stream limits, and revocation.

### Demand evidence

- Temporary direct file-sharing links are a long-standing request (entry 72, 582 votes).
- Users want to share without creating full accounts.

### Scope

- Tokenized link with expiry and optional PIN.
- Read-only playback or download.
- Per-link limits: views, bandwidth, IP.
- Revocation and audit.
- Public route with rate limit and signature.

### Non-goals

- Permanent public libraries.
- Bypassing access policies.

### Required extension points

- Public routes.
- `storage` for tokens.
- `accessPolicy` integration.
- UI share dialog.

### Permissions

`httpPublicRoute`, `storage`, `accessPolicy`, `eventHandler`.

### Acceptance criteria

- A valid token plays/downloads; expired/revoked tokens are denied.
- PIN and limits are enforced.
- Audit records creation/use/revocation.
- No token leakage in logs.

### Effort / dependencies

- Effort: S–M.
- Depends on public routes and scoped access.

### Sources

- `https://features.jellyfin.org/posts/72`

---

## 14. Bulk Editor / Media Cleaner

**Priority:** P1

### Goal

Batch-edit metadata and tags, merge duplicate versions, remove orphans, and clean stale artifacts.

### Demand evidence

- Batch tagging and multi-item editing are recurring requests (entries 2653, 144, 852).
- Duplicate/merge and media-cleaner plugins are popular.
- Large libraries make one-by-one editing impractical.

### Scope

- Multi-select and rule-based selection.
- Batch tag/metadata updates with dry-run and undo.
- Duplicate detection and merge.
- Orphaned file/artifact cleanup.
- Scheduled tasks.
- Admin UI.

### Non-goals

- Automatic deletion without confirmation.
- Arbitrary SQL.

### Required extension points

- `metadataWrite` bulk or `libraryWrite`.
- `mediaWrite` for file operations.
- `jobs` / `tasks`.
- Admin UI.

### Permissions

`metadataWrite`, `mediaWrite`, `jobs`, `storage`.

### Acceptance criteria

- A batch update applies to the selected set atomically.
- Dry-run lists changes.
- Undo restores the previous state.
- Merge preserves the chosen file/metadata.
- Cleanup is idempotent.

### Effort / dependencies

- Effort: M–L.
- Depends on bulk write API (platform addition).

### Sources

- `https://features.jellyfin.org/posts/2653`
- `https://features.jellyfin.org/posts/144`
- `https://features.jellyfin.org/posts/852`

---

## 15. Transcode Profiles / Pre-transcoding

**Priority:** P2

### Goal

Define quality ladders and per-title profiles, pre-transcode titles for offline/remote playback, and diagnose hardware transcoding.

### Demand evidence

- Pre-transcoding: 982 votes (entry 570); download transcoded files: 521 (entry 57); hardware auto-test: 427 (entry 450).
- Users want control over quality and offline preparation.

### Scope

- Profile definitions: codec, bitrate ladder, resolution, audio.
- Per-title overrides.
- Pre-transcode job with progress/cancel.
- Hardware capability test and report.
- Storage quota and cleanup.

### Non-goals

- New transcoding engine.
- DRM.

### Required extension points

- `playback.decide`.
- `transcode.args` (allow-listed).
- `jobs` / `tasks`.
- `ffmpeg` diagnostics.
- Admin UI.

### Permissions

`playbackHooks`, `ffmpegRun`, `jobs`, `storage`.

### Acceptance criteria

- A profile changes the playback decision as expected.
- Pre-transcode produces a playable file and reports progress.
- Hardware test reports deterministic capabilities.
- Quota cleanup works.

### Effort / dependencies

- Effort: L.
- Depends on playback decision and transcode args operations.

### Sources

- `https://features.jellyfin.org/posts/570`
- `https://features.jellyfin.org/posts/57`
- `https://features.jellyfin.org/posts/450`

---

## 16. Custom CSS / Themes

**Priority:** P2

### Goal

Add branding, custom CSS, and theme presets without forking the web app.

### Demand evidence

- Theming/branding requests and skin-manager plugins have significant adoption (skin manager ~685 stars; branding requests).
- Users want per-server visual identity.

### Scope

- CSS variable overrides and scoped stylesheets.
- Theme presets and import/export.
- Admin preview and rollback.
- CSP-safe asset serving.

### Non-goals

- Arbitrary JavaScript injection.
- Replacing the UI framework.

### Required extension points

- UI contribution for a stylesheet/theme.
- CSP `style-src` extension (currently content directives only).
- Admin UI.

### Permissions

`uiTheme`, `httpRoute` (assets).

### Acceptance criteria

- Theme applies to the host UI and can be reverted.
- CSS is scoped and does not break layout.
- Assets are served with correct headers.
- No script execution is introduced.

### Effort / dependencies

- Effort: M.
- Depends on a style/theme contribution point (platform addition).

### Sources

- Community theme/skin-manager repositories linked in Sources.
- Feature-request entries for branding/modular home linked in Sources.

---

## 17. Calendar / Upcoming

**Priority:** P2

### Goal

Show upcoming releases, leaving-soon, birthdays, and custom calendars; send digests.

### Demand evidence

- Calendar/upcoming rows and digests are recurring requests.
- Users want a weekly “what’s new” view.

### Scope

- Calendar rows from metadata/release dates.
- Filters: library, genre, profile.
- Digest job and notification.
- UI page/row.

### Non-goals

- External calendar sync in v1.
- Live TV EPG (out of scope).

### Required extension points

- `metadataRead`.
- `jobs` / `tasks`.
- `notification`.
- UI page/slot.

### Permissions

`metadataRead`, `jobs`, `notification`, `httpRoute`.

### Acceptance criteria

- Calendar matches fixture release dates.
- Digest sends once per period.
- Per-profile filters work.
- No duplicate rows.

### Effort / dependencies

- Effort: S–M.
- Depends on metadata dates and notification.

### Sources

- Community calendar/upcoming requests linked in Sources.

---

## 18. JustWatch Availability

**Priority:** P2

### Goal

Show where a title is available to stream/rent/buy, with region and deep links, and flag “not in my subscriptions”.

### Demand evidence

- Streaming-availability requests recur; users want to know where to watch legally.
- Requires an external availability provider.

### Scope

- Provider lookup by title/external ID and region.
- Cache with TTL.
- Badges and deep links.
- Per-user subscription preferences.
- Admin config for region/providers.

### Non-goals

- Playback of external services.
- Circumventing regional restrictions.

### Required extension points

- `metadataProvider` or a discovery provider.
- `httpFetch`.
- UI details badge/row.
- `storage` cache.

### Permissions

`metadataProvider` / `providerAccess`, `httpFetch`, `metadataRead`, `storage`.

### Acceptance criteria

- Availability matches a fixture response for a region.
- Cache invalidates correctly.
- Deep links are safe.
- Missing data degrades gracefully.

### Effort / dependencies

- Effort: M.
- Depends on provider APIs and UI badges.

### Sources

- Community availability requests linked in Sources.

---

## 19. Fanart.tv Artwork Provider

### Goal

Add community artwork from fanart.tv (clear logos, backgrounds, and later clear art, banners, and disc art) to the catalog image picker, next to TMDB, which covers too few titles.

### Demand evidence

- Owner report: TMDB artwork coverage is thin for many titles; fanart.tv is the usual community source for this gap.
- Still to do before build: collect user requests or forum threads to back this entry.

### Scope

- Artwork-only provider: no search or details. Only `getImages` for movies (TMDB id) and series (TheTVDB id).
- Type mapping: `hdmovielogo` / `hdtvlogo` / `clearlogo` → `logo`; `moviebackground` / `showbackground` → `backdrop`; `movieposter` / `tvposter` → `poster`.
- Not in v1: `clearart`, `banner`, `thumb`, `discart`, `characterart`, which have no catalog image slot.
- Ranking: map fanart `likes` votes to `score`.
- Language: prefer the request hint, then `en`, then language-neutral (`00`) artwork.
- Config: project API key (required); optional personal client key for faster updates.
- Cache per id with a TTL; back off on rate-limit responses.

### Non-goals

- Admin UI in v1.
- Fanart search (fanart has none).
- Writing artwork to disk or sidecars (handled by the existing image pipeline).

### Required extension points

- `metadataProvider` with `getImages`. The `MetadataProvider` interface still requires `search`, `getDetails`, `getSeasonDetails`, `getEpisodeDetails`, so an artwork-only plugin needs stub implementations, or the interface must make them optional.
- A way to link fanart to a metadata record. `getImages` runs only for providers already in `metadata.providers`, and fanart cannot create those links itself. Recommended: a new SDK method (for example `getImagesByExternalIds(type, identifiers)`) that the host calls for every item with its full external-ID map.
- `logo` in the SDK `ProviderImageType`. Today it is `"poster" | "backdrop"`, while the catalog already accepts `logo`.
- TheTVDB id in the TMDB provider's `externalIds` for series. Verify this first; fanart keys series by TheTVDB id.

### Permissions

`metadataProvider`, `httpFetch`, `storage`. CSP `img-src`: `https://assets.fanart.tv` (verify the host against the docs).

### Acceptance criteria

- A movie with a TMDB id returns logo, backdrop, and poster options with scores.
- A series resolves through its TheTVDB id.
- Missing ids or 404 responses give an empty list, not an error in the picker.
- Language preference is respected.
- Without a configured key the plugin stays inactive with a clear config state.
- Timeouts and rate limits stay isolated, as `fetchImagesByProvider` already does.

### Open decisions

1. Linking: a new host-driven `getImagesByExternalIds` (recommended) versus fanart as a real linked provider through `getDetailsByExternalIds` (hacky; it would show as a match source).
2. `clearart` / `banner` / `thumb` / `disc`: skip in v1, or extend `CatalogImageType`.
3. Key model: a project key from fanart.tv versus per-user personal keys. Check fanart.tv terms first.

### Effort / dependencies

- Plugin: S–M (about 1–2 days) once the linking decision is made.
- SDK and host: M (new method, `logo` type, TheTVDB id exposure).
- Depends on the metadataProvider contract and the 1.4.0 image picker.

### Sources

- `https://fanart.tv/api-docs/api-v3/`
- `https://fanarttv.docs.apiary.io/`
- `https://emby.media/learn/articles/metadata-discovery/services/Metadata-Fanart.html`

---

## Cross-cutting notes

### What must remain core

- Authentication, sessions, tokens, revocation.
- Authorization and permission model.
- Streaming/transcoding engine and player protocols.
- Database integrity, migrations, backups.
- Scanner core and media-file lifecycle.
- Security-sensitive path/URL/SSRF guards.
- Release/update mechanism.

### What can be a plugin

- Metadata, subtitles, search, recommendations.
- Requests, notifications, scrobbling, analytics.
- UI pages, slots, themes, player overlays.
- Access policies, stream limits, transcode policy.
- Integrations, automation, webhooks.
- Segment detection, markers, cleanup.
- Bulk editing, collections, calendar.

### Non-goals

- Music, audiobooks, books, comics, podcasts, photos.
- Live TV/DVR.
- DRM bypass, piracy, paid-site scraping, paywall bypass.
- New playback protocols in 1.4.0.
- Process isolation in 1.4.0.

---

## Sources

Demand evidence was collected on 2026-11-30. Vote counts, star counts, and thread sizes are snapshots and will change.

### Community feature-request tracker

- `https://features.jellyfin.org/posts/45` — skip intro/outro/credits
- `https://features.jellyfin.org/posts/72` — temporary share links
- `https://features.jellyfin.org/posts/74` — notifications
- `https://features.jellyfin.org/posts/144` — multi-item metadata edit
- `https://features.jellyfin.org/posts/218` — offline mode
- `https://features.jellyfin.org/posts/389` — watch with multiple accounts
- `https://features.jellyfin.org/posts/450` — hardware transcoding test
- `https://features.jellyfin.org/posts/517` — Continue Watching control
- `https://features.jellyfin.org/posts/570` — pre-transcoding
- `https://features.jellyfin.org/posts/593` — smart collections
- `https://features.jellyfin.org/posts/683` — smart playlists
- `https://features.jellyfin.org/posts/740` — chat in SyncPlay
- `https://features.jellyfin.org/posts/852` — batch editing
- `https://features.jellyfin.org/posts/971` — SyncPlay invite link
- `https://features.jellyfin.org/posts/1134` — personal ratings
- `https://features.jellyfin.org/posts/1554` — modular home
- `https://features.jellyfin.org/posts/1986` — home sections
- `https://features.jellyfin.org/posts/2143` — Whisper subtitles
- `https://features.jellyfin.org/posts/2653` — batch tagging
- `https://features.jellyfin.org/posts/2737` — local recommendations
- `https://features.jellyfin.org/posts/2897` — notifications
- `https://features.jellyfin.org/posts/3251` — SyncPlay ready state
- `https://features.jellyfin.org/posts/3385` — on-demand subtitles
- `https://features.jellyfin.org/posts/3501` — genres/recommendations on home
- `https://features.jellyfin.org/posts/3791` — local ratings
- `https://features.jellyfin.org/posts/3825` — QR login
- `https://features.jellyfin.org/posts/4174` — Passkey
- `https://features.jellyfin.org/posts/4297` — requests integration

### Plugin and tool repositories (GitHub snapshot)

- `https://github.com/ConfusedPolarBear/intro-skipper`
- `https://github.com/ajayyy/SponsorBlock`
- `https://github.com/dmunozv04/iSponsorBlockTV`
- `https://github.com/9p4/jellyfin-plugin-sso`
- `https://github.com/metatube-community/jellyfin-plugin-metatube`
- `https://github.com/seerr-team/seerr`
- `https://github.com/sct/overseerr`
- `https://github.com/Tautulli/Tautulli`
- `https://github.com/McCloudS/subgen`
- `https://github.com/MALSync/MALSync`
- `https://github.com/Stremio/stremio-addon-sdk`
- `https://github.com/homeassistant/core/tree/dev/homeassistant/components`

### Official catalogs and platform docs

- `https://jellyfin.org/docs/general/server/plugins/`
- `https://repo.jellyfin.org/files/plugin/manifest.json`
- `https://www.home-assistant.io/integrations/`
- `https://developer.plex.tv/`
- `https://support.plex.tv/articles/115002267687-webhooks/`
- `https://www.plex.tv/blog/important-2025-plex-updates/`

### Market context

- `https://en.wikipedia.org/wiki/Netflix`
- `https://en.wikipedia.org/wiki/Social_viewing`
- `https://en.wikipedia.org/wiki/Jellyfin`
- `https://en.wikipedia.org/wiki/Plex`
- `https://en.wikipedia.org/wiki/Kodi_(software)`

### Community threads

- `https://forums.plex.tv/t/906929`
- `https://forums.plex.tv/t/929233`
- `https://forums.plex.tv/t/943304`
- `https://forums.plex.tv/t/312587`
- `https://forums.plex.tv/t/939973`
- `https://forums.plex.tv/t/937108`
- `https://forums.plex.tv/t/822998`
- `https://forums.plex.tv/t/910825`
- `https://forums.plex.tv/t/924156`
- `https://forums.plex.tv/t/921471`
- `https://forums.plex.tv/t/786273`
- `https://forums.plex.tv/t/830555`
