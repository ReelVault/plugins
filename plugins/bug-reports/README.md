# 🐞 Bug Reports

**Your users report problems from inside ReelVault, and you handle them in one place.**

## What you get

- A **Report a bug** button, also in the player.
- Reports for playback problems, wrong descriptions and interface glitches.
- An admin panel with statuses, severities and notes.

## Set it up

1. Open **Admin → Plugins**, install **Bug Reports** and open its settings.
2. Choose whether you want a notification for each new report, and save.

## Configuration

| Field                     | Default | What it does                            |
| ------------------------- | ------- | --------------------------------------- |
| `notifyAdminsOnReport`    | on      | Notify administrators about new reports |
| `maxActiveReportsPerUser` | `20`    | Open reports one user may have          |
| `retentionDays`           | `90`    | How long closed reports are kept        |

<details>
<summary><b>Technical details</b></summary>

### Features

- **Report form**: users submit a category, severity, description, page URL, and browser/OS details.
- **HTTP routes**:
  - `GET /reports`: list reports (users see their own; admins see all, with filters for status, category, severity and text).
  - `GET /reports/summary`: counts by status (open, in progress, resolved, …). Administrators only.
  - `GET /reports/item/:id`: one report.
  - `POST /reports`: create a report.
  - `PATCH /reports/:id`: update status, severity and admin notes (admin only).
  - `DELETE /reports/:id`: delete a report (author or admin).
- **Retention**: the scheduled job "Bug Reports cleanup" deletes closed, resolved or rejected reports after the configured retention window.
- **Admin notifications**: optional in-app notification on every new report.

### Frontend (`ui/` + `ui.json`)

The UI is declarative. The website renders the schemas with its own components (Dialog, Input, Select, Textarea, Table…), so it matches the rest of the app. The plugin ships no browser code, and schemas cannot run code. Data and changes go through the plugin's backend routes.

- `ui/schema-report.ts` → the "Report a bug" dialog (submission form). It is reachable from the floating button and from the player's footer; a report sent from the player records the media file being played (`mediaId`).
- `ui/schema-detail.ts` → the manage dialog: the reporter, page URL and device details, plus status, severity and notes (save via PATCH) and delete (DELETE, after a confirmation). The captured logs are stored with the report and returned by `GET /reports/item/:id`; the dialog shows them in a "Captured logs" section when present.
- `ui/schema-admin.ts` → the admin panel (stats, filters, report table, row actions).
- `ui.json` declares the surfaces with `schemaRef` (`./dist/ui/schema-*.json`) and the `root-floating-overlay` and `player-footer` slots that open the dialog.

Builder: `@reelvault/sdk/ui/schema` (`defineSchema`, `textField`, `table`, `button`, …). `bun run build-catalog` compiles `schema*.ts` to `dist/ui/schema-*.json` and packs it into the plugin archive.

</details>

Plugin ID: `org.reelvault.bug-reports`

[← All plugins](../../README.md) · [Installing plugins](https://reelvault.org/guide/plugins)
