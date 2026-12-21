---
title: puter.teams.deleteAppConfig()
description: Delete your app's config for a team.
platforms: [websites, apps, nodejs, workers]
---

Delete your app's config for a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be the team's owner or an admin, and the directory setting must be on in the [Teams dashboard](https://puter.com/#teams).

If your app has no config for the team, the call resolves and nothing changes. See [How app config works](/Teams/getAppConfig/#how-app-config-works) for the rules.

## Syntax

```js
puter.teams.deleteAppConfig(uid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

## Return value

A `Promise` that resolves to nothing once the config is deleted.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `forbidden` | Called without an app. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `team_directory_closed` | Called from an app while the team's directory setting is off. |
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
            const { items: [team] } = await puter.teams.list();
            if (!team) {
                puter.print('You are not on a team.');
                return;
            }

            await puter.teams.deleteAppConfig(team.uid);
            puter.print('Disconnected.');
        })();
    </script>
</body>
</html>
```
