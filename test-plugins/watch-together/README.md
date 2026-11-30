# Watch Together (development-only proof plugin)

A v2 proof plugin for synchronized playback. It is **not** part of the official plugin catalog and is not intended for production use.

## Approval and installation

The manifest is `apiVersion: 2`, so every capability needs an explicit permission with a reason. An administrator must review and approve these permissions when enabling the plugin:

- `realtimeRooms` — open one room per session and fan out events to members only.
- `httpRoute` — authenticated create/join/leave/state/ready/chat/transfer/invite endpoints.
- `storage` — small per-room state, invite tokens and a bounded room index.
- `notification` — send an invite to a user explicitly named by a member.
- `eventHandler` — close live rooms when the plugin is disabled.

There are no public routes and no server changes. The plugin cannot reach arbitrary users through realtime: it only sends to members of a room it opened itself.

## Create and join flow

1. Open **Watch Together** in the user navigation (`/plugins/org.reelvault.test.watch-together/page/rooms`).
2. Enter a media file id and create a room. You become the host; the response contains the room code.
3. Share the code, or request an invite link with `GET /rooms/:id/invite?notifyUserId=<user id>`. The link is
   `/plugins/org.reelvault.test.watch-together/page/rooms?roomId=<code>&invite=<token>`; when `notifyUserId` is given, an in-app
   notification with that link is created too.
4. Guests join with the code (and invite token, when required), either from the lobby or the **room** dialog.
5. Guests mark themselves ready with `POST /rooms/:id/ready` when `requireReady` is enabled.

## Host and guest behavior

- **Host** drives playback. The player-footer element enables Play, Pause and Sync only for the current host. Each action calls the
  player bridge (`play`/`pause`/`seek`/`setRate`) and posts the new state to `POST /rooms/:id/state`. The host can transfer control with
  `POST /rooms/:id/transfer`; when the host leaves, the earliest remaining member is promoted.
- **Guests** follow automatically. The footer subscribes to `plugin:org.reelvault.test.watch-together:room`, computes the target position
  from the server's `updatedAt`, `position`, `playing` and `rate`, and seeks only when the drift exceeds `driftToleranceSeconds`. Guest
  playback controls are disabled. Chat is available to members when `allowChat` is enabled.
- The last member leaving, an idle room past its TTL, or `plugin.disabled` closes the room: members receive a `closed` event before the
  host room is closed and its storage keys are removed.

## Room wire contract

Every room send uses the platform realtime type `plugin:org.reelvault.test.watch-together:room` with payload
`{ roomId, type, data }`. `data` is one of:

| `type`   | `data`                                                                                       |
| -------- | -------------------------------------------------------------------------------------------- |
| `state`  | room summary: `position`, `playing`, `rate`, `updatedAt`, `tolerance`, `hostUserId`, counts   |
| `chat`   | `{ roomId, message: { id, userId, text, at } }`                                              |
| `ready`  | `{ roomId, userId, ready, allReady }`                                                        |
| `member` | `{ roomId, action: create\|join\|leave\|promote\|transfer, userId, hostUserId, members }`     |
| `closed` | `{ roomId, reason: empty\|expired\|plugin_disabled }`                                        |

The footer uses the same position formula as the backend sync helpers: `position + max(0, now - updatedAt) / 1000 * rate` while playing.

## Limits

- `maxMembers` (default **8**, bounded 2–64), including the host.
- Chat history capped at the last **50** messages; one message per member per second; text capped at 500 characters.
- **12** active invites per room, each valid for `inviteTtlMinutes` (default **60**); room IDs are 16 lowercase hex characters and tokens
  are 24 hex characters.
- **64** rooms in the index; the lobby lists at most 20. Room state is one bounded key per room, not a single growing map.
- Playback rate is clamped to 0.25–8; positions are non-negative.

## Why room state lives in plugin storage

`host.realtime.rooms` is an in-memory registry: rooms expire and are never persisted. Realtime sends are fan-out only and carry no durable
state, so a late joiner or a restarted server would otherwise have nothing to read. `host.storage` gives an atomic per-key
read-modify-write (`updateStored`) and bounded key enumeration. The plugin keeps a small index of room ids plus one state key per room
and one key per invite; no global value grows with chat or room count.

## UI source

The page and dialog use declarative `ui.json` schemas. The footer contribution is a plain browser ESM custom element in `ui/index.js`,
served directly from `ui/`; that is the file `ui.json`'s `entry` points at. There is **no build step, no React and no npm install** —
edit the file in place and reload/reinstall the plugin to pick up changes. It has no runtime imports: the host assigns the live API to
`element.reelvaultHost`, and the element uses `host.api.call` for plugin routes and `host.onEvent` for room events.

## Manual browser test

1. Install/enable the plugin as an administrator, approving all v2 permissions. Confirm **Watch Together** appears in user navigation.
2. Sign in as user A, open a movie, then open the Watch Together page. Create a room for that media file; note the room code.
3. In a second browser profile (or private window), sign in as user B and open the same movie. Join with the code. Confirm both footers
   show host/guest roles and the same status.
4. From A's player, play, pause and seek. Confirm B's player follows within the drift tolerance. Confirm B's Play/Pause/Sync buttons
   are disabled.
5. Send chat from both users; confirm both panels show messages and a second immediate message is rate limited.
6. From A, request an invite link with a notification for B; confirm B receives it and can join with the token.
7. Transfer host to B, confirm A's controls disable and B's enable. Then have A leave, confirm B becomes host; have B leave and confirm
   both footers report the room closed.
8. Leave a room idle past the TTL (or set `inviteTtlMinutes` to 1 and wait) and confirm the next page request closes it.
