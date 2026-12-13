# 🔔 Webhooks

**Get a message on Discord or Telegram when something happens on your server.**

## What you get

- A message when new media is ready.
- Optional messages when playback starts or stops.
- A delivery log and a test button.

## Set it up

1. Open **Admin → Plugins**, install **Webhooks** and open its settings.
2. **Discord:** paste your channel's webhook URL. **Telegram:** paste your bot token and chat ID. You can also use any JSON endpoint.
3. Save, then send a test notification from the plugin's admin page.

<details>
<summary><b>All settings</b></summary>

### Configuration (`config.ts`)

- `discordWebhookUrl` (secret), `discordEnabled`
- `telegramBotToken` (secret), `telegramChatId`, `telegramEnabled`
- `genericWebhookUrl` (secret), `genericEnabled`
- `serverPublicUrl`: link appended to notifications
- `onMediaReady`, `onPlaybackStarted`, `onPlaybackStopped`

</details>

<details>
<summary><b>Technical details</b></summary>

### Features

- **Discord**: channel webhook (`content` payload with title and details).
- **Telegram**: bot API `sendMessage` (`telegramBotToken` + `telegramChatId`).
- **Generic JSON**: POST with `{ source, event, title, details, timestamp, server }`.
- **Events**: `media.ready` (new media), `playback.started`, `playback.stopped`.
- **Delivery log**: the last 100 attempts in plugin storage, with HTTP status and error.
- **Test**: manually send a test notification to every enabled target.

### HTTP routes (admin)

- `GET /status`: configuration (no secrets) and stats.
- `GET /history`: delivery log.
- `POST /test`: send a test notification.
- `POST /clear-history`: clear the log.

### Frontend (`ui/` + `ui.json`)

The admin panel is a **declarative schema** (`ui/schema-admin.ts` → `dist/ui/schema-admin.json`, referenced by `schemaRef` in `ui.json`). The website renders it with its own components and calls the plugin's HTTP routes. There is no custom browser bundle and no iframe.

</details>

Plugin ID: `org.reelvault.webhooks`

[← All plugins](../../README.md) · [Installing plugins](https://reelvault.org/guide/plugins)
