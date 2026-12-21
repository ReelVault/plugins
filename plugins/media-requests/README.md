# 📥 Media Requests

**Your family and friends ask for movies and shows, and you approve them.**

## What you get

- A Discover page with trending, popular and upcoming titles, plus search.
- Request, approve or reject in a few clicks.
- A notification when a requested title arrives in your library.

## Set it up

1. Install a metadata provider that supports discovery, such as [TMDB](../tmdb/README.md).
2. Open **Admin → Plugins**, install **Media Requests** and open its settings.
3. Choose your limits and save.

> [!NOTE]
> This plugin tracks requests. It does not download anything.

## Configuration

| Field                      | Default | What it does                                  |
| -------------------------- | ------- | --------------------------------------------- |
| `autoApprove`              | off     | Approve new requests without an administrator |
| `notifyOnAvailable`        | on      | Tell the user when the title arrives          |
| `maxActiveRequestsPerUser` | `10`    | Open requests one user may have               |
| `showDashboardSection`     | on      | Show approved requests on the home page       |

<details>
<summary><b>Technical details</b></summary>

### Features

- **Discover**: carousels for _Trending_, _Popular movies_, _Popular series_,
  _Upcoming movies_, _Top rated_ and genre filters. Data comes from installed
  metadata providers (e.g. TMDB) through the `providerAccess` capability. The
  plugin needs no API key of its own.
- **Search**: movies and series with poster and rating hints; filtered empty
  results offer a clear-search action.
- **Details**: overview, cast, seasons, ratings, release status and
  recommendations, plus a clear availability badge (`Available` / `Pending` /
  `Approved` / `Rejected` / `Unavailable`).
- **Requests**: a user requests a title that is not in the library; an admin
  approves or rejects it.
- **Automatic availability detection (auto-fulfillment)**:
  - listens for the `media.file.ready` event;
  - matches on external id (provider) or title + year;
  - flips the status to `available` and sends the user an in-app notification;
  - the UI refreshes over realtime (`requests.changed`).
- **Scheduled job**: "Media requests sync" periodically reconciles requests with the library.

### HTTP routes

All paths are relative to `/v1/ext/org.reelvault.requests`:

| Method   | Path                | Access  | Description                                                                    |
| -------- | ------------------- | ------- | ------------------------------------------------------------------------------ |
| `GET`    | `/providers`        | `user`  | List metadata providers.                                                       |
| `GET`    | `/discover`         | `user`  | Discovery feed (`category`, `mediaType`, `page`, `window`, `genreId`, `year`). |
| `GET`    | `/search`           | `user`  | Search (`query`, `mediaType`).                                                 |
| `GET`    | `/genres`           | `user`  | Genres (`mediaType`).                                                          |
| `GET`    | `/details`          | `user`  | Details (`providerId`, `externalId`, `mediaType`).                             |
| `GET`    | `/seasons`          | `user`  | One season with its episodes (`providerId`, `externalId`, `seasonNumber`).     |
| `GET`    | `/genre-tiles`      | `user`  | Genres with a sample backdrop (`mediaType`, `providerId`).                     |
| `GET`    | `/requests`         | `user`  | List requests (filter by `status`, `mediaType` and `scope`).                   |
| `GET`    | `/requests/summary` | `user`  | Request counts (`scope=me`; `scope=all` for admins).                           |
| `GET`    | `/coming-soon`      | `user`  | Approved / in-progress requests for the dashboard section.                     |
| `POST`   | `/requests`         | `user`  | New request (`title`, `mediaType`, `providerId`, `externalId`, …).             |
| `PATCH`  | `/requests/:id`     | `admin` | Change a request's status.                                                     |
| `DELETE` | `/requests/:id`     | `user`  | Delete / cancel a request.                                                     |

### Capabilities

- `capabilities`: `httpRoute`, `storage`, `jobs`, `eventHandler`, `notification`, `providerAccess`, `mediaRead`, `metadataRead`

</details>

Plugin ID: `org.reelvault.requests`

[← All plugins](../../README.md) · [Installing plugins](https://reelvault.org/guide/plugins)
