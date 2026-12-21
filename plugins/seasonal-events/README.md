# Seasonal events

Holiday looks for the ReelVault web app. Needs a server and web app with seasonal event support.

- **Which events run** — each has a yearly date range (server time). Turn one off in the plugin's interface switches.
- **Previewing a look** — set **Seasonal event override** in the plugin settings to **Christmas** or **Halloween** to show that look all year regardless of its dates, or **None** to hide every look; **Automatic** follows the dates.
- **Falling snow and bats** — off by default; turn them on in the plugin settings.

## Adding an event

1. Create `events/<name>/` with an `event.json` and its images (`.svg`, `.png` or `.webp`).
2. List the file in `seasonalEventFiles` in `ui.json`.

`event.json` holds `id`, `name` (a string or a locale map), `from` and `to` (`MM-DD`, both included; `from` after `to` wraps over New Year) and `decorations`. `seasonalEventOverrideField` in `ui.json` names the `config.ts` select whose value controls which event runs: `auto` follows the dates, `none` hides every event, and any other value is the id of the event to show every day. To make a new event selectable there, add an option with its `id` to `eventOverride` in `config.ts`.

| Field                          | Meaning                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------- |
| `kind`                         | `image` or `particles` (falling, `page` only)                                     |
| `anchor`                       | `page`, `navbar`, `logo`, `hero`, `section-heading`, `card`, `sidebar`, `footer`  |
| `asset`                        | image path inside the plugin, starting with `./`                                  |
| `placement`                    | image only: `top`, `bottom`, `top-start`, `top-end`, `bottom-start`, `bottom-end` |
| `width`, `height`              | image only: size in CSS pixels (of one tile with `repeat`)                        |
| `offsetX`, `offsetY`, `repeat` | image only: shift in pixels, horizontal tiling                                    |
| `count`, `size`                | particles only: how many (1–80) and the largest edge in pixels                    |
| `setting`                      | name of a boolean in `config.ts`; the decoration shows only while it is on        |
