# Unreleased

### Features

- **Person details** — the provider now returns person details (name, biography, birthday, gender, popularity and profile image) from TMDB. The biography is requested in the requested language and falls back to English when that translation is missing.

### Fixes

- **Unconfigured TMDB plugin** — loading the plugin without an API key no longer fails; the connection test reports the missing key and metadata requests fail with a clear error.
- **TMDB connection test** — the provider checks the configured key with a real TMDB request and reports failure instead of always succeeding.
- **TMDB failures are reported** — a bad key or TMDB outage inside the metadata provider now propagates as an error instead of looking like an empty result, while a missing title, season or episode (404) still returns no data.

# v1.0.3

### Features

- **Translated settings** — the setting labels and descriptions are available in English and Polish.

### Fixes

- **Fallback language** — the fallback language is used for every request. It used to be dropped when it matched the configured language, which silently disabled it for requests in another language.
- **Search fallback** — when a search finds nothing in the requested language, the fallback language is searched too, so titles that only exist in the fallback language can be found.
