---
title: puter.teams.get()
description: Get one team the user is on.
platforms: [websites, apps]
---

Get one team the user is on.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

Any member of the team can call it. An app can call it once the team's directory is open to apps, or when your app is allowed to manage teams and the team owner lets apps manage the team. See [Manage members from an app](/Teams/appManagement/).

## Syntax

```js
puter.teams.get(uid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

## Return value

A `Promise` that resolves to a [`Team`](/Objects/team/) object. For the team owner and admins it also has `seats`, the team's account counts, and `appsManageEnabled`.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `team_directory_closed` | Called from an app while the team's directory is closed to apps, and the app can't manage the team. |
| `app_management_disabled` | Called from an app that can manage teams, by the team owner or an admin, but the owner hasn't let apps manage the team. |
| `app_management_consent_required` | Called from an app that needs the owner's or an admin's consent for this team first. See [Manage members from an app](/Teams/appManagement/). |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Show how many accounts the team has

```js
const { items: [team] } = await puter.teams.list();
const { name, seats } = await puter.teams.get(team.uid);

if (seats) {
    puter.print(`${name}: ${seats.used} of ${seats.unlimited ? 'unlimited' : seats.limit} accounts`);
}
```
