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
puter.teams.setMemberRole(uid, userUuid, role)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `userUuid` (String) (required)

The account's `uuid`, from [`puter.teams.listMembers()`](/Teams/listMembers/).

#### `role` (String) (required)

`'admin'` to make the member an admin, or `'member'` to make them an ordinary member.

## Return value

A `Promise` that resolves to the account's [`TeamMember`](/Objects/teammember/) object once the role is set.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `userUuid` is empty, or `role` is not `'admin'` or `'member'`. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `user_session_required` | Called from a worker or with an access token. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `forbidden` | Called from an app that can't manage teams, or by a user who is neither the team's owner nor an admin. See [Manage members from an app](/Teams/appManagement/). |
| `app_management_disabled` | Called from an app that can manage teams, but the owner hasn't let apps manage the team. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `not_the_team_owner` | The user is not the team owner. |
| `not_a_team_member` | The account is not on the team. |
| `team_owner_role_fixed` | The account is the team owner, which has no role to set. |
| `member_disabled` | The account is disabled and `role` is `'admin'`. Enable it first. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Make a member an admin

```js
const { items: [team] } = await puter.teams.list();
// `search` matches part of a username, so pick the exact one.
let member;
for await (const page of puter.teams.listMembers(team.uid, { search: 'alice', stream: true })) {
    member = page.items.find((m) => m.username === 'alice');
    if (member) break;
}

if (member) {
    await puter.teams.setMemberRole(team.uid, member.uuid, 'admin');
} else {
    puter.print('No account named alice');
}
```
