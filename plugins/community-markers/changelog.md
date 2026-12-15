# Unreleased

### Features

- **New segments wait for other users** — a submission no longer counts the author's own upvote or auto-approves at the default approval score; the author cannot vote on their own segment, and `autoApprove` is the only way a new segment goes live immediately.
- **Segment limits** — segments are stored one key each with limits on label length and submissions per file, per user per file and per user in total, and the admin list is paginated.

### Fixes

- **Invalid segment times are refused** — non-finite, negative, reversed and over-duration ranges are rejected with clear error codes instead of being stored as `null`, and administrator edits apply the same validation.

# v1.0.2

### Fixes

- **Plugin loads again on current servers** — every HTTP route now declares its access level explicitly, as the host requires; routes without a declared level were refused at load. Browsing, submitting, voting and deleting your own segments stay available to signed-in users, and the moderation routes stay administrator-only.

# v1.0.1

### Features

- **Hidden until reviewed** — when downvotes reach `downvotesToHide` (default 2), the segment is hidden from the player and from other viewers until an administrator approves or rejects it. The author and administrators still see it, marked as hidden.
- **Administrator decisions** — the admin list has confirm and reject actions and a Hidden status filter. A decision locks the segment against further votes and against deletion by its author.
- **English and Polish interface** — the interface is translated and follows the host locale. Configuration labels stay in English.
- **Translated settings** — the setting labels and descriptions are available in English and Polish.
- **Clearer score settings** — `approvalThreshold` and `rejectionThreshold` are now *Approval score* and *Rejection score*. Their descriptions say the score is upvotes minus downvotes.

### Fixes

- **Marker sync after votes** — a vote stores the segment before markers are synced, so the sync sees the new status. It used to read the previous status of a segment that the vote had just hidden or approved.
- **Error responses** — failed requests return an HTTP error status with a code. They used to return 200 with an error body, so a refused delete could show as "Marker removed".
- **Private admin events** — administrator realtime events carry identifiers and status only, without the submitter's or voters' identities or the hidden segment's content.
