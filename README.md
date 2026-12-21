<div align="center">

<img src=".github/assets/banner.png" alt="ReelVault Plugins" width="1200">

# ReelVault Plugins

### Add only the features you want.

[![How to install](https://img.shields.io/badge/⬇_How_to_install-00E676?style=for-the-badge)](#install)
[![Write your own](https://img.shields.io/badge/🛠️_Write_your_own-00E676?style=for-the-badge)](https://github.com/ReelVault/plugin-template)

[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)

</div>

Plugins are small add-ons for [ReelVault](https://github.com/ReelVault/reelvault). Install one from the admin panel and it works right away.

## Pick what you need

| I want…                                          | Plugin                                                       |
| ------------------------------------------------ | ------------------------------------------------------------ |
| 🎬 Posters, descriptions and ratings             | [**TMDB**](plugins/tmdb/README.md) (recommended)             |
| ⭐ IMDb data                                     | [**OMDb**](plugins/omdb/README.md)                           |
| ⏭️ To skip intros, recaps and credits            | [**Community Markers**](plugins/community-markers/README.md) |
| 📽️ A "Watch trailer" button                      | [**Trailers**](plugins/trailers/README.md)                   |
| 🍿 Trailers before the movie, like at the cinema | [**Cinemamode**](plugins/cinemamode/README.md)               |
| 📥 My family to ask for titles                   | [**Media Requests**](plugins/media-requests/README.md)       |
| 🐞 My users to report problems                   | [**Bug Reports**](plugins/bug-reports/README.md)             |
| 🔔 Messages on Discord or Telegram               | [**Webhooks**](plugins/webhooks/README.md)                   |
| 📣 Every notification sent to my own service     | [**Notify Webhook**](plugins/notify-webhook/README.md)       |

## Install

1. Open **Admin → Plugins** in ReelVault.
2. Find the plugin in the catalog. If the catalog is missing, add it with the **Repositories** button.
3. Press **Install**, then open the plugin's settings.

> [!CAUTION]
> A plugin runs inside your server and can access it. Install only plugins you trust.

> [!NOTE]
> **Security model:** plugins are trusted in-process objects, not a sandbox. Author preflight checkers (such as the plugin template's `bun run check`) are lexical safety nets against common mistakes, not a security boundary; the server is authoritative for capabilities, permissions, hosts and quotas. Outbound `host.http.fetch` calls default to **60 requests per minute** when `quotas.httpRequestsPerMinute` is omitted.

<div align="center">

<img src="https://reelvault.org/screenshots/admin-plugins.png" alt="Installing plugins in the admin panel" width="850">

</div>

## For developers

To write a plugin, start from the [plugin template](https://github.com/ReelVault/plugin-template) and read the [plugin guide](https://reelvault.org/plugins/getting-started).

<details>
<summary><b>Commands and layout</b></summary>

| Folder            | What is inside                                                    |
| ----------------- | ----------------------------------------------------------------- |
| `plugins/<name>/` | One plugin: `plugin.json`, `index.ts`, `config.ts`, `src/`, `ui/` |
| `scripts/`        | Plugin checker, catalog builder and end-to-end tests              |
| `test-plugins/`   | Development fixtures, not in the catalog                          |

```bash
bun install
bun run check-plugin --dir plugins/<name>   # check one plugin
bun run test
bun run lint          # read-only; lint:fix applies Biome's fixes
bun run check-types
bun run deadcode
```

</details>

Contributions are welcome: see [CONTRIBUTING.md](https://github.com/ReelVault/.github/blob/main/CONTRIBUTING.md).

## License

GNU General Public License v3.0. See [LICENSE](LICENSE).
