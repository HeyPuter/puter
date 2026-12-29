---
title: puter.teams.listSubteamMembers()
description: Get the members of a subteam.
platforms: [websites, apps, nodejs, workers]
---

Get the members of a subteam.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be a member of the team, and the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams). The user can list the members of a subteam they are in; the team owner and admins can list those of any subteam. Like [`puter.teams.listDirectory()`](/Teams/listDirectory/), the list your app gets leaves out suspended accounts and accounts that haven't set their password yet. Called from the user's own session, the team owner and admins get every member, with `disabled`, `passwordPending`, `name` and `email`.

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
| `includeTotal` | `Boolean` | If `true`, the page includes `total`, the count of items across all pages. |

## Return value

A `Promise` that resolves to a page object `{ items, cursor, total }`. `items` is an array of [`TeamSubteamMember`](/Objects/teamsubteammember/) objects. The page includes `cursor` if there are more pages to load, and `total` only when `includeTotal` is `true`.

With `stream: true`, the method returns an async iterator of page objects instead.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `subteamUid` is empty or is not valid, or `options` contains `offset`, which is not supported (use `cursor` instead). |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `team_directory_closed` | Called from an app while the team's directory setting is off. |
| `subteam_not_found` | The subteam does not exist, belongs to another team, or the user is not in it. The code is the same in each case. |
| `team_feature_unavailable` | Subteams can't be read right now, with `feature` set to `'subteams'`. Try again later. |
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
            const { items: [team] } = await puter.teams.list();
            if (!team?.directoryEnabled) {
                puter.print('No team directory to read.');
                return;
            }

            const { items: subteams } = await puter.teams.listSubteams(team.uid);
            for (const subteam of subteams) {
                const { items: members } = await puter.teams.listSubteamMembers(team.uid, subteam.uid);
                const names = members.map((m) => m.username).join(', ');
                puter.print(`${subteam.name}: ${names}<br>`, { escapeHTML: true });
            }
        })();
    </script>
</body>
</html>
```
