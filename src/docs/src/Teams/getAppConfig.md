---
title: puter.teams.getAppConfig()
description: Get your app's config for a team, and whether the team's owner saved it.
platforms: [websites, apps, nodejs, workers]
---

Get your app's config for a team, and whether the team's owner saved it.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

App config is a small object your app keeps for a whole team, so every member's copy of your app starts with the same settings. Use it for things like which workspace or server in your app the team uses, a default project, or choices the owner made for everyone. It isn't for a user's own data, secrets, or anything large. Keep those in your app's own storage, such as [`puter.kv`](/KV/).

The current user must be a member of the team, and the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams). See [How app config works](#how-app-config-works) for the rules.

## Syntax

```js
puter.teams.getAppConfig(uid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

## Return value

A `Promise` that resolves to an object with these fields:

| Field | Type | Description |
| -- | -- | -- |
| `config` | `Object \| null` | The object last saved with [`puter.teams.setAppConfig()`](/Teams/setAppConfig/), or `null` if there is none. |
| `setByOwner` | `Boolean` | `true` if the team's current owner saved `config`. `false` when there is no config or someone else saved it. |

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
| `insufficient_funds` | The user has no usage credit left. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## How app config works

- **One per team and app.** Each team has one config for your app. No other app can read it, and your app can't read another app's.
- **Who reads and saves.** Any member's copy of your app can read it. Only the team's owner or an admin can save or delete it, with [`puter.teams.setAppConfig()`](/Teams/setAppConfig/) and [`puter.teams.deleteAppConfig()`](/Teams/deleteAppConfig/).
- **A JSON object of up to 8 KB.** A save replaces the whole object. If two saves run at once, the later one stays.
- **Every member can read it.** Leave out passwords, keys and anything private to one user.
- **Each call is charged to the user who makes it**, at the price of a key-value read or write, and counts toward per-user rate limits. See [Rate Limits & Quotas](/rate-limits-and-quotas/#teams) for the numbers.
- **`setByOwner`.** The owner and admins can save anything in the config with your app's token, not only what your app's pages send, so treat it as untrusted input. `setByOwner` is `true` only when the team's current owner saved the object now stored. When the owner saves the same object an admin saved, it counts as saved by the owner. When an admin saves the same object again, nothing changes. Check `setByOwner` before you act on a value only the owner should choose, such as which workspace the team's data goes to, and ask the owner to confirm the value when it's `false`.
- **Changes reach other regions within about a minute.** For up to a minute after a save or a delete, a member elsewhere can get the previous config, with the `setByOwner` that went with it.

## Examples

### Open the workspace the owner chose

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

            const { config, setByOwner } = await puter.teams.getAppConfig(team.uid);
            if (config && setByOwner) {
                puter.print(`Your team uses workspace ${config.workspaceId}.`, { escapeHTML: true });
            } else if (config) {
                puter.print('Ask your team owner to confirm this workspace.');
            } else {
                puter.print('Ask your team owner to choose a workspace.');
            }
        })();
    </script>
</body>
</html>
```
