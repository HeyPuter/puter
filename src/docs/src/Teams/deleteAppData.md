---
title: puter.teams.deleteAppData()
description: Delete the data your app keeps for a team.
platforms: [websites, apps, nodejs, workers]
---

Delete the data your app keeps for a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be the team's owner or an admin, and the team owner must enable the directory setting in the [Teams dashboard](https://puter.com/#teams).

If your app keeps nothing for the team, the call resolves and nothing changes.

## Syntax

```js
puter.teams.deleteAppData(uid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

## Return value

A `Promise` that resolves to nothing once the data is deleted.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `forbidden` | Called without an app, or with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, the user is not a member, or the owner has not enabled the directory setting. |
| `not_a_team_admin` | The user is a member of the team, but not its owner or an admin. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Disconnect the workspace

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

            await puter.teams.deleteAppData(team.uid);
            puter.print('Disconnected.');
        })();
    </script>
</body>
</html>
```
