---
title: Teams, accounts and roles
description: REST routes to create a team, create and disable its accounts, and assign roles.
platforms: [websites, apps, nodejs, workers]
---

The routes that create a team, change its settings, and manage the accounts in it. For who may call each route and for the shared conventions, see the [Team administration API](/Teams/administration/).

<div class="info">The Teams API is in beta. Routes, fields and limits may change between releases.</div>

An account is a Puter account that the team creates and its owner pays for, called a seat. A seat belongs to the team's organization, and its owner and admins can disable, restore or delete it. Members whose accounts the team didn't create, such as the owner, are members too, but the team can't disable or delete their accounts. Accounts are addressed by `username` in these routes. The `uuid` in the member list is the stable id the group, policy and directory routes take.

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
  "uid": "…", "name": "Acme", "handle": "acme", "is_owner": true, "role": "owner",
  "created_at": "2026-12-01T10:00:00Z", "directory_enabled": false, "require_2fa": false,
  "appsManageEnabled": false
}
```

Store the `uid`. A handle can change and is released when the team is deleted.

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | `name` is missing, or the handle isn't usable. |
| 403 | `forbidden` | A team owns the account. |
| 404 | `not_found` | Teams aren't available to this account. |
| 409 | `team_limit_reached` | The account owns as many teams as it may. `limit` has the number. |
| 409 | `conflict` | The handle is taken. |

### Get and list teams

`GET /teams` lists the teams the caller is on, `GET /teams/:uid` returns one. For the owner and admins, `GET /teams/:uid` also has `seats`, see [Seats](#seats).

### Update a team

`PUT /teams/:uid`, owner or admin, session only. Send only the fields to change.

| Field | Type | Meaning |
| -- | -- | -- |
| `name` | string | Display name. |
| `handle` | string or `null` | New handle, or `null` to release it. |
| `directory_enabled` | boolean | Whether the directory routes work for members and apps, and apps can list active members. Recorded in the activity log. |
| `require_2fa` | boolean | Whether the team's seats, its admins and its owner must use two-factor authentication. |
| `appsManageEnabled` | boolean | Whether allowed apps can manage members, see [Managing members from an app](/Teams/administration/#managing-members-from-an-app). Owner only, and alone in the request. |

A non-boolean value for a boolean field is a `400`.

Turning `require_2fa` on takes effect on the next request of each affected account. Until an account sets up 2FA, it can only sign in and set up 2FA, and other calls fail with `two_factor_required`. The caller and the owner need 2FA on their own accounts first, otherwise the call fails with `409` `conflict`.

### Delete a team

`DELETE /teams/:uid`, owner only, session only. The team's accounts are disabled, not deleted, and keep their files. The log stays readable to the owner.

## Seats

`GET /teams/:uid` answers, for the owner and admins:

```json
{ "uid": "…", "role": "owner", "seats": { "used": 12, "disabled": 2, "limit": 40 } }
```

`used` counts the team's accounts, disabled ones included. `limit` is the most the team may have, or `null` if it couldn't be read. The seat limit normally follows the owner's plan, unless the team has a fixed limit, and each seat's plan is decided separately. Nothing in the API sets either one, or reads the plan of a single account. See [Teams in Rate limits and quotas](/rate-limits-and-quotas/#teams) for the limits and the plans.

When the limit is reached, creating an account fails with `409` `seat_limit_reached` and `limit` in the body. Lowering a limit disables no one. The newest seats over it lose their allowance until there is room.

Each account on the team uses one seat, that is, one licence. The seat limit is the number of licences. Puter staff can set a team's limit and raise it.

Per account, [List accounts](#list-accounts) shows its state: `disabled` and `password_pending`.

## List accounts

`GET /teams/:uid/members`, any member. Query: `limit`, `cursor`, `includeTotal`, and `search` for usernames that contain a string.

The owner and admins get every account, including disabled ones:

```json
{
  "items": [
    {
      "username": "alice", "uuid": "…", "role": "member", "org_owned": true,
      "disabled": false, "password_pending": true, "twoFactor": false,
      "created_at": "2026-12-01T10:00:00Z"
    }
  ],
  "cursor": "…"
}
```

| Field | Meaning |
| -- | -- |
| `role` | `owner`, `admin` or `member`. |
| `org_owned` | `true` for a seat the team created. |
| `disabled` | The account is suspended. |
| `password_pending` | The account must choose a new password before it can continue, either after creation or after a reset. |
| `twoFactor` | The account has 2FA on. |

Other members get `username`, `org_owned`, `role` and `created_at`. An ordinary app gets only `username`, for active accounts, and only while the team's directory is open. A managing app acting for the owner or an admin gets the full list. To page through the directory with `ifVersion` or to look up one person, use [`puter.teams.listDirectory()`](/Teams/listDirectory/) and [`puter.teams.getDirectoryEntry()`](/Teams/getDirectoryEntry/).

## Create an account

```sh
curl -X POST https://api.puter.com/teams/$TEAM/members \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "username": "alice", "email": "alice@acme.example" }'
```

```json
{ "username": "alice", "temporary_password": "…" }
```

`POST /teams/:uid/members`, owner or admin, session only. `username` is required and `email` is optional. The account starts as an ordinary member. The temporary password is shown once, so deliver it to the person yourself. They must choose their own password at first sign-in.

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

All three are `POST`, owner or admin, session only, and an admin can only act on ordinary members and not on its own account. Resets share a limit of 20 a day. Each is recorded in the activity log, and Puter emails the person when the account has an address.

| Route | Does | Answer |
| -- | -- | -- |
| `/teams/:uid/members/:username/activation` | Issues another temporary password while the account still has a password change pending. `409` `conflict` when none is pending. | `{ "temporary_password": "…" }` |
| `/teams/:uid/members/:username/password-reset` | Issues a temporary password to a live account and ends its sessions. It stops working after 24 hours. Until the person picks a password, they can only sign in. | `{ "temporary_password": "…" }` |
| `/teams/:uid/members/:username/2fa-reset` | Clears the account's 2FA and ends its sessions. `409` `conflict` if it has none. | `{ "success": true }` |

`POST /teams/:uid/members/:username/email` with `{ "email": "…" }` sets the address of an account whose address isn't confirmed yet. An admin can use it on its own account.

## Disable and restore

`POST /teams/:uid/members/:username/disable` suspends a seat and ends its sessions. `POST .../enable` restores it. Owner or admin, session or managing app. An admin acts on ordinary members only. Both answer `{ "success": true }`.

A disabled account no longer costs the team a per-account charge, but the team still pays for the storage it holds. Disabling an admin's account removes its role, and restoring it doesn't give the role back. An account that Puter itself suspended can't be restored this way (`409` `conflict`).

## Delete an account

`DELETE /teams/:uid/members/:username`, owner or admin, session or managing app. The account must be disabled first, or the call fails with `409` `account_must_be_disabled_first`. The call starts permanent deletion, which removes the account's files and credentials and frees its username when it finishes. It can't be undone.

## Roles

`PUT /teams/:uid/members/:username/role`, owner only, session or managing app.

```sh
curl -X PUT https://api.puter.com/teams/$TEAM/members/alice/role \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "role": "admin" }'
```

`role` is `"admin"`, or `null` for an ordinary member. The answer is `{ "username": "alice", "role": "admin" }`. The owner can't be given a role (`409` `conflict`), and a disabled account has to be restored before it can become an admin (`409` `conflict`).

## Errors for account routes

| Status | `code` | Meaning |
| -- | -- | -- |
| 403 | `not_a_team_admin` | The caller is not the owner or an admin. |
| 403 | `not_the_team_owner` | The route, or the account it acts on (an admin), needs the owner. |
| 403 | `forbidden` | The caller tried to act on its own account, or isn't a session. |
| 404 | `team_not_found` | The team doesn't exist or the caller isn't on it. |
| 404 | `not_an_org_account` | No such account in this team's seats. |
| 404 | `not_a_team_member` | A role change named an account that isn't a member of this team. |
| 409 | `conflict` | The state doesn't allow it, or another change to the team is in progress. Retry. |
| 429 | `too_many_requests` | A rate limit was exceeded. |
