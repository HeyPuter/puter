---
title: puter.teams.getSubteam()
description: Get one subteam of a team.
platforms: [websites, apps, nodejs, workers]
---

Get one subteam of a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be a member of the team, and the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams). The user gets a subteam they are in; the team owner and admins can get any subteam of the team.

## Syntax

```js
puter.teams.getSubteam(uid, subteamUid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `subteamUid` (String) (required)

The subteam's `uid`, from [`puter.teams.listSubteams()`](/Teams/listSubteams/).

## Return value

A `Promise` that resolves to a [`TeamSubteam`](/Objects/teamsubteam/) object. Its `version` goes up whenever the subteam or its members change, so comparing it with a stored copy tells whether to read the members again.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `subteamUid` is empty or is not valid. |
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

### Check whether a stored subteam changed

```js
async function refresh(teamUid, stored) {
    try {
        const subteam = await puter.teams.getSubteam(teamUid, stored.uid);
        if (subteam.version === stored.version) return stored;
        const { items: members } = await puter.teams.listSubteamMembers(teamUid, subteam.uid);
        return { ...subteam, members };
    } catch (error) {
        // Deleted, or the user left it.
        if (error.code === 'subteam_not_found') return null;
        throw error;
    }
}
```
