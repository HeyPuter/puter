---
title: puter.teams.updateMember()
description: Change an account of a team, such as its role or whether it's disabled.
platforms: [websites, apps]
---

Change an account of a team, such as its role or whether it's disabled.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The team owner and admins can disable and enable accounts the team created and correct an address the account hasn't confirmed yet. Only the team owner changes a role. An admin can only act on ordinary members. Disabling an account ends its sessions and takes its role. [`puter.teams.disableMember()`](/Teams/disableMember/), [`puter.teams.enableMember()`](/Teams/enableMember/) and [`puter.teams.setMemberRole()`](/Teams/setMemberRole/) make one of these changes each.

From an app, the app must be allowed to manage teams and the team owner must let apps manage the team. An app can't change `email`. See [Manage members from an app](/Teams/appManagement/).

## Syntax

```js
puter.teams.updateMember(uid, userUuid, attributes)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `userUuid` (String) (required)

The account's `uuid`, from [`puter.teams.listMembers()`](/Teams/listMembers/).

#### `attributes` (Object) (required)

What to change. Give at least one. Attributes you leave out are kept. Change one kind of thing per call: a `role` together with `disabled` or `email` can be refused with `bad_request`.

| Option | Type | Description |
|--------|------|-------------|
| `disabled` | `Boolean` | `true` disables the account and ends its sessions. `false` enables it. |
| `role` | `String` | `'admin'` or `'member'`. The team owner only. |
| `email` | `String` | A new address, while the account hasn't confirmed its address. Not from an app. |

## Return value

A `Promise` that resolves to the account's [`TeamMember`](/Objects/teammember/) object after the change.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` or `userUuid` is empty, or `attributes` is empty or has a value that isn't allowed. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `user_session_required` | Called from a worker or with an access token. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `forbidden` | Called from an app that can't manage teams, or with `email` from an app. See [Manage members from an app](/Teams/appManagement/). |
| `app_management_disabled` | Called from an app that can manage teams, but the owner hasn't let apps manage the team. |
| `team_not_found` | The team does not exist, or the user is not a member. |
| `not_a_team_admin` | The user is not the team owner or an admin. |
| `not_the_team_owner` | An admin tried to change a role, or to act on the owner or another admin. |
| `not_a_team_member` | The account is not on the team, or the team didn't create it. |
| `team_owner_role_fixed` | The account is the team owner, which has no role to set. |
| `member_disabled` | The account is disabled and `role` is `'admin'`. Enable it first. |
| `member_suspended_by_puter` | Puter suspended the account, so the team can't enable it. |
| `email_already_confirmed` | The account already confirmed its address. |
| `team_member_changed` | The account changed while the request ran. Read it again and retry. |
| `bad_request` | `role` was sent together with `disabled` or `email`. Send them in separate calls. |
| `team_busy` | Another change to the team is running. Retry. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Disable an account and take its role

```js
const { items: [team] } = await puter.teams.list();
// `search` matches part of a username, so pick the exact one.
let member;
for await (const page of puter.teams.listMembers(team.uid, { search: 'alice', stream: true })) {
    member = page.items.find((m) => m.username === 'alice');
    if (member) break;
}

if (member) {
    const updated = await puter.teams.updateMember(team.uid, member.uuid, { disabled: true });
    puter.print(`${updated.username} is ${updated.role}, disabled: ${updated.disabled}`);
} else {
    puter.print('No account named alice');
}
```
