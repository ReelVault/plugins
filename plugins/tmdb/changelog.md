# Unreleased

### Features

- **Person details** — the provider now returns person details (name, biography, birthday, gender, popularity and profile image) from TMDB. The biography is requested in the requested language and falls back to English when that translation is missing.

### Fixes

- **TMDB connection test** — the provider checks the configured key with a real TMDB request and reports failure instead of always succeeding.
- **A missing season is a warning** — a failed TMDB season request is logged as a warning with the title and season number instead of an error.

# v1.0.3

### Features

- **Translated settings** — the setting labels and descriptions are available in English and Polish.

### Fixes

- **Fallback language** — the fallback language is used for every request. It used to be dropped when it matched the configured language, which silently disabled it for requests in another language.
- **Search fallback** — when a search finds nothing in the requested language, the fallback language is searched too, so titles that only exist in the fallback language can be found.
