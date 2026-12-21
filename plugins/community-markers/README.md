# ⏭️ Community Markers

**Skip intros, recaps and credits. Your viewers mark them, and others vote on them.**

## What you get

- A skip button in the player.
- Anyone signed in can add a segment and vote on it.
- Administrators have the final word on every segment.
- Available in English and Polish.

## Set it up

1. Open **Admin → Plugins**, install **Community Markers** and open its settings.
2. Decide if new segments should go live at once (`autoApprove`) or wait for other users' votes.

## Configuration

| Option               | Default | Meaning                                                                                                                                 |
| -------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `autoApprove`        | `false` | New segments go live for everyone immediately. When off, a new segment stays pending until other users' votes reach the approval score. |
| `approvalThreshold`  | `1`     | Net score (upvotes minus downvotes) a segment needs to be approved in manual mode. The submitter's own vote does not count.             |
| `rejectionThreshold` | `-2`    | Net score (negative) at which a segment is rejected.                                                                                    |
| `downvotesToHide`    | `2`     | Downvotes at which a segment is hidden until an administrator decides.                                                                  |

<details>
<summary><b>How voting and moderation work</b></summary>

### Features

1. **Segment submission** — users mark a start and end (`startSeconds`, `endSeconds`) and pick a type:
   `intro`, `credits`, `recap`, `chapter`, or `highlight` (a single point in time).

2. **Voting (upvote / downvote)** — any signed-in user other than the submitter
   can vote on a submitted segment (`+1`, `-1`, `0` to withdraw). The score is
   `upvotes.length - downvotes.length`; submitters cannot vote on their own
   segment.

3. **Approval into the server database** — a segment that reaches the approval
   threshold is marked `approved` and written into ReelVault's native
   `media_markers` table, so the player skips it or shows a skip button. Only
   approved segments reach the player.

4. **Moderation** — an administrator's decision is final: votes never change a
   segment that an administrator edited.
   - `downvotesToHide` (default **2**): once a segment has this many downvotes it
     becomes `hidden`. It is removed from the player and from other viewers' lists
     until an administrator approves or rejects it. Its author and administrators
     still see it, marked as hidden.
   - `rejectionThreshold` (default **-2**): a segment whose score falls to this
     value becomes `rejected` and is removed from the player.
   - An administrator edit locks the segment: votes no longer change it, and its
     author can no longer delete it.

5. **Realtime events** — the plugin emits `segment:submitted`, `segment:voted`,
   `segment:approved`, `segment:rejected`, `segment:hidden`, `segment:updated`, and
   `segment:deleted`. Hidden and updated events carry only the identifiers and the
   status, never the segment's content.

6. **Translations** — the interface is available in English and Polish and follows
   the host locale. Failed requests carry an HTTP error status and a `code`
   (for example `404` with `segment.not_found`); the interface translates the code.

### HTTP routes

All routes live under `/v1/ext/org.reelvault.community-markers/`:

- `GET /segments?mediaFileId={id}` — segments with their score and the current user's vote.
- `POST /segments` — submit a segment (`{ mediaFileId, type, startSeconds, endSeconds, label? }`).
- `POST /segments/vote?id={id}&mediaFileId={id}` — cast a vote (`{ value: 1 | -1 | 0 }`).
- `DELETE /segments?id={id}&mediaFileId={id}` — delete a segment (its author or an administrator).

Administrator routes:

- `GET /admin/segments?limit=100&offset=0` — a newest-first page of segments across all media files (with `total` and `hasMore`; `limit` is capped at 200).
- `PATCH /admin/segments?id={id}&mediaFileId={id}` — edit or decide on a segment (locks it).
- `DELETE /admin/segments?id={id}&mediaFileId={id}` — delete a segment.

</details>

Plugin ID: `org.reelvault.community-markers`

[← All plugins](../../README.md) · [Installing plugins](https://reelvault.org/guide/plugins)
