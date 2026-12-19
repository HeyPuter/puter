---
title: puter.teams.get()
description: Get one team the user is on.
platforms: [websites, apps]
---

Get one team the user is on.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

To call it from an app, your app must be allowed to manage teams and the team owner must let apps manage the team. See [Manage members from an app](/Teams/appManagement/).

## Syntax

```js
puter.teams.get(uid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

## Return value

A `Promise` that resolves to a [`Team`](/Objects/team/) object. For the team owner and admins it also has `seats`, the team's account counts.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `forbidden` | Called from an app that can't manage teams, from a worker, with an access token, for a team the user isn't on, or, from an app, by a user who is neither the team's owner nor an admin. See [Manage members from an app](/Teams/appManagement/). |
| `app_management_disabled` | The user is the team owner or an admin, but the owner hasn't let apps manage the team. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Show how many accounts the team has

```js
const [team] = await puter.teams.list();
const { name, seats } = await puter.teams.get(team.uid);

if (seats) {
    puter.print(`${name}: ${seats.used} of ${seats.limit} accounts`);
}
```
