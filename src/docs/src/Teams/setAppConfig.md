---
title: puter.teams.setAppConfig()
description: Save your app's config for a team.
platforms: [websites, apps, nodejs, workers]
---

Save your app's config for a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be the team's owner or an admin, and the directory setting must be on in the [Teams dashboard](https://puter.com/#teams).

The call replaces the whole object. Every member of the team can read it through your app, so leave out passwords and keys. When the owner saves the same object an admin saved, it counts as saved by the owner, which is how the owner confirms it. See [How app config works](/Teams/getAppConfig/#how-app-config-works) for the rules.

## Syntax

```js
puter.teams.setAppConfig(uid, config)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `config` (Object) (required)

The object to save, a plain JSON object of up to 8 KB. A `Map`, `Set`, `Date`, or class instance is refused.

## Return value

A `Promise` that resolves to an object with these fields once the config is saved:

| Field | Type | Description |
| -- | -- | -- |
| `config` | `Object` | The config now stored. |
| `setByOwner` | `Boolean` | `true` if the team's current owner saved it. |

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty, or `config` is not a plain object. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `forbidden` | Called without an app. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `team_directory_closed` | Called from an app while the team's directory setting is off. |
| `not_a_team_admin` | The user is a member of the team, but not its owner or an admin. |
| `too_large` | `config` is larger than 8 KB. |
| `insufficient_funds` | The user has no usage credit left. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Save the team's workspace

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

            const { setByOwner } = await puter.teams.setAppConfig(team.uid, { workspaceId: 'ws-1' });
            puter.print(setByOwner ? 'Saved for the whole team.' : 'Saved. Your team owner can confirm it.');
        })();
    </script>
</body>
</html>
```
