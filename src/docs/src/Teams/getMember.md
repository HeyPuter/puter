---
title: puter.teams.getMember()
description: Get one account of a team, for the team owner and admins.
platforms: [websites, apps, nodejs, workers]
---

Get one account of a team, for the team owner and admins.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

Only the team owner and admins can call it. From an app, the app must be allowed to manage teams and the team owner must let apps manage the team. See [Manage members from an app](/Teams/appManagement/).

## Syntax

```js
puter.teams.getMember(uid, userUuid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `userUuid` (String) (required)

The account's `uuid`, from [`puter.teams.listMembers()`](/Teams/listMembers/) or [`puter.teams.listDirectory()`](/Teams/listDirectory/).

## Return value

A `Promise` that resolves to a [`TeamMember`](/Objects/teammember/) object.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `userUuid` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `forbidden` | Called from an app that can't manage teams. See [Manage members from an app](/Teams/appManagement/). |
| `not_a_team_admin` | The user is a member of the team, but not its owner or an admin. |
| `app_management_disabled` | Called from an app that can manage teams, but the owner hasn't let apps manage the team. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `not_a_team_member` | The account is not on the team. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Check whether a colleague has 2FA

```js
const { items: [team] } = await puter.teams.list();
const { items: [colleague] } = await puter.teams.listDirectory(team.uid);
const member = await puter.teams.getMember(team.uid, colleague.uuid);
puter.print(`${member.username}: ${member.twoFactor ? '2FA on' : 'no 2FA'}`);
```
