---
title: puter.teams.getDirectoryEntry()
description: Get one member of a team.
platforms: [websites, apps, nodejs, workers]
---

Get one member of a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be a member of the team, and the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams).

Use it to check that someone is still on a team, and what they are in it, without reading the whole list.

## Syntax

```js
puter.teams.getDirectoryEntry(uid, userUuid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `userUuid` (String) (required)

The person's `uuid`, from [`puter.teams.listDirectory()`](/Teams/listDirectory/) or from [`puter.auth.getUser()`](/Auth/getUser/) for the current user.

## Return value

A `Promise` that resolves to a [`TeamDirectoryEntry`](/Objects/teamdirectoryentry/) object. A change usually shows within seconds. A new role or a removed member can take up to a minute, and a suspended account up to 15 minutes.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `userUuid` is empty or is not valid. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `team_directory_closed` | Called from an app while the team's directory setting is off. |
| `not_a_team_member` | The person is not an active member of the team. The code is the same for a person who left, a suspended account, an account that still has to set its password, and a `userUuid` that belongs to nobody. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Check many people regularly

Each person is one call, and all team reads share a limit of 600 per minute for each user of your app. Spread the calls over the interval instead of sending them all at once. See [Rate Limits & Quotas](/rate-limits-and-quotas/).

Remove a person from your app only on `not_a_team_member`. The codes `team_directory_closed` and `team_not_found` are about the whole team, and mean that its directory setting was turned off or that the current user left it. After `too_many_requests` or a server error, keep everyone and try again later.

## Examples

### Check the current user's role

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

            const { uuid } = await puter.auth.getUser();
            const { username, role } = await puter.teams.getDirectoryEntry(team.uid, uuid);
            puter.print(`${username} is the team's ${role}`, { escapeHTML: true });
        })();
    </script>
</body>
</html>
```
