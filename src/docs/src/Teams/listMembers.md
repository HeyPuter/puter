---
title: puter.teams.listMembers()
description: List the members of a team, with what the user may see about each.
platforms: [websites, apps, nodejs, workers]
---

List the members of a team, with what the user may see about each.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

From an app that is allowed to manage teams, on a team whose owner lets apps manage it, the owner and admins get what they would see in the Teams dashboard. See [Manage members from an app](/Teams/appManagement/). From any other app, the team owner or an admin must enable the directory setting, and you get only the usernames of active accounts. To show a team's members in any app, use [`puter.teams.listDirectory()`](/Teams/listDirectory/).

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
| `limit` | `Number` | Maximum number of items to return in a single call. |
| `search` | `String` | Keep only the usernames that contain this text. |
| `cursor` | `String` | A pagination cursor from a previous call. Pass the `cursor` value returned by the previous page to fetch the next one. |
| `stream` | `Boolean` | If `true`, the method returns an async iterator of pages instead of a promise, for use with `for await ... of`. |
| `includeTotal` | `Boolean` | If `true`, the result includes a `total` count of every item across all pages. |

## Return value

A `Promise` that resolves to either:

- An array of member objects, or
- A page object `{ items, cursor, total }` when using `cursor` or `includeTotal` in `options`. `cursor` is present only when there are more pages, and `total` is present only when `includeTotal` is `true`.

With `stream: true`, the method returns an async iterator of page objects instead.

Each member object has these fields:

| Field | Type | Description |
| -- | -- | -- |
| `username` | `String` | The account's username. |
| `role` | `String` | `owner`, `admin` or `member`. |
| `orgOwned` | `Boolean` | `true` for an account the team created. |
| `createdAt` | `String` | When the account joined the team. |
| `uuid` | `String` | The account's `uuid`. For the team owner and admins only. |
| `disabled` | `Boolean` | Whether the account is disabled. For the team owner and admins only. |
| `passwordPending` | `Boolean` | `true` until the account sets its own password. For the team owner and admins only. |
| `twoFactor` | `Boolean` | Whether the account has 2FA. For the team owner and admins only. |

An app that gets only usernames gets objects with `username` alone.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty, or `options` contains `offset`, which is not supported. Use `cursor` instead. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `forbidden` | Called with a scoped access token. |
| `team_not_found` | The team does not exist, the user is not a member, or your app gets the directory's view and the directory setting is off. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### List the team's disabled accounts

```js
const [team] = await puter.teams.list();

for (const member of await puter.teams.listMembers(team.uid)) {
    if (member.disabled) puter.print(`${member.username}<br>`);
}
```
