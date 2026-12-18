# Unreleased

### Fixes

- **No duplicate pre-roll trailers** — when provider-only titles are allowed, a trailer of a title in the library is no longer listed twice and keeps its library link.
- **Oversized media ids are refused** — pre-roll and preview requests only accept media file ids up to 119 characters, the limit of the plugin's cache keys, so longer ids return a validation error instead of failing in the cache.

# v1.0.3

### Fixes

- **Plugin loads again on current servers** — the pre-roll route now declares its access level explicitly, as the host requires; a route without a declared level was refused at load. The pre-roll stays available to signed-in users during playback, and the preview diagnostics stay administrator-only.

# v1.0.2

### Features

- **Translated settings** — the setting labels and descriptions are available in English and Polish.

### Fixes

- **Trailer pre-roll frames** — the pre-roll embeds trailers through youtube-nocookie, which the web UI content security policy blocked until the plugin declared the frame source.
- **Manifest versions** — `plugin.json` and `ui.json` declare the same version, and a test fails when they disagree.
