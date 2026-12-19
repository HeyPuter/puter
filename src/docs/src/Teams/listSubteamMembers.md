---
title: puter.teams.listSubteamMembers()
description: Get the members of a subteam.
platforms: [websites, apps, nodejs, workers]
---

Get the members of a subteam.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be a member of the team, and the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams). The user can list the members of a subteam they are in; the team owner and admins can list those of any subteam. Like [`puter.teams.listDirectory()`](/Teams/listDirectory/), the list your app gets leaves out suspended accounts and accounts that haven't set their password yet. Called from the user's own session, the team owner and admins get every member, with `disabled` and `passwordPending`.

## Syntax

```js
puter.teams.listSubteamMembers(uid, subteamUid)
puter.teams.listSubteamMembers(uid, subteamUid, options)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `subteamUid` (String) (required)

The subteam's `uid`, from [`puter.teams.listSubteams()`](/Teams/listSubteams/).

#### `options` (Object) (optional)

An object with the following optional properties:

| Option | Type | Description |
|--------|------|-------------|
| `limit` | `Number` | Maximum number of items to return in a single call, up to 200. The default is 100. |
| `cursor` | `String` | A pagination cursor from a previous call. Pass the `cursor` value returned by the previous page to fetch the next one. |
| `stream` | `Boolean` | If `true`, the method returns an async iterator of pages instead of a promise, for use with `for await ... of`. |
| `includeTotal` | `Boolean` | If `true`, the result includes a `total` count of every item across all pages. |

## Return value

A `Promise` that resolves to either:

- An array of [`TeamSubteamMember`](/Objects/teamsubteammember/) objects, or
- A page object `{ items, cursor, total }` when using `cursor` or `includeTotal` in `options`. `items` is an array of [`TeamSubteamMember`](/Objects/teamsubteammember/) objects, `cursor` is present only when there are more pages, and `total` is present only when `includeTotal` is `true`.

With `stream: true`, the method returns an async iterator of page objects instead.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `subteamUid` is empty or is not valid, or `options` contains `offset`, which is not supported (use `cursor` instead). |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `forbidden` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, the user is not a member, or the directory setting is off. |
| `subteam_not_found` | The subteam does not exist, belongs to another team, or the user is not in it. The code is the same in each case. |
| `subteams_unavailable` | Subteams can't be read right now. Try again later. |
| `not_found` | The server has no subteams. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### List the people in each of the user's subteams

```html
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            const [team] = await puter.teams.list();
            if (!team?.directoryEnabled) {
                puter.print('No team directory to read.');
                return;
            }

            for (const subteam of await puter.teams.listSubteams(team.uid)) {
                const members = await puter.teams.listSubteamMembers(team.uid, subteam.uid);
                const names = members.map((m) => m.username).join(', ');
                puter.print(`${subteam.name}: ${names}<br>`, { escapeHTML: true });
            }
        })();
    </script>
</body>
</html>
```
