# Unreleased

### Fixes

- **Bounded bug report requests** — report routes validate their query, path and body fields, so malformed report ids, unknown status, category or severity filters, missing titles and oversized fields are rejected with a validation error.

# v1.0.4

### Fixes

- **Plugin loads again on current servers** — every HTTP route now declares its access level explicitly, as the host requires; routes without a declared level were refused at load. User routes stay available to signed-in users (each handler scopes to the caller's own reports, or the caller's own report), and the summary and manage routes stay administrator-only.

# v1.0.3

### Fixes

- **Bug reports are stored again** — the per-report storage key used a colon, which the host rejects, so creating, listing and cleaning up reports failed. The key now uses an allowed separator, and reports from the older single-value store migrate on first use.
- **Failed submissions are reported** — invalid reports and limit conflicts return an error status instead of a successful response, so the form no longer closes as if the report was saved.
- **Reopened reports** — reopening a resolved or closed report clears its resolution time.

# v1.0.2

### Features

- **Captured logs in the manage dialog** — the manage dialog shows the logs a report captured, read-only and scrollable. Reports without logs show no block.
- **Report a bug from the player** — the player footer has a Report a bug button. A report sent from the player records the media file being played, and the manage dialog shows it.
- **Reporter, page and device** — the manage dialog shows who reported a bug, the page it happened on, and the browser and operating system. Reports can be deleted after a confirmation.
- **Translated settings** — the setting labels and descriptions are available in English and Polish.

### Fixes

- **Notify admins** — a new bug report's notification went to the person who reported it. It now goes to every administrator, as the setting says.
- **Storage limit** — each report is stored under its own key with an index of ids, so the 64 KiB value limit of plugin storage no longer stops new reports once enough have been filed. A report stored by an earlier version moves over on first use.
- **Log size and report count** — captured logs keep their newest 16,000 characters, and at most 1,500 reports are stored. A full store refuses new reports until closed ones are deleted.
- **Concurrent writes** — creating, updating, deleting and cleaning up reports run one at a time. Two writes at once cannot drop one, and two submissions at once cannot both pass the active-report limit.
- **Error responses** — errors return an HTTP status with a stable error code instead of a 200 response with a message. The summary is available to administrators only.
