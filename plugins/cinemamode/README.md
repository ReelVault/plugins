# 🍿 Cinemamode

**A short pre-show of trailers before your movie, like at the cinema.**

## What you get

- 1 to 5 trailers of similar titles, by default only ones you already own.
- The viewer can skip them at any time.

## Set it up

1. Open **Admin → Plugins**, install **Cinemamode** and open its settings.
2. Paste a free [TMDB API key](https://www.themoviedb.org/settings/api).
3. Turn on `enabled` (it is off by default) and save.

## Configuration (plugin settings in the admin panel)

- `enabled` — turns cinema mode on (off by default)
- `tmdbApiKey` — own TMDB API key; optional in settings, but without it no trailers are found
- `language` — preferred trailer language (`en-US` / `pl-PL`)
- `trailerCount` — number of trailers, 1–5 (default 3)
- `libraryOnly` — library titles only (default on)

<details>
<summary><b>How it works</b></summary>

### How it works

- The plugin declares a `playbackPreRoll` field in `ui.json` pointing at `/pre-roll`.
- Before a session starts, the player asks the first enabled plugin with that
  declaration and plays the entries it returns (embedded YouTube).
- Title selection: TMDB `recommendations` + `similar` for the title being played,
  intersected with your library (`host.metadata.findManyByExternalIds`). With
  `libraryOnly` on, only titles you own are eligible.
- Results are cached in plugin storage (12 h) so playback start is not delayed.

Diagnostic endpoint: `GET /v1/ext/org.reelvault.cinemamode/preview?mediaFileId=…` (admin) shows what would be played.

</details>

Plugin ID: `org.reelvault.cinemamode`

[← All plugins](../../README.md) · [Installing plugins](https://reelvault.org/guide/plugins)
