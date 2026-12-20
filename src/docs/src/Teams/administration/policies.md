---
title: Policies, 2FA and domains
description: REST routes to limit what a team's accounts can use, and to read the team's sign-in domains.
platforms: [websites, apps, nodejs, workers]
---

A policy turns features off for a team's accounts and chooses which apps they can open. For who may call each route and for the shared conventions, see the [Team administration API](/Teams/administration/). To require two-factor authentication, see [Update a team](/Teams/administration/accounts/#update-a-team).

<div class="info">The Teams API is in beta. Routes, fields and limits may change between releases.</div>

## What a policy holds

Policies apply to the team's seats, admins included, and to the team's owner. All of them are held to the same layers, in the same order. Accounts outside the team are never limited.

| Key | Values |
| -- | -- |
| `ai`, `email`, `hosting`, `workers`, `apiTokens` | `true` or `false` |
| `sharing` | `"on"`, `"team"` (only with people in the team) or `"off"` |
| `publicLinks` | `true` or `false` |
| `apps` | `{ "mode": "all", "uids": [] }`, `{ "mode": "allow", "uids": [...] }` to let only the listed apps run, or `{ "mode": "block", "uids": [...] }` to let every app except them. At most 500 uids. |

A policy is set in layers: for the whole team, for a role (`admin` or `member`), for a [subteam](/Teams/administration/subteams/), or for one account. Each key takes the first value found in the account's layer, then its subteams', then its role's, then the team's, and otherwise it's allowed. The owner has no role, so no role's layer holds it. `apps` is taken whole from one layer. An account in several subteams gets the most permissive value of each key across them.

A subteam's layer covers everyone in the subteam: members, admins and the owner. Only the owner can change the `admin` role layer and the layer of an admin's account. An admin can change the team layer, which applies to admins too unless a more specific layer overrides it.

A layer the owner set on an admin is locked: the admin can't change or clear it, and a `PUT` or `DELETE` fails with `403` `team_policy_locked`. The owner clearing it unlocks it.

An admin of a subteam (see [Subteams](/Teams/administration/subteams/#subteam-admins)) can read that subteam's layer and set and clear the keys no manager set there, but only narrower than the team's: each key must allow nothing the team's layer doesn't. Otherwise the change fails with `403` `team_policy_exceeds_team` and the `key`. A key the owner or an admin set belongs to them: a subteam admin can't change it, and a change fails with `403` `team_policy_set_by_manager` and the `key`. When a subteam admin saves, the keys a manager set stay as they are, and its own `DELETE` clears only its own keys. A key a subteam admin set is narrowed to the role's and the team's values when an account's policy is resolved, so a rule the team tightens later still holds.

Existing shares, sites, workers and API tokens keep working when a feature is turned off. Public folders are the exception. They close to other people while `sharing` isn't `on` or `publicLinks` is `false`. Calls that need a disabled feature fail with `403` `team_feature_disabled` (with `feature`), and a blocked app with `403` `team_app_not_allowed`.

## Read policies

`GET /teams/:uid/policies` lists the layers that are set for the team, its roles and its accounts (not subteams), with `limit` (default 100), `cursor` and `includeTotal`:

```json
{
  "items": [
    { "scope": "team", "scopeId": null, "username": null, "policy": { "ai": false }, "updatedAt": 1766000000000 },
    { "scope": "user", "scopeId": "<uuid>", "username": "alice", "policy": { "apps": { "mode": "allow", "uids": ["app-…"] } }, "updatedAt": 1766000000500 }
  ],
  "apps": [{ "uid": "app-…", "name": "notes", "title": "Notes" }]
}
```

`GET /teams/:uid/members/:userUuid/policy` returns what an account actually gets, and where each value comes from:

```json
{ "policy": { "ai": false, "…": "…" }, "sources": { "ai": "team", "email": "default" }, "updatedAt": null, "apps": [] }
```

A layer of an account carries `setByOwner` (the owner set it last) and `locked` (the owner set it on an admin). A subteam's layer is at `GET /teams/:uid/subteams/:subteamUid/policies`, with `managerKeys` (the keys a manager set), `setBySubteamAdmin` (a subteam admin set any key) and `teamAllows`, the most a subteam admin may set.

## Change policies

Owner or admin, session only; a subteam's admins may also change their subteam's layer. The body is `{ "policy": { ... } }`. A `PUT` replaces the whole layer, and a `DELETE` clears it.

| Layer | Route |
| -- | -- |
| Team | `PUT`, `DELETE /teams/:uid/policies/team` |
| Role | `PUT`, `DELETE /teams/:uid/policies/role/admin` or `/role/member` |
| Account | `PUT`, `DELETE /teams/:uid/policies/user/:userUuid` |
| Group | `PUT`, `DELETE /teams/:uid/subteams/:subteamUid/policies` |

```sh
curl -X PUT https://api.puter.com/teams/$TEAM/policies/role/member \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "policy": { "ai": false, "sharing": "team" } }'
```

The answer is the layer after the change, in the shape above. To change only what you read, send the `updatedAt` you read as `ifUpdatedAt` (`null` for a layer that wasn't set). A layer that changed since fails with `409` `team_policy_conflict`.

A change can take a short time to apply everywhere. Each is recorded in the activity log as `policy_changed`.

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | An unknown key or value, an app that doesn't exist, or a layer that isn't named correctly. |
| 403 | `not_the_team_owner` | Only the owner can change what admins may do. |
| 403 | `team_policy_locked` | The owner set this layer on the admin, so only the owner changes it. |
| 403 | `team_policy_exceeds_team` | A subteam admin sent a key that allows more than the team's layer. `key` names it. |
| 403 | `team_policy_set_by_manager` | A subteam admin changed a key the owner or an admin set on the subteam. `key` names it. |
| 404 | `not_an_org_account` | The uuid isn't an account of this team. |
| 409 | `team_policy_conflict` | `ifUpdatedAt` is out of date. |
| 409 | `team_policy_unreadable` | The stored layer can't be read, so a subteam admin can't change it until the owner or an admin sets it again. |
| 503 | `team_policy_unavailable` | The policy of an account can't be read, so the account is refused instead of left unlimited. |

## Domains and single sign-on

`GET /teams/:uid/domains` lists the email domains Puter has assigned to the team, for the owner and admins, session only.

```json
{
  "items": [
    { "domain": "acme.example", "provider": "microsoft", "providerLabel": "<provider name>", "requireSso": true, "autoCreate": false, "maxSeats": null }
  ],
  "canAutoCreate": true,
  "seatLimit": 40
}
```

`provider` is a provider id such as `google`, `microsoft`, `apple` or `oidc:<name>`. It and `requireSso` are read only here. When `requireSso` is `true`, accounts with a confirmed address on the domain, and the team's own seats with an address on it, sign in with the provider and not with a password. The team's owner is exempt.

`PATCH /teams/:uid/domains/:domain` changes whether a first single sign-on from the domain creates an account in the team:

| Field | Meaning |
| -- | -- |
| `autoCreate` | `true` to create an account for a person who signs in with the provider for the first time. It needs an owner with a paid or corporate plan, otherwise `403` `team_plan_required` with `feature` set to `domainAutoCreate`, and an owner who can create accounts, see the errors of [Create an account](/Teams/administration/accounts/#create-an-account). |
| `maxSeats` | The number of accounts at which this stops, 1 up to the team's seat limit, or `null` for the limit. Otherwise `400` `bad_request`, or `503` `service_unavailable` if the seat limit can't be read. |

The answer is the domain, as listed above. An unknown domain is `404` `not_found`.
