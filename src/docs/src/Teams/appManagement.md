---
title: Manage members from an app
description: Let the team owner or an admin manage the team's members from your app.
platforms: [websites, apps]
---

An app can manage a team's members for the user signed in to it, when that user is the team owner or an admin.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

A team owner can let apps manage the team's members, so the team's people are managed in the app the team works in, and the team keeps one member list instead of one per app.

## What it takes

Both of these must be true:

- **Your app is allowed to manage teams.** Puter keeps the list of apps that can. Other apps get `forbidden`.
- **The team owner lets apps manage the team.** It's off by default, and only the owner can turn it on or off, from their own Puter account. An app can't change it. While it's off, the owner and admins get `app_management_disabled` from your app, so you can ask them to turn it on.

To check the setting, read `appsManageEnabled` on the [`Team`](/Objects/team/) object from [`puter.teams.list()`](/Teams/list/) or [`puter.teams.get()`](/Teams/get/). The owner and admins see it. Other members don't.

## What your app can do

Your app acts as the signed-in user, with the same role. It can't do anything the user couldn't do in the Teams dashboard.

| Method | Who can call it |
| -- | -- |
| [`puter.teams.get()`](/Teams/get/) | Any member |
| [`puter.teams.listMembers()`](/Teams/listMembers/) | Any member. The owner and admins also get each account's `uuid`, `disabled`, `passwordPending` and `twoFactor`. |
| [`puter.teams.disableMember()`](/Teams/disableMember/) | The owner, and admins for ordinary members |
| [`puter.teams.enableMember()`](/Teams/enableMember/) | The owner, and admins for ordinary members |
| [`puter.teams.deleteMemberAccount()`](/Teams/deleteMemberAccount/) | The owner, and admins for ordinary members |
| [`puter.teams.setMemberRole()`](/Teams/setMemberRole/) | The owner |

Every change your app makes is in the team's activity log, with the user as the one who made it and your app as the app it came through.

## What your app can't do

Creating accounts, resetting passwords or 2FA, changing an account's email, transferring or deleting the team, billing and seat limits, team settings (including whether apps can manage the team), sign-in and domain settings, directory sync, team policies, and the activity log stay in the Teams dashboard. Calls to them from an app reject with `forbidden`.

Only your app running for the user can manage members. A [worker](/Workers/) or an access token gets `forbidden`, and can read only what the [directory](/Teams/listDirectory/) gives it.

## Errors

| Code | Meaning |
| -- | -- |
| `forbidden` | Your app can't manage teams, the call came from a worker or an access token, the user isn't on the team, or the method isn't one an app can call. A plain member also gets it while the owner hasn't let apps manage the team. |
| `app_management_disabled` | The user is the team owner or an admin, but the owner hasn't let apps manage the team. |
| `not_a_team_admin` | The user is a plain member, and the method needs the owner or an admin. |
| `not_the_team_owner` | The method, or the account it acts on, needs the owner. |
| `too_many_requests` | Your app's changes went over their rate limit. Changes from apps have their own limit per user, shared by every app. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Disable a member, or ask for the setting

```js
const [team] = await puter.teams.list();

try {
    await puter.teams.disableMember(team.uid, 'alice');
} catch (err) {
    if (err.code !== 'app_management_disabled') throw err;
    puter.print('Ask the team owner to let apps manage the team.');
}
```
