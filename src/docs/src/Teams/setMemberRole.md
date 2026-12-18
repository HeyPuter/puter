---
title: puter.teams.setMemberRole()
description: Make a member an admin, or an ordinary member again.
platforms: [websites, apps]
---

Make a member an admin, or an ordinary member again.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

Only the team owner can do this. An admin manages the team's accounts and settings, but not its billing, its other admins, or deleting the team. A disabled account can't be made an admin.

To call it from an app, your app must be allowed to manage teams and the team owner must let apps manage the team. See [Manage members from an app](/Teams/appManagement/).

## Syntax

```js
puter.teams.setMemberRole(uid, username, role)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `username` (String) (required)

The account's username, from [`puter.teams.listMembers()`](/Teams/listMembers/).

#### `role` (String) (required)

`'admin'` to make the member an admin, or `null` to make them an ordinary member.

## Return value

A `Promise` that resolves to `undefined` once the role is set.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `username` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `forbidden` | Called from an app that can't manage teams, from a worker, with an access token, for a team the user isn't on, or, from an app, by a user who is neither the team's owner nor an admin. See [Manage members from an app](/Teams/appManagement/). |
| `app_management_disabled` | The user is the team owner or an admin, but the owner hasn't let apps manage the team. |
| `bad_request` | `role` is not `'admin'` or `null`. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `not_the_team_owner` | The user is not the team owner. |
| `not_a_team_member` | The account is not on the team. |
| `conflict` | The account is the team owner, which has no role to set, or it is disabled and `role` is `'admin'`. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Make a member an admin

```js
const [team] = await puter.teams.list();
await puter.teams.setMemberRole(team.uid, 'alice', 'admin');
```
