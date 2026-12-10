# TMDB Metadata Provider (`org.reelvault.tmdb`)

A metadata provider backed by [The Movie Database (TMDB)](https://www.themoviedb.org). It supplies titles, overviews, details and artwork for movies and series. It also adds an admin page that shows which TMDB collections in your library are incomplete (see [Collection gaps](#collection-gaps)).

This product uses the TMDB API but is not endorsed or certified by TMDB.

## Setup

1. Create a free account at [themoviedb.org](https://www.themoviedb.org) and get an API key or a read access token from your account settings.
2. In ReelVault, open **Admin → Plugins**, open **TMDB Metadata Provider** and paste the key into **TMDB API key (Read Access Token)**.
3. Save, then scan a library or re-identify a file.

The key is stored on your server as a secret. ReelVault never shows it again.

## Configuration

| Field | Default | What it does |
|---|---|---|
| `apiKey` | none (required) | The API key or v4 read access token |
| `language` | `en-US` | Language for overviews, titles and details, such as `pl-PL`. Collection names use it too |
| `fallbackLanguage` | `en-US` | Used when a translation is missing |
| `searchLanguage` | `en-US` | Language for searches. `en-US` matches English release names best |
| `cacheHours` | `12` | How long TMDB collection data is cached for the collection gaps page: 0–168 hours, `0` disables the cache |

Use language codes such as `en-US`, `pl-PL`, `pt-BR` or `de`.

## Collection gaps

The plugin adds a **Collection gaps** page (Polish: **Braki w kolekcjach**) to the admin navigation. It lists the TMDB collections found in your library and the movies missing from each one. It uses the same API key and language as the metadata provider, so the key is configured once.

Each part of a collection gets one of three statuses:

- `owned` — the movie is in the library metadata **and** its metadata has at least one media file.
- `no-file` — the movie is in the library metadata, but none of its metadata rows has a media file.
- `missing` — the movie is not in the library metadata at all.

Both `no-file` and `missing` count toward the missing total; a collection is incomplete when at least one part is not owned.

If the page shows an empty collection list, the library metadata does not have TMDB collection ids written yet. Refresh your library metadata with the TMDB metadata provider so collection ids are stored, then reload the page.

The collection feature is read-only: it never changes the database or the library.

### Routes

- `GET /collection-gaps/status` — reports whether an API key is configured, the language and the cache duration.
- `GET /collection-gaps/collections/:tmdbId/gaps` — returns the collection with its parts and each part's status. Add `?refresh=true` to bypass the cache. Library availability is looked up on every request, including cache hits, so recently added movies show up immediately.

Errors use stable codes: `collection-gaps.invalid_tmdb_id`, `collection-gaps.api_key_missing`, `collection-gaps.tmdb_not_found`, `collection-gaps.tmdb_auth_failed`, `collection-gaps.tmdb_unavailable` and `collection-gaps.lookup_failed` (the library availability lookup failed).

TMDB requests for collections go through the host's outbound HTTP client, so the server's outbound domain allowlist and SSRF guard apply.

## Links

- [Plugins overview](../../README.md)
- [Artwork & descriptions](https://reelvault.org/guide/metadata) in the ReelVault docs
