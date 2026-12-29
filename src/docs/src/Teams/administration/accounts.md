---
title: Teams, accounts and roles
description: REST routes to create a team, create and disable its accounts, and assign roles.
platforms: [websites, apps, nodejs, workers]
---

The routes that create a team, change its settings, and manage the accounts in it. For who may call each route and for the shared conventions, see the [Team administration API](/Teams/administration/).

<div class="info">The Teams API is in beta. Routes, fields and limits may change between releases.</div>

An account is a Puter account that the team creates and its owner pays for, called a seat. A seat belongs to the team's organization, and its owner and admins can disable, restore or delete it. Members whose accounts the team didn't create, such as the owner, are members too, but the team can't disable or delete their accounts. Accounts are addressed by their `uuid` in these routes, the same id the subteam, policy and directory routes take. It stays the same when the account changes its username.

## Teams

### Create a team

```sh
curl -X POST https://api.puter.com/teams \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "name": "Acme", "handle": "acme" }'
```

Body: `name` (required, up to 255 characters) and `handle` (optional, `null` for none). A handle is 3 to 64 lowercase letters and digits with single hyphens between them, and some reserved handles are refused. The caller becomes the owner. Session only. An account that a team owns can't create a team. The response is the team:

```json
{
  "uid": "…", "name": "Acme", "handle": "acme", "role": "owner",
  "createdAt": 1795946400000, "directoryEnabled": false, "require2fa": false,
  "features": { "subteams": "available", "activityLog": "plan_required", "…": "…" },
  "appsManageEnabled": false,
  "seats": { "used": 0, "disabled": 0, "limit": 40, "unlimited": false, "domainOnly": false }
}
```

The fields are described on the [`Team`](/Objects/team/) object page.

Store the `uid`. A handle can change and is released when the team is deleted.

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | `name` is missing, or the handle isn't usable. |
| 403 | `forbidden` | A team owns the account. |
| 403 | `user_session_required` | The caller isn't a session. |
| 404 | `not_found` | Teams aren't available to this account. |
| 409 | `team_limit_reached` | The account owns as many teams as it may. `limit` has the number. |
| 409 | `team_handle_taken` | The handle is taken. |

### Get and list teams

