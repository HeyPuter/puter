---
title: puter.teams.getDirectoryEntry()
description: Get one member of a team.
platforms: [websites, apps, nodejs, workers]
---

Get one member of a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be a member of the team, and the team owner must enable the directory setting in the [Teams dashboard](https://puter.com/#teams).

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

A `Promise` that resolves to a [`TeamDirectoryEntry`](/Objects/teamdirectoryentry/) object. A change to the team usually shows within seconds, and can take up to a minute.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `userUuid` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `forbidden` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, the user is not a member, or the owner has not enabled the directory setting. |
| `not_a_team_member` | The person is not an active member of the team. The code is the same for a person who left, a suspended account, an account that still has to set its password, and a `userUuid` that belongs to nobody. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Check the current user's role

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

            const { uuid } = await puter.auth.getUser();
            const { username, role } = await puter.teams.getDirectoryEntry(team.uid, uuid);
            puter.print(`${username} is the team's ${role}`);
        })();
    </script>
</body>
</html>
```
