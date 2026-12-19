# Unreleased

### Features

- **Clear search from empty results** — Discover search and request management show a clear-search action when filtering leaves no rows.

### Fixes

- **Legacy requests match in large libraries** — the periodic sync now scans beyond the first bounded page of media files, so an id-less request whose title matches a file later in the library is fulfilled instead of being missed on big libraries.
- **Deleting a request requires ownership** — removing another user's request when the caller has no stored profile identity now returns a permission error instead of deleting it; administrators can still remove any request.

# v1.0.6

### Fixes

- **Plugin loads again on current servers** — every HTTP route now declares its access level explicitly, as the host requires; routes without a declared level were refused at load. Browsing, searching and your own requests stay available to signed-in users, and changing a request's status stays administrator-only.

# v1.0.5

### Fixes

- **Faster request sync** — the periodic library scan matched file names against pending requests by re-normalizing every title for every file, which stalled the server for over a second on a large library. Each title and file name is now normalized once per scan; matching behavior is unchanged.

# v1.0.4

### Fixes

- **Failed requests explain themselves** — a request that duplicates an existing one or hits the active-request limit now returns an error status with the reason, and the page shows the message instead of crashing.
- **My requests statistics** — the counters show only the current profile's requests; the admin page still shows all requests.
- **Library links for file-name matches** — a request fulfilled by matching a file name now links to the title instead of using the media-file id as a title id.

# v1.0.3

### Features

- **Quick request from a poster** — a small + in the poster corner requests the title after a confirmation. Tapping the poster opens its details.
- **Confirmation sheet** — removing a request asks for confirmation in a plugin sheet, which becomes a bottom sheet on phones, instead of the browser's confirm dialog.
- **Translated settings** — the setting labels and descriptions are in English, with Polish translations. They were Polish only.

### Fixes

- **Card clicks** — tapping a poster opens its details. A request overlay used to cover most of the card and take the click, and on touch screens the first tap also triggered the hover state.
- **No page reloads** — a request updates the card and the details badge from the server's answer. Background refreshes keep the content on screen instead of switching to placeholders or a full-page spinner.
- **Phone layout** — 16 px side gutter, shelves and filter chips reach the screen edge and swipe, carousel arrows are hidden on touch, the hero stacks, and admin row actions get their own line. Touch targets are at least 40 px, inputs are 16 px so iOS does not zoom, and hover effects apply only to pointer devices.
- **Navigation** — the Requests pages no longer appear in the main navbar. The profile menu entry opens them.
- **Readability** — meta text is at least 12 px and uppercase labels at least 11 px. The dashboard heading stays readable in both themes.
- **Carousel and styles** — carousel arrows stay inside their row, and the active filter chip and the "noted" action get their styles again.
- **Wording** — removing a request uses the same label on every screen, and the unsupported-discovery message describes title lists instead of channels.
