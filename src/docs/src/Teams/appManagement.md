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

- **Your app is allowed to manage the team.** Puter keeps a list of apps that can manage teams. Any other app asks the user with [`puter.perms.request()`](/Perms/request/) and the `'teamMembers'` resource, once per team. Without a `team`, the user picks one of the teams they own or administer in the prompt, and the call resolves to its uid. Only the team owner or an admin can allow it, from their own session. They can withdraw it later, the owner can withdraw an admin's, and it ends when that person stops being an admin or leaves the team. Until they do, your app gets `app_management_consent_required`.
- **The team owner lets apps manage the team.** It's off by default, and only the owner can turn it on or off, from their own Puter account. An app can't change it. While it's off, the owner and admins get `app_management_disabled` from your app, so you can ask them to turn it on.

When the owner turns it off, or the user stops being the owner or an admin, your app's next change is refused: changes are checked against the latest value. Reads are served from copies that can lag behind, so for a while a read can still show the team as before. There is no fixed limit on how long; it is usually seconds.

An app that isn't on Puter's list can get fewer of the methods below than one that is, and tighter rate limits.

To check the setting, read `appsManageEnabled` on the [`Team`](/Objects/team/) object from [`puter.teams.list()`](/Teams/list/) or [`puter.teams.get()`](/Teams/get/). The owner and admins see it. Other members don't. The owner changes it with `puter.teams.update()`, on its own and from their own session. Combined with another attribute the call rejects with `bad_request`.

## What your app can do

Your app acts as the signed-in user, with the same role. It can't do anything the user couldn't do in the Teams dashboard, and for a user who is neither the owner nor an admin it gets what any other app gets.

| Method | Who can call it |
| -- | -- |
| [`puter.teams.get()`](/Teams/get/) | The owner and admins |
| [`puter.teams.listMembers()`](/Teams/listMembers/) | The owner and admins |
| [`puter.teams.getMember()`](/Teams/getMember/) | The owner and admins |
| [`puter.teams.updateMember()`](/Teams/updateMember/) | The owner, and admins for ordinary members. Only the owner changes `role`, and an app can't change `email`. |
| [`puter.teams.disableMember()`](/Teams/disableMember/) | The owner, and admins for ordinary members |
| [`puter.teams.enableMember()`](/Teams/enableMember/) | The owner, and admins for ordinary members |
| [`puter.teams.deleteMemberAccount()`](/Teams/deleteMemberAccount/) | The owner, and admins for ordinary members |
| [`puter.teams.setMemberRole()`](/Teams/setMemberRole/) | The owner |

Every change your app makes is in the team's activity log, with the user as the one who made it and your app as the app it came through.

## What your app can't do

Creating accounts, resetting passwords or 2FA, changing an account's email, transferring or deleting the team, billing and seat limits, team settings (including whether apps can manage the team), sign-in and domain settings, directory sync, team policies, and the activity log stay in the Teams dashboard. Calls to them from an app reject with `forbidden`.

Only your app, running for the user in their browser, can manage members. Its token must come from the user opening it in Puter: a token issued before Puter supported this, or by anything other than the user's own browser session, can't manage members until the user opens the app again. These can't, whatever their app:

- A [worker](/Workers/), or a token a worker minted. A worker running as the user's own account can still read the team as the user would; your app's worker reads only what the [directory](/Teams/listDirectory/) gives it.
- An access token. A full-access personal token reads teams and members as its account does, but makes none of these changes. A scoped token is refused.

## Errors

| Code | Meaning |
| -- | -- |
| `forbidden` | Your app can't manage teams, its token didn't come from the user opening it, the user is neither the team's owner nor an admin, or the method isn't one an app can call. |
| `user_session_required` | A change came from a worker or an access token. |
| `scoped_token_not_allowed` | The call used a scoped access token. |
| `app_management_consent_required` | Your app isn't on Puter's list, and the user hasn't allowed it to manage this team. Ask with [`puter.perms.request()`](/Perms/request/). |
| `app_management_disabled` | The user is the team owner or an admin, but the owner hasn't let apps manage the team. |
| `not_the_team_owner` | The method, or the account it acts on, needs the owner. |
| `team_feature_unavailable` | Puter can't take changes from apps yet, with `feature` set to `'appManagement'`. Try again later. |
| `too_many_requests` | Your app's changes went over their rate limit. Changes from apps have their own limit per user, shared by every app. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### Ask the user to let your app manage a team

The user picks the team in the prompt. Save its uid, and pass it as `team` the next time you ask, so a grant the user already gave doesn't prompt again.

```js
const teamUid = await puter.perms.request('teamMembers');
if (teamUid) {
    await puter.kv.set('teamUid', teamUid);
    const { items: members } = await puter.teams.listMembers(teamUid, { limit: 200 });
    puter.print(`${members.length} members`);
}
```

### Disable a member, or ask for the setting

```js
const teamUid = await puter.kv.get('teamUid');

try {
    // `search` matches part of a username, so pick the exact one.
    let alice;
    for await (const page of puter.teams.listMembers(teamUid, { search: 'alice', stream: true })) {
        alice = page.items.find((m) => m.username === 'alice');
        if (alice) break;
    }
    if (alice) await puter.teams.disableMember(teamUid, alice.uuid);
} catch (err) {
    if (err.code !== 'app_management_disabled') throw err;
    puter.print('Ask the team owner to let apps manage the team.');
}
```
