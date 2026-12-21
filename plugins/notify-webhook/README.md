# 📣 Notify Webhook

**Sends every ReelVault notification to your own service.**

## What you get

- Forward new episodes, requests and plugin alerts anywhere that accepts JSON.

## Set it up

1. Get the address of an endpoint that accepts JSON `POST` requests.
2. Open **Admin → Plugins**, install **Notify Webhook** and open its settings.
3. Paste it into **Webhook URL**. Add an **Authorization header** if your service needs one.
4. Choose what to send, then save.

## Configuration

| Field                 | Default | What it does                                                          |
| --------------------- | ------- | --------------------------------------------------------------------- |
| `webhookUrl`          | empty   | The endpoint. Matching notifications are `POST`ed as JSON to this URL |
| `authorizationHeader` | empty   | Sent as the `Authorization` header, if set                            |
| `notifyNewEpisodes`   | on      | Send new-episode notifications                                        |
| `notifySystem`        | on      | Send everything else: system and plugin notifications                 |

If an endpoint does not answer within 10 seconds, ReelVault skips it and logs a warning; other notification channels are still delivered.

> [!NOTE]
> **Owner decision 2026-12-19:** built-in ntfy and Discord notification channels are deferred to 1.8; native push notifications stay opt-in. Until then, [Webhooks](../webhooks/README.md) covers Discord and Telegram, and this plugin can forward notifications to any JSON endpoint, including an ntfy topic URL.

Plugin ID: `org.reelvault.notify-webhook`

[← All plugins](../../README.md) · [Installing plugins](https://reelvault.org/guide/plugins)
