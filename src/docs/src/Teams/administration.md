---
title: Team administration API
description: Create and manage a team's accounts, roles, subteams, policies and activity log from code.
platforms: [websites, apps, nodejs, workers]
---

An organization can administer its Puter team from code instead of the [Teams dashboard](https://puter.com/#teams): create accounts, disable and restore them, assign roles, fill subteams, set policies, and read or export the team's activity log. A team's identity provider can also keep its accounts and subteams in sync through [SCIM](/Teams/administration/scim/).

<div class="info">The Teams API is in beta. Routes, fields and limits may change between releases.</div>

Team administration routes are under `/teams`, and directory synchronization routes are under `/scim/v2`, both on the API origin (`https://api.puter.com`). Most `/teams` routes also have a method on `puter.teams`. Where a task has a page of its own, this page links to it.

## Authentication

Send the credential in the `Authorization` header:

```sh
curl https://api.puter.com/teams/<team-uid>/members \
  -H "Authorization: Bearer $PUTER_TOKEN"
```

Three kinds of caller reach these routes:

| Caller | What it is |
| -- | -- |
| **Session** | The account's own sign-in token, with no app and no access token involved. A token that an app holds doesn't count, even for the user who opened the app. Changes to a team take a session, except the member changes a managing app can make and the changes made with a SCIM key. |
| **Full-access token** | A personal access token with full access. It reads what its account can read. It can't change anything, and a change answers `403` `user_session_required`. |
| **App** | An app acting for the signed-in user. It reads what the team opened to apps (the [directory](/Teams/listDirectory/), subteams, the app's [config](/Teams/getAppConfig/)). An app the deployment allows can also manage members, see [Managing members from an app](#managing-members-from-an-app). |

A scoped access token is refused everywhere with `403` `scoped_token_not_allowed`, except for reporting activity. Code that runs server-side as the user, such as a [worker](/Workers/), reads as the user would and can't change a team.

### Automating administration

Only one credential is made for scripts, the SCIM key. With it, a script or identity provider can create, update, deactivate and reactivate accounts and fill the subteams it created, see [SCIM directory sync](/Teams/administration/scim/). The owner creates the key from a signed-in session.

Every other route requires a signed-in owner or admin session, so it is for tools that the admin runs while signed in, such as the Teams dashboard. An app can't call them with its own token. The exceptions are the few member routes of [managing apps](#managing-members-from-an-app).

What a caller may do also depends on its role in the team:

| Role | May |
| -- | -- |
| **Owner** | Everything below. Only the owner can give and take the admin role, create SCIM keys, delete the team, and act on an admin. |
| **Admin** | Team settings, accounts and subteams, policies, domain settings and the activity log. Accounts only if they are ordinary members. An admin can't act on the owner, on another admin, or on its own account, except to correct its own email address before it is confirmed. |
| **Member** | Read the team, its directory, its subteams and its own records in the log. |

The caller's email address must be confirmed. A caller that isn't signed in gets `401`; one that isn't allowed gets `403`, or `404` with `team_not_found` where the route would otherwise tell a stranger that a team exists.

## Tasks

| Task | REST route | `puter.teams` | Who | Page |
| -- | -- | -- | -- | -- |
| Create a team | `POST /teams` | `create()` | Any account that isn't a team-owned seat (session) | [Teams and settings](/Teams/administration/accounts/#teams) |
| Rename it, open its directory, require 2FA | `PATCH /teams/:uid` | `update()` | Owner, admin (session) | [Teams and settings](/Teams/administration/accounts/#update-a-team) |
| See seats used, disabled and the limit | `GET /teams/:uid` | [`get()`](/Teams/get/) | Owner, admin | [Seats](/Teams/administration/accounts/#seats) |
| Create an account | `POST /teams/:uid/members` | `createMember()` | Owner, admin (session) | [Create an account](/Teams/administration/accounts/#create-an-account) |
| List accounts and their state | `GET /teams/:uid/members` | [`listMembers()`](/Teams/listMembers/) | Owner, admin; managing app | [List accounts](/Teams/administration/accounts/#list-accounts) |
| Read one account | `GET /teams/:uid/members/:userUuid` | [`getMember()`](/Teams/getMember/) | Owner, admin; managing app | [List accounts](/Teams/administration/accounts/#list-accounts) |
| List the directory, with paging and `ifVersion` | `GET /teams/:uid/directory` | [`listDirectory()`](/Teams/listDirectory/) | Member, or app while the directory is open | [`listDirectory()`](/Teams/listDirectory/) |
| Look up one member | `GET /teams/:uid/directory/:userUuid` | [`getDirectoryEntry()`](/Teams/getDirectoryEntry/) | Member, or app while the directory is open | [`getDirectoryEntry()`](/Teams/getDirectoryEntry/) |
| Disable or restore an account | `PATCH /teams/:uid/members/:userUuid` with `disabled` | [`updateMember()`](/Teams/updateMember/), [`disableMember()`](/Teams/disableMember/), [`enableMember()`](/Teams/enableMember/) | Owner, admin; managing app | [Disable and restore](/Teams/administration/accounts/#disable-and-restore) |
| Give or take the admin role | `PATCH /teams/:uid/members/:userUuid` with `role` | [`updateMember()`](/Teams/updateMember/), [`setMemberRole()`](/Teams/setMemberRole/) | Owner; managing app | [Roles](/Teams/administration/accounts/#roles) |
| Correct an unconfirmed address | `PATCH /teams/:uid/members/:userUuid` with `email` | [`updateMember()`](/Teams/updateMember/), `updateMemberEmail()` | Owner, admin (session) | [Change an account](/Teams/administration/accounts/#change-an-account) |
| Delete an account | `DELETE /teams/:uid/members/:userUuid` | [`deleteMemberAccount()`](/Teams/deleteMemberAccount/) | Owner, admin; managing app | [Delete an account](/Teams/administration/accounts/#delete-an-account) |
| Issue a new first-sign-in or temporary password | `POST .../members/:userUuid/activation`, `/password-reset` | `resendActivation()`, `resetPassword()` | Owner, admin (session) | [Credentials](/Teams/administration/accounts/#credentials) |
| Clear an account's 2FA | `POST .../members/:userUuid/2fa-reset` | `resetTwoFactor()` | Owner, admin (session) | [Credentials](/Teams/administration/accounts/#credentials) |
| Read the team's sign-in domains and SSO | `GET /teams/:uid/domains` | none | Owner, admin (session) | [Domains and single sign-on](/Teams/administration/policies/#domains-and-single-sign-on) |
| Make, rename and delete subteams | `/teams/:uid/subteams` | `createSubteam()`, `updateSubteam()`, `deleteSubteam()` | Owner, admin (session) | [Subteams](/Teams/administration/subteams/) |
| Read subteams and their members | `GET /teams/:uid/subteams` | [`listSubteams()`](/Teams/listSubteams/), [`getSubteam()`](/Teams/getSubteam/), [`listSubteamMembers()`](/Teams/listSubteamMembers/) | Member, app | [Subteams](/Teams/administration/subteams/#read-subteams) |
| Make a subteam's member its admin | `PATCH .../subteams/:subteamUid/members/:userUuid` | `setSubteamMemberRole()` | Owner, admin (session) | [Subteam admins](/Teams/administration/subteams/#subteam-admins) |
| Pick accounts for a subteam | `GET .../subteams/:subteamUid/candidates` | `listSubteamCandidates()` | Owner, admin, subteam admin (session) | [Subteam admins](/Teams/administration/subteams/#subteam-admins) |
| Fill a subteam | `PUT`, `DELETE .../subteams/:subteamUid/members/:userUuid`, `POST .../members/batch` | `addSubteamMember()`, `removeSubteamMember()`, `changeSubteamMembers()` | Owner, admin, subteam admin (session) | [Subteams](/Teams/administration/subteams/#change-members) |
| Limit features and apps | `/teams/:uid/policies` | `listPolicies()`, `setPolicy()`, `clearPolicy()`, `getMemberPolicy()` | Owner, admin (session) | [Policies](/Teams/administration/policies/) |
| See and revoke the apps accounts have allowed | `GET /teams/:uid/app-grants`, `DELETE /teams/:uid/app-grants/:appUid` | `listAppGrants()`, `revokeAppGrant()` | Owner, admin (session) | none |
| Sync accounts and subteams from an identity provider | `/scim/v2` | none | SCIM key | [SCIM](/Teams/administration/scim/) |
| Create and revoke SCIM keys | `/teams/:uid/scim/tokens` | none | Owner (session) | [SCIM](/Teams/administration/scim/#keys) |
| Read the team's activity log | `GET /teams/:uid/activity` | `listActivity()` | Owner, admin | [Activity log](/Teams/administration/activity-log/) |
| Read your own records in the log | `GET /teams/:uid/activity/me` | `listOwnActivity()` | Member | [Your own records](/Teams/administration/activity-log/#your-own-records) |
| Export the log | `GET /teams/:uid/activity/export` | none | Owner, admin | [Activity log](/Teams/administration/activity-log/#download) |
| Hold records, set retention and export | `/teams/:uid/activity/holds`, `/activity/settings` | `placeActivityHold()`, `releaseActivityHold()`, `getActivitySettings()`, `updateActivitySettings()`, `testActivityExport()` | Owner, admin (session) | [Activity log](/Teams/administration/activity-log/#holds) |

The `puter.teams` methods without a page of their own call the route beside them and take the same camelCase fields, for example `update(uid, { directoryEnabled: true })`. Lists resolve one page `{ items, cursor, total }`, or pass `stream: true` to get every page. They need the account's own session.

## Conventions

**Errors.** A failed call answers with a non-2xx status and a JSON body:

```json
{ "error": "That username is taken", "message": "That username is taken", "code": "username_already_in_use", "suggestions": ["alice2"] }
```

Use `code` to tell errors apart, and `message` to show a person. Some errors carry extra fields, such as `limit`, or `feature` on `team_plan_required` (the team's plan doesn't include the feature) and `team_feature_unavailable` (the feature can't be used right now). The [`Team`](/Objects/team/) object's `features` says which features the team can use.

**Lists** take `limit`, `cursor` and `includeTotal` and answer `{ "items": [...], "cursor": "...", "total": 12 }`. `cursor` is present only while more pages remain, `total` only with `includeTotal=true`. Pages can be shorter than `limit`. Policy lists and subteam member lists default to 100 items. Team member, directory, subteam and activity log lists default to 50. The most any list takes is 200. `offset` isn't supported. The activity log and `GET /teams/:uid/activity/me` take only `limit` and `cursor` and return no `total`. See [Rate limits and quotas](/rate-limits-and-quotas/#teams) for the other limits.

**Field names.** Requests and answers use `camelCase`, and timestamps are epoch milliseconds. A change answers the resource after the change, and a `DELETE` answers `{}`.

**Rate limits.** The standard read and change limits are shared across teams for the same account, app and worker. The managing-app limit is shared by all managing apps acting for the same account.

| Calls | Limit |
| -- | -- |
| Reads | 600 a minute |
| Changes | 60 a minute and 500 a day |
| Credential resets (`activation`, `password-reset`, `2fa-reset`), on top of changes | 20 a day |
| Changes by a managing app, on top of changes | 30 a minute and 300 a day |
| Activity log downloads, on top of reads | 10 a minute |
| Holds and releases | 60 a minute |
| SIEM export tests | 10 a minute, on top of changes |
| SCIM | 500 requests in 10 seconds for each key |

Past a limit, a `/teams` call fails with `429` and `too_many_requests`. SCIM answers with a SCIM error and a `Retry-After` header.

## Managing members from an app

A team owner can let specific apps manage the team's members for the user signed in to them. Both of these must hold:

- Puter has approved your app to manage teams.
- The team owner turned on `appsManageEnabled` for the team. It is off by default, only the owner can change it, and only in a request of its own (`PATCH /teams/:uid` with `{ "appsManageEnabled": true }`), from their own session.

Your app then acts as the signed-in user, with that user's role, on: `GET /teams/:uid`, `GET /teams/:uid/members`, `GET /teams/:uid/members/:userUuid`, `PATCH /teams/:uid/members/:userUuid` with `disabled` or `role`, and `DELETE /teams/:uid/members/:userUuid`. A managing app can also list, with `GET /teams`, the teams that turned on `appsManageEnabled`, whether or not their directory is open. Every other administration route answers `403` `forbidden` to an app.

The app's token must come from the user's interactive browser session. A worker, an event handler, an access token, or a token made by one of them gets `user_session_required`.

| Code | Meaning |
| -- | -- |
| `forbidden` | The app isn't allowed to manage teams, the token doesn't qualify, the user isn't the team's owner or an admin, or the route isn't one an app may call. |
| `app_management_disabled` | The user is the owner or an admin, but the owner hasn't turned on `appsManageEnabled`. |
| `team_feature_unavailable` | Changes from apps aren't available yet. `feature` is `appManagement`. Try again later. |

Changes an app makes appear in the activity log as the user's, with the app that made them.

## Not available through the API

Seat limits and seat plans aren't set through these routes, see [Seats](/Teams/administration/accounts/#seats). Assigning an email domain and choosing whether single sign-on is required are done by Puter, and an existing account can't be invited into a team: accounts join by being created in it, by a first single sign-on, or through SCIM.
