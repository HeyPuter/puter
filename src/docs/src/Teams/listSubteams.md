---
title: puter.teams.listSubteams()
description: Get the subteams of a team the user is in.
platforms: [websites, apps, nodejs, workers]
---

Get the subteams of a team that the current user is in. A subteam is a named group of a team's members, such as "Design" or "Support", made by the team owner or an admin.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be a member of the team, and the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams). Your app gets the subteams the user is in, or every subteam of the team when the user is the team owner or an admin. Only the user's own session gets `externalId` and can filter by it. To follow a team's subteams, poll [`puter.teams.listDirectory()`](/Teams/listDirectory/) with `ifVersion` and list them again when the version changes: every change to a subteam an app can see moves it.

## Syntax

```js
puter.teams.listSubteams(uid)
puter.teams.listSubteams(uid, options)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `options` (Object) (optional)

An object with the following optional properties:

| Option | Type | Description |
|--------|------|-------------|
| `name` | `String` | Only subteams with this name. Letter case is ignored, accents are not: `Équipe` matches `équipe`, not `equipe`. |
| `namePrefix` | `String` | Only subteams whose name starts with this, compared like `name`. Can't be passed with `name`. |
| `userUuid` | `String` | Only the subteams this account is in. Anyone but the team owner and admins can pass only their own `uuid`. |
| `limit` | `Number` | Maximum number of items to return in a single call, up to 200. The default is 50. |
| `cursor` | `String` | A pagination cursor from a previous call. Pass the `cursor` value returned by the previous page to fetch the next one. |
| `stream` | `Boolean` | If `true`, the method returns an async iterator of pages instead of a promise, for use with `for await ... of`. |
| `includeTotal` | `Boolean` | If `true`, the page includes `total`, the count of items across all pages. |

## Return value

A `Promise` that resolves to a page object `{ items, cursor, total }`. `items` is an array of [`TeamSubteam`](/Objects/teamsubteam/) objects, in the order the subteams were made. The page includes `cursor` if there are more pages to load, and `total` only when `includeTotal` is `true`.

With `stream: true`, the method returns an async iterator of page objects instead.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty, `name`, `namePrefix` or `userUuid` is not a non-empty string, both `name` and `namePrefix` are passed, or `options` contains `offset`, which is not supported (use `cursor` instead). |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `team_directory_closed` | Called from an app while the team's directory setting is off. |
| `not_a_team_admin` | `userUuid` is someone else's, and the user is not the team owner or an admin. |
| `not_a_team_member` | The team owner or an admin passed a `userUuid` that is not a member of the team. |
| `team_feature_unavailable` | Subteams can't be read right now, with `feature` set to `'subteams'`. Try again later. |
| `not_found` | The server has no subteams. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Show the user's subteams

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
            if (!team.directoryEnabled) {
                puter.print('The team has not opened its directory to apps.');
                return;
            }

            const { items: subteams } = await puter.teams.listSubteams(team.uid);
            if (subteams.length === 0) {
                puter.print('You are in no subteams.');
                return;
            }
            for (const { name, memberCount } of subteams) {
                puter.print(`${name} (${memberCount} members)<br>`, { escapeHTML: true });
            }
        })();
    </script>
</body>
</html>
```

### Find a subteam by name

```js
const { items: [team] } = await puter.teams.list();
const { items: [support] } = await puter.teams.listSubteams(team.uid, { name: 'support' });
if (support) {
    const { items: members } = await puter.teams.listSubteamMembers(team.uid, support.uid);
    console.log(members.map((m) => m.username));
}
```
