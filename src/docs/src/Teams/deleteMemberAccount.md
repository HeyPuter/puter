---
title: puter.teams.deleteMemberAccount()
description: Permanently delete an account the team created.
platforms: [websites, apps]
---

Permanently delete an account the team created.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

Its files are deleted and its username can be taken again. This can't be undone. The account must be disabled with [`puter.teams.disableMember()`](/Teams/disableMember/) first. The team owner can delete any account the team created, and an admin can delete ordinary members.

To call it from an app, your app must be allowed to manage teams and the team owner must let apps manage the team. See [Manage members from an app](/Teams/appManagement/).

## Syntax

```js
puter.teams.deleteMemberAccount(uid, username)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `username` (String) (required)

The account's username, from [`puter.teams.listMembers()`](/Teams/listMembers/).

## Return value

A `Promise` that resolves to `undefined` once the account is deleted.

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
| `team_not_found` | The team does not exist, or the user is not a member. |
| `not_a_team_admin` | The user is not the team owner or an admin. |
| `not_the_team_owner` | An admin tried to act on the owner or another admin. |
| `not_an_org_account` | The account isn't one the team created. |
| `account_must_be_disabled_first` | The account is not disabled. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Disable and delete an account

```js
const [team] = await puter.teams.list();
await puter.teams.disableMember(team.uid, 'alice');
await puter.teams.deleteMemberAccount(team.uid, 'alice');
```
