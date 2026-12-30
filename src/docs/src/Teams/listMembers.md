---
title: puter.teams.listMembers()
description: List the accounts of a team, with their role and state, for the team owner and admins.
platforms: [websites, apps, nodejs, workers]
---

List the accounts of a team, with their role and state, for the team owner and admins.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

Only the team owner and admins can call it. From an app, the app must be allowed to manage teams and the team owner must let apps manage the team. See [Manage members from an app](/Teams/appManagement/). To show a team's members to anyone on the team, use [`puter.teams.listDirectory()`](/Teams/listDirectory/).

## Syntax

```js
puter.teams.listMembers(uid)
puter.teams.listMembers(uid, options)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `options` (Object) (optional)

An object with the following optional properties:

| Option | Type | Description |
|--------|------|-------------|
| `limit` | `Number` | Most accounts in the page. Defaults to 50, up to 200. |
| `search` | `String` | Keep only the usernames that contain this text. In the person's own session on Puter, names and emails are searched too. |
| `cursor` | `String` | The `cursor` of the previous page, to get the next one. |
| `stream` | `Boolean` | If `true`, the method returns an async iterator of pages instead of a promise, for use with `for await ... of`. |
| `includeTotal` | `Boolean` | If `true`, the page includes `total`, the count of accounts across all pages. |

## Return value

A `Promise` that resolves to a page object `{ items, cursor, total }`. `items` is an array of [`TeamMember`](/Objects/teammember/) objects. The page includes `cursor` if there are more pages to load, and `total` only when `includeTotal` is `true`.

With `stream: true`, the method returns an async iterator of page objects instead.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty, or `options` contains `offset`, which is not supported. Use `cursor` instead. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `forbidden` | Called from an app that can't manage teams. See [Manage members from an app](/Teams/appManagement/). |
| `not_a_team_admin` | The user is a member of the team, but not its owner or an admin. |
| `app_management_disabled` | Called from an app that can manage teams, but the owner hasn't let apps manage the team. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### List the team's disabled accounts

```js
const { items: [team] } = await puter.teams.list();

for await (const page of puter.teams.listMembers(team.uid, { stream: true })) {
    for (const member of page.items) {
        if (member.disabled) puter.print(`${member.username}<br>`);
    }
}
```
