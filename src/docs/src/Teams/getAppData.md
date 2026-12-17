---
title: puter.teams.getAppData()
description: Get the data your app keeps for a team.
platforms: [websites, apps, nodejs, workers]
---

Get the data your app keeps for a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be a member of the team, and the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams).

An app can keep one small object for each team, such as which workspace in your app belongs to the team. Every member's copy of your app can read it, and no other app can.

## Syntax

```js
puter.teams.getAppData(uid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

## Return value

A `Promise` that resolves to the object last saved with [`puter.teams.setAppData()`](/Teams/setAppData/), or `null` if there is none.

The team's owner and admins can save anything in this object, so treat it as untrusted input.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `forbidden` | Called without an app, or with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, the user is not a member, or the directory setting is off. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Open the team's workspace

```html
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            const [team] = await puter.teams.list();
            if (!team) {
                puter.print('You are not on a team.');
                return;
            }

            const data = await puter.teams.getAppData(team.uid);
            if (data) {
                puter.print(`Your team uses workspace ${data.workspaceId}.`, { escapeHTML: true });
            } else {
                puter.print('Ask your team owner or an admin to connect a workspace.');
            }
        })();
    </script>
</body>
</html>
```