`GET /teams` lists the teams the caller is on, `GET /teams/:uid` returns one. For the owner and admins, `GET /teams/:uid` also has `seats`, see [Seats](#seats).

### Update a team

`PATCH /teams/:uid`, owner or admin, session only. Send only the fields to change. The answer is the team.

| Field | Type | Meaning |
| -- | -- | -- |
| `name` | string | Display name. |
| `handle` | string or `null` | New handle, or `null` to release it. |
| `directoryEnabled` | boolean | Whether apps can read the team, its directory and its subteams. Recorded in the activity log. |
| `require2fa` | boolean | Whether the team's seats, its admins and its owner must use two-factor authentication. |
| `appsManageEnabled` | boolean | Whether allowed apps can manage members, see [Managing members from an app](/Teams/administration/#managing-members-from-an-app). Owner only, and alone in the request. |

A non-boolean value for a boolean field is a `400`.

Turning `require2fa` on takes effect on the next request of each affected account. Until an account sets up 2FA, it can only sign in and set up 2FA, and other calls fail with `two_factor_required`. The caller and the owner need 2FA on their own accounts first, otherwise the call fails with `409` `team_2fa_setup_required`, and `who` is `you` or `owner`.

### Delete a team

`DELETE /teams/:uid`, owner only, session only. It answers `{}`. The team's accounts are disabled, not deleted, and keep their files. The log stays readable to the owner.

## Seats

`GET /teams/:uid` answers, for the owner and admins:

```json
{ "uid": "…", "role": "owner", "seats": { "used": 12, "disabled": 2, "limit": 40, "unlimited": false, "domainOnly": false } }
```

`used` counts the team's accounts, disabled ones included. `limit` is the most the team may have, or `null` when `unlimited` is `true`. `domainOnly` is `true` when new accounts must use one of the team's email domains. The seat limit normally follows the owner's plan, unless the team has a fixed limit, and each seat's plan is decided separately. Nothing in the API sets either one, or reads the plan of a single account. See [Teams in Rate limits and quotas](/rate-limits-and-quotas/#teams) for the limits and the plans.

When the limit is reached, creating an account fails with `409` `seat_limit_reached` and `limit` in the body. Lowering a limit disables no one. The newest seats over it lose their allowance until there is room.

Each account on the team uses one seat, that is, one licence. The seat limit is the number of licences. Puter staff can set a team's limit and raise it.

Per account, [List accounts](#list-accounts) shows its state: `disabled` and `passwordPending`.

## List accounts

`GET /teams/:uid/members`, owner or admin, or a managing app acting for one. Query: `limit`, `cursor`, `includeTotal`, and `search` for usernames that contain a string, or in a session names and emails too. It lists every account, including disabled ones:

```json
{
  "items": [
    {
      "uuid": "…", "username": "alice", "name": "Alice Martin", "email": "alice@acme.example",
      "role": "member", "orgOwned": true, "disabled": false, "passwordPending": true, "twoFactor": false,
      "createdAt": 1795946400000
    }
  ],
  "cursor": "…"
}
```

`GET /teams/:uid/members/:userUuid` returns one account in the same shape. Each is a [`TeamMember`](/Objects/teammember/).

| Field | Meaning |
| -- | -- |
| `name` | The person's name as [directory sync](/Teams/administration/scim/) sent it, otherwise `null`. Session only. |
| `email` | A seat's email address, `null` for a member whose account the team didn't create. Session only. |
| `role` | `owner`, `admin` or `member`. |
| `orgOwned` | `true` for a seat the team created. |
| `disabled` | The account is suspended. |
| `passwordPending` | The account must choose a new password before it can continue, either after creation or after a reset. |
| `twoFactor` | The account has 2FA on. |

Other members get `403` `not_a_team_admin`. To list a team's people for any member or app, use [`puter.teams.listDirectory()`](/Teams/listDirectory/) and [`puter.teams.getDirectoryEntry()`](/Teams/getDirectoryEntry/).

## Create an account

```sh
curl -X POST https://api.puter.com/teams/$TEAM/members \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "username": "alice", "email": "alice@acme.example" }'
```

```json
{ "uuid": "…", "username": "alice", "name": null, "email": "alice@acme.example", "role": "member", "orgOwned": true, "disabled": false, "passwordPending": true, "twoFactor": false, "createdAt": 1795946400000, "temporaryPassword": "…" }
```

`POST /teams/:uid/members`, owner or admin, session only. `username` is required and `email` is optional. The account starts as an ordinary member. The temporary password is shown once, so deliver it to the person yourself. They must choose their own password at first sign-in.

When `email` is on a domain of the team's that requires single sign-on, the account has no password: `temporaryPassword` is `null`, the address counts as confirmed, and the person signs in with the domain's provider.

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | The username or email isn't valid. |
| 403 | `not_a_team_admin` | The caller is not the owner or an admin. |
| 403 | `team_owner_unverified` | The owner has to verify a phone number or card, or have a paid plan, first. When the owner makes the call, the error carries a `factors` list. |
| 409 | `username_already_in_use` | `suggestions` has free usernames. |
| 409 | `email_already_in_use` | Another account uses the address. |
| 409 | `seat_limit_reached` | The team is at its limit. |
| 429 | `too_many_requests` | The owner created too many accounts across their teams over the last 30 days. `limit` has the number. |
| 503 | `service_unavailable` | Accounts can't be created right now. |

To have accounts created from your identity provider instead, see [SCIM](/Teams/administration/scim/).

## Credentials

All three are `POST`, owner or admin, session only, and an admin can only act on ordinary members and not on its own account. Resets share a limit of 20 a day. Both password routes answer `409` `member_uses_sso` for an account on a domain that requires single sign-on, since it has no password. Each is recorded in the activity log, and Puter emails the person when the account has an address.

| Route | Does | Answer |
| -- | -- | -- |
| `/teams/:uid/members/:userUuid/activation` | Issues another temporary password while the account still has a password change pending. `409` `member_already_active` when none is pending. | `{ "temporaryPassword": "…" }` |
| `/teams/:uid/members/:userUuid/password-reset` | Issues a temporary password to a live account and ends its sessions. It stops working after 24 hours. Until the person picks a password, they can only sign in. | `{ "temporaryPassword": "…" }` |
| `/teams/:uid/members/:userUuid/2fa-reset` | Clears the account's 2FA and ends its sessions. `409` `member_2fa_not_enabled` if it has none. | The account |

## Change an account

`PATCH /teams/:uid/members/:userUuid` changes an account. Send only the fields to change, and change one kind of thing per request: `role` together with `disabled` or `email` can be refused with `400`. The answer is the account. [`puter.teams.updateMember()`](/Teams/updateMember/) calls it.

| Field | Type | Meaning |
| -- | -- | -- |
| `disabled` | boolean | Suspends or restores the account. See [Disable and restore](#disable-and-restore). |
| `role` | string | `admin` or `member`. See [Roles](#roles). |
| `email` | string | Sets the address of an account whose address isn't confirmed yet. Owner or admin, session only. An admin can use it on its own account. `409` `email_already_confirmed` once it's confirmed. |

## Disable and restore

`PATCH /teams/:uid/members/:userUuid` with `{ "disabled": true }` suspends a seat and ends its sessions, and `{ "disabled": false }` restores it. Owner or admin, session or managing app. An admin acts on ordinary members only.

A disabled account no longer costs the team a per-account charge, but the team still pays for the storage it holds. Disabling an admin's account removes its role, and restoring it doesn't give the role back. An account that Puter itself suspended can't be restored this way (`409` `member_suspended_by_puter`).

## Delete an account

`DELETE /teams/:uid/members/:userUuid`, owner or admin, session or managing app. It answers `{}`. The account must be disabled first, or the call fails with `409` `account_must_be_disabled_first`. The call starts permanent deletion, which removes the account's files and credentials and frees its username when it finishes. It can't be undone.

## Roles

`PATCH /teams/:uid/members/:userUuid` with `role`, owner only, session or managing app.

```sh
curl -X PATCH https://api.puter.com/teams/$TEAM/members/$USER_UUID \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "role": "admin" }'
```

`role` is `"admin"`, or `"member"` for an ordinary member. The answer is the account. The owner can't be given a role (`409` `team_owner_role_fixed`), and a disabled account has to be restored before it can become an admin (`409` `member_disabled`).

## Errors for account routes

| Status | `code` | Meaning |
| -- | -- | -- |
| 403 | `not_a_team_admin` | The caller is not the owner or an admin. |
| 403 | `not_the_team_owner` | The route, or the account it acts on (an admin), needs the owner. |
| 403 | `forbidden` | The caller tried to act on its own account. |
| 403 | `user_session_required` | The change needs a session, and the caller is a worker or an access token. |
| 403 | `scoped_token_not_allowed` | The caller used a scoped access token. |
| 404 | `team_not_found` | The team doesn't exist or the caller isn't on it. |
| 404 | `not_a_team_member` | No such account in this team, or the team didn't create it. |
| 409 | `team_member_changed` | The account changed while the request ran. Read it again and retry. |
| 409 | `team_busy` | Another change to the team is in progress. Retry. |
| 429 | `too_many_requests` | A rate limit was exceeded. |
