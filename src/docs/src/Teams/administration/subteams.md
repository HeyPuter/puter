---
title: Subteams
description: REST routes to create subteams of a team's accounts and change their members.
platforms: [websites, apps, nodejs, workers]
---

A subteam is a named set of a team's accounts, such as "Design" or "Support". A subteam holds accounts, never other subteams. [Policies](/Teams/administration/policies/) can be set for a subteam. For who may call each route and for the shared conventions, see the [Team administration API](/Teams/administration/).

<div class="info">The Teams API is in beta. Routes, fields and limits may change between releases.</div>

A subteam has the shape described in [`TeamSubteam`](/Objects/teamsubteam/). Its members are [`TeamSubteamMember`](/Objects/teamsubteammember/) objects.

## Read subteams

These routes are read by any member of the team, and by apps for the member they act for once the team opens its directory. Each has a `puter.teams` page.

| Route | Method |
| -- | -- |
| `GET /teams/:uid/subteams` | [`listSubteams()`](/Teams/listSubteams/) |
| `GET /teams/:uid/subteams/:subteamUid` | [`getSubteam()`](/Teams/getSubteam/) |
| `GET /teams/:uid/subteams/:subteamUid/members` | [`listSubteamMembers()`](/Teams/listSubteamMembers/) |

An owner's or admin's own session sees every subteam and each member's `disabled`, `passwordPending`, `name` and `email`. Members and apps see only the subteams the member is in. `GET /teams/:uid/subteams` also takes `name`, and `member=<account uuid>`, which a member can only set to their own uuid. Only the owner and admins can filter by `externalId`.

## Create, rename and delete

Owner or admin, session only.

| Route | Body | Answer |
| -- | -- | -- |
| `POST /teams/:uid/subteams` | `name`, optional `description` | The new subteam. |
| `PATCH /teams/:uid/subteams/:subteamUid` | `name` and/or `description` | The subteam. |
| `DELETE /teams/:uid/subteams/:subteamUid` | none | `{ "success": true }` |

```sh
curl -X POST https://api.puter.com/teams/$TEAM/subteams \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "name": "Support", "description": "Customer support" }'
```

`name` is 1 to 256 characters and `description` up to 500. Both are trimmed and normalized. A description can have line breaks and tabs, and other control characters and bidirectional overrides are refused with `400` `bad_request`. Two subteams made in the team can share a name. Deleting a subteam deletes its membership and its policy, and leaves the accounts alone.

A subteam that a team's identity provider made through [SCIM](/Teams/administration/scim/) has `managedBy: "directory"`. Its name, members and deletion belong to the provider, and changing them fails with `409` `subteam_managed_by_directory`. Its description and policy can still change.

## Change members

Owner or admin, session only, or an admin of the subteam ([below](#subteam-admins)). Only accounts that are in the team can be added, the owner and admins included.

| Route | Does |
| -- | -- |
| `PUT /teams/:uid/subteams/:subteamUid/members/:userUuid` | Adds an account. |
| `DELETE /teams/:uid/subteams/:subteamUid/members/:userUuid` | Removes an account. |
| `POST /teams/:uid/subteams/:subteamUid/members/batch` | Adds and removes up to 100 accounts. |

The single-account routes answer with one result and the batch with `{ "results": [...] }`, one for each distinct uuid, additions first and then removals:

```sh
curl -X POST https://api.puter.com/teams/$TEAM/subteams/$SUBTEAM/members/batch \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "add": ["<uuid>", "<uuid>"], "remove": ["<uuid>"] }'
```

```json
{ "results": [
  { "userUuid": "…", "op": "add", "status": "added" },
  { "userUuid": "…", "op": "add", "status": "refused", "code": "not_a_team_member" },
  { "userUuid": "…", "op": "remove", "status": "not_member" }
] }
```

`status` is `added`, `already_member`, `removed`, `not_member` or `refused`. A refusal has a `code` of `not_a_team_member` or `subteam_limit_reached`. The batch applies what it can. A batch that names something that isn't an account uuid, names more than 100 accounts, or lists a uuid in both `add` and `remove` is a `400` `bad_request` and changes nothing. Removing an account that isn't in the subteam is `not_member`. For the single-account routes, a refusal is an error instead of a result, `404` `not_a_team_member` or `409` `subteam_limit_reached`.

## Subteam admins

The owner or an admin can make a subteam's member its admin, directory subteams included:

| Route | Body | Answer |
| -- | -- | -- |
| `PATCH /teams/:uid/subteams/:subteamUid/members/:userUuid` | `{ "role": "admin" }` or `{ "role": null }` | `{ "userUuid": "…", "role": "admin" }` |

`puter.teams.setSubteamMemberRole(uid, subteamUid, userUuid, role)` calls it. An account that isn't in the subteam is `404` `not_a_subteam_member`. The role ends when the account leaves the subteam or the team.

A subteam admin who isn't a team admin, in its own session:

- adds and removes accounts of its subteam with the [member routes](#change-members). It can't add or remove the owner, a team admin or another admin of the subteam, which is `403` `not_a_team_admin` (a refused result in a batch). It can remove itself. It can't change the members of a directory subteam.
- reads and narrows its subteam's [policy](/Teams/administration/policies/).
- picks accounts with `GET /teams/:uid/subteams/:subteamUid/candidates`, which the owner and admins can read too. It takes `limit`, `cursor`, `includeTotal` and `search` (by username) and answers the team's accounts as `{ "uuid", "username", "role", "inSubteam" }`, with `role` the team role (`owner`, `admin` or `member`). `puter.teams.listSubteamCandidates(uid, subteamUid, options)` returns the same.
- can't make, rename or delete a subteam, change a role, or reach another subteam.

A session's member rows carry `role` (`"admin"` or `null`) and `teamRole` (`owner`, `admin` or `member`), a subteam list by member (`member=`) carries `memberRole` on each subteam, and `GET /teams/:uid/subteams/:subteamUid` carries the caller's `memberRole`. Apps get none of these.

A subteam admin can add ordinary members to its subteam, so if a team admin gave the subteam wider access than the team, the subteam admin decides who gets it.

## Limits and errors

| Limit | Value |
| -- | -- |
| Subteams per team | 500 |
| Subteams of one team an account can be in | 100 |
| Accounts per batch | 100 |

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | A field isn't valid, or `externalId` was sent. It is set only by directory sync. |
| 403 | `not_a_team_admin` | The caller is not the owner or an admin, or is a subteam admin doing more than managing its subteam's members. |
| 404 | `team_not_found` | The team doesn't exist, or the caller isn't on it. |
| 404 | `subteam_not_found` | The subteam doesn't exist in this team, or a member isn't in it. |
| 404 | `not_a_subteam_member` | A role was set for an account that isn't in the subteam. |
| 404 | `not_a_team_member` | An account to add isn't a member of the team. |
| 409 | `subteam_limit_reached` | A subteam or account limit is reached. `limit` has the number. |
| 409 | `subteam_managed_by_directory` | The subteam belongs to the identity provider. |
| 403 | `team_plan_required` | The team's plan doesn't include subteams. `feature` is `subteams`. |
| 409 | `team_busy` | Other changes were in progress. Retry. |
| 409 | `subteam_partial_change` | A change stopped partway. Read the subteam again and retry. |
| 503 | `team_feature_unavailable` | Subteams can't be used right now. `feature` is `subteams`. Retry later. |

Changes count against the shared change limit, reads against the read limit.
