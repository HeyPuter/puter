---
title: Activity log
description: REST routes to read, download and hold a team's activity log, and to set its retention and export.
platforms: [websites, apps, nodejs, workers]
---

A team's activity log records what its accounts do and what is done to them, for the team's owner and admins. For who may call each route and for the shared conventions, see the [Team administration API](/Teams/administration/).

<div class="info">The Teams API is in beta. Routes, fields and limits may change between releases.</div>

The routes here are for the owner and admins. Reads also work with a full-access token, and changes need a session. Any member can read their own records, see [Your own records](#your-own-records). After the team is deleted, only the owner can still read and manage its log.

## Categories

| `category` | Records |
| -- | -- |
| `team` | Changes to the team: accounts created, disabled, restored and deleted, role and policy changes, SCIM keys, and changes to the log itself. |
| `auth` | Sign-ins, password changes, 2FA changes, and access tokens made and revoked. |
| `file` | Files and folders opened, created, changed, deleted, renamed, moved and copied. |
| `share` | Shares granted, changed and withdrawn. |
| `app` | Apps opened, and what allowed apps report. |
| `usage` | Accounts nearing or reaching their usage limit. |

Teams where neither the owner nor a seat is on a paid plan or has a confirmed corporate address record the `team` category only. Repeated opens, or repeated saves, of one file by the same account through the same app are recorded once in ten minutes.

## Read the log

`GET /teams/:uid/activity`, newest first.

| Query | Meaning |
| -- | -- |
| `category` | One of the categories above. |
| `action` | One action, such as `file.opened`. |
| `app` | An app uid. |
| `username` | What that account did, or what was done to it. |
| `targetId` | What it was done to. |
| `since`, `until` | Epoch milliseconds, `since` inclusive and `until` exclusive. |
| `held` | `true` for records on hold, `false` for the rest. |
| `limit`, `cursor`, `includeTotal` | Paging. `limit` takes up to 200 and defaults to 50. |

```sh
curl "https://api.puter.com/teams/$TEAM/activity?category=auth&since=1766000000000" \
  -H "Authorization: Bearer $PUTER_TOKEN"
```

```json
{
  "items": [
    {
      "id": "…", "ref": "…", "createdAt": 1766000001000,
      "category": "auth", "action": "auth.signed_in", "source": "platform",
      "username": "alice", "targetUsername": null, "target": null, "app": null,
      "ip": "203.0.113.7", "userAgent": "…", "details": null, "held": false
    }
  ],
  "cursor": "…"
}
```

`source` is `platform`, `app` or `import`. Changes made by an identity provider show as "Directory sync". The `puter.teams` method is `listActivity()`.

## Your own records

`GET /teams/:uid/activity/me` lists the records of the `team` and `auth` categories where the caller is the account that acted or the account acted on. Any member can read it. It takes `limit`, `cursor` and `includeTotal`, and answers in the same shape without `ref` and `held`, so these records can't be held from here. The `puter.teams` method is `listOwnActivity()`.

## Download

`GET /teams/:uid/activity/export?format=csv` or `format=json` takes `category`, `action`, `app`, `username`, `targetId`, `since`, `until` and `cursor`, and streams the records as a file, up to 50,000 per request. A download counts as a read and is also limited to 10 a minute. The CSV has a `held` column.

## Holds

A record on hold is never deleted by the retention purge, until the hold is released. Check `holdsAvailable` in the [settings](#settings) first. When it is `false`, these routes answer `503` `team_feature_unavailable` with `feature` set to `activityHolds`.

`POST /teams/:uid/activity/holds` and `POST /teams/:uid/activity/holds/release` take one of:

| Body | Records |
| -- | -- |
| `{ "refs": [...] }` | The records with these `ref`s, up to 1,000. |
| `{ "filter": { ... } }` | The records matching the filter. It takes at least one of `category`, `action`, `app`, `username`, `targetId`, `since` and `until`. |
| `{ "all": true }` | Every record. |

A hold answers `{ "held": 12 }` with the number of records newly held. A release answers `{ "released": 12, "pastRetention": 3 }`, where `pastRetention` is how many of them are past their retention period and can now be deleted. A standing hold prevents that.

A call by `filter` or `all` handles up to 20,000 records, oldest first. If the answer has a `cursor`, send the same body with it to carry on, until an answer has none. The last call can change no records. A cursor only works for the call that returned it. A filter with another field or an empty value is a `400` `bad_request`, so a misspelt field can't widen a hold to the whole log. Holds and releases are limited to 60 a minute. The `puter.teams` methods are `placeActivityHold()` and `releaseActivityHold()`.

## Settings

`GET /teams/:uid/activity/settings` and `PATCH /teams/:uid/activity/settings`. Send only the fields to change. The `puter.teams` methods are `getActivitySettings()` and `updateActivitySettings()`.

```json
{
  "recordsActivity": true, "retentionDays": 180,
  "holdsAvailable": true, "standingHold": false, "standingHoldSince": null,
  "exportAvailable": true,
  "export": { "mode": "none", "categories": null, "sentinel": null, "webhook": null, "hasSecret": false, "hasToken": false, "status": null }
}
```

| `PATCH` field | Meaning |
| -- | -- |
| `retentionDays` | Whole days to keep records, 30 to 3650. The default is 180. |
| `standingHold` | `true` keeps every record and pauses the purge. Turning it off answers `pastRetention`, the number of records that are past their retention period. Records held one by one stay held. |
| `export` | Where to send records, see below. |

### Export to a SIEM

Records can be sent to a webhook or to Microsoft Sentinel, in the order they were written and at least once. Deduplicate on `EventId`. Check `exportAvailable` in the settings first. Export needs the owner or an account in the team to be on a paid plan or have a confirmed corporate address.

| `export` field | Meaning |
| -- | -- |
| `mode` | `none`, `webhook` or `sentinel`. |
| `categories` | A list of categories to send, or leave out for all. |
| `webhook` | `{ "url": "https://…" }` for `webhook`. |
| `token` | Optional bearer token for the webhook, sent as `Authorization: Bearer`. `null` removes it. |
| `sentinel` | `{ tenantId, clientId, endpoint, dcrId, stream }` for `sentinel`. |
| `secret` | The Sentinel client secret, or the webhook's signing secret. Required when you turn export on or change the destination, otherwise `400` `audit_export_secret_required`. An unchanged destination keeps its secret. Never returned. |

A webhook gets `POST {"source":"puter","events":[...]}` with the headers `X-Puter-Timestamp` (Unix seconds) and `X-Puter-Signature`, which is `sha256=` followed by the hex HMAC-SHA256 of `<timestamp>.<raw body>` with the secret. Any 2xx answer within 10 seconds accepts the batch. A failed batch is retried with growing delays.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

const isFromPuter = (headers, rawBody, secret) => {
    const timestamp = headers['x-puter-timestamp'];
    const expected = `sha256=${createHmac('sha256', secret)
        .update(`${timestamp}.`)
        .update(rawBody)
        .digest('hex')}`;
    const given = Buffer.from(headers['x-puter-signature'] ?? '');
    return (
        Math.abs(Date.now() / 1000 - Number(timestamp)) < 300 &&
        given.length === expected.length &&
        timingSafeEqual(given, Buffer.from(expected))
    );
};
```

Each record has `TimeGenerated`, `EventId`, `TeamId`, `Category`, `Action`, `Source`, `ActorName`, `TargetUser`, `TargetType`, `TargetId`, `TargetName`, `AppId`, `AppName`, `SourceIp`, `UserAgent` and `Details`.

`POST /teams/:uid/activity/settings/test` sends one test record to the configured destination and answers `{ "success": true, "error": null }`, or `success: false` with the destination's error. It is limited to 10 a minute. The `puter.teams` method is `testActivityExport()`.

### Errors

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | A filter, a query value or a setting isn't valid. |
| 400 | `audit_export_not_configured` | A test was requested before export was set up. |
| 403 | `not_a_team_admin` | The caller is not the owner or an admin. |
| 400 | `audit_export_secret_required` | A new destination was sent without a `secret`. |
| 403 | `team_plan_required` | Export needs a paid or corporate plan in the team. `feature` is `activityExport`. |
| 404 | `team_not_found` | The team doesn't exist or the caller isn't on it. |
| 503 | `team_feature_unavailable` | Holds or export aren't available. `feature` is `activityHolds` or `activityExport`. |
