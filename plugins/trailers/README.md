# 📽️ Trailers

**Adds a Watch trailer button to movie and show pages.**

## What you get

- Finds the best YouTube trailer, in English or Polish.
- Plays it in a window on the title page.

## Set it up

1. Open **Admin → Plugins**, install **Trailers** and open its settings.
2. Paste a free [TMDB API key](https://www.themoviedb.org/settings/api). Without it, no trailers are found.
3. Save, then open any title.

Want trailers before the movie starts? See [Cinemamode](../cinemamode/README.md).

<details>
<summary><b>Technical details</b></summary>

### Features

- Finds the best YouTube trailer for a title from TMDB's video list. It searches
  the language set in `preferredLanguage` (English or Polish) first, then falls
  back to the official English trailer.
- Needs a TMDB API key (`apiKey`). The field is optional in the settings, but
  without a key no trailers are found.
- Plays the trailer in a `youtube-nocookie.com` dialog.
- Caches found trailers. A title without a trailer is remembered for 24 hours, so
  TMDB is not asked about it again before then.
- Sends its TMDB requests through the host's outbound HTTP capability, so the
  `plugins.http.allowedDomains` setting and the SSRF guard apply to them.

### Routes

- `GET /trailer`: the trailer for a title. Pass `metadataId`, or `title` / `tmdbId`, with optional `mediaType` and `year`.
- `GET /stats` (admin only): the number of cached trailers, split into movies and series.

</details>

Plugin ID: `org.reelvault.trailers`

[← All plugins](../../README.md) · [Installing plugins](https://reelvault.org/guide/plugins)
