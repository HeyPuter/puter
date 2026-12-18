---
title: puter.teams.setAppData()
description: Save the data your app keeps for a team.
platforms: [websites, apps, nodejs, workers]
---

Save the data your app keeps for a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be the team's owner or an admin, and the directory setting must be on in the [Teams dashboard](https://puter.com/#teams).

The call replaces the whole object. If two calls run at once, the later one stays. Every member of the team can read the object through your app, so leave out passwords and keys.

[`puter.teams.getAppData()`](/Teams/getAppData/) with `includeSetByOwner: true` tells whether the team's owner saved the object. When the owner saves the same object an admin saved, it counts as saved by the owner. When an admin saves the same object again, nothing changes.

## Syntax

```js
puter.teams.setAppData(uid, data)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `data` (Object) (required)

The object to save, up to 8 KB as JSON.

## Return value

A `Promise` that resolves to nothing once the data is saved.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty, or `data` is not an object. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `forbidden` | Called without an app, or with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, the user is not a member, or the directory setting is off. |
| `not_a_team_admin` | The user is a member of the team, but not its owner or an admin. |
| `too_large` | `data` is larger than 8 KB. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Connect a workspace to the team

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

            if (team.role === 'member') {
                puter.print('Ask your team owner or an admin to connect a workspace.');
                return;
            }

            await puter.teams.setAppData(team.uid, { workspaceId: 'ws-123' });
            puter.print('Connected.');
        })();
    </script>
</body>
</html>
```
