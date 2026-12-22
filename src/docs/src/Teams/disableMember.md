---
title: puter.teams.disableMember()
description: Disable an account the team created.
platforms: [websites, apps]
---

Disable an account the team created.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

A disabled account can't sign in, its sessions end, and it loses its role. The team owner can disable any account the team created, and an admin can disable ordinary members. To undo it, use [`puter.teams.enableMember()`](/Teams/enableMember/).

To call it from an app, your app must be allowed to manage teams and the team owner must let apps manage the team. See [Manage members from an app](/Teams/appManagement/).

## Syntax

```js
puter.teams.disableMember(uid, userUuid)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `userUuid` (String) (required)

The account's `uuid`, from [`puter.teams.listMembers()`](/Teams/listMembers/).

## Return value

A `Promise` that resolves to the account's [`TeamMember`](/Objects/teammember/) object once it is disabled.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `userUuid` is empty. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `user_session_required` | Called from a worker or with an access token. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `forbidden` | Called from an app that can't manage teams, or by a user who is neither the team's owner nor an admin. See [Manage members from an app](/Teams/appManagement/). |
| `app_management_disabled` | Called from an app that can manage teams, but the owner hasn't let apps manage the team. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `not_a_team_admin` | The user is not the team owner or an admin. |
| `not_the_team_owner` | An admin tried to act on the owner or another admin. |
| `not_a_team_member` | The account is not on the team, or the team didn't create it. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Disable an account

```js
const { items: [team] } = await puter.teams.list();
// `search` matches part of a username, so pick the exact one.
let member;
for await (const page of puter.teams.listMembers(team.uid, { search: 'alice', stream: true })) {
    member = page.items.find((m) => m.username === 'alice');
    if (member) break;
}

if (member) {
    await puter.teams.disableMember(team.uid, member.uuid);
} else {
    puter.print('No account named alice');
}
```
