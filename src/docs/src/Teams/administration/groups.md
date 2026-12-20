---
title: Groups
description: REST routes to create groups of a team's accounts and change their members.
platforms: [websites, apps, nodejs, workers]
---

A group, called a subteam in the API, is a named set of a team's accounts, such as "Design" or "Support". A group holds accounts, never other groups. [Policies](/Teams/administration/policies/) can be set for a group. For who may call each route and for the shared conventions, see the [Team administration API](/Teams/administration/).

<div class="info">The Teams API is in beta. Routes, fields and limits may change between releases.</div>

A group has the shape described in [`TeamSubteam`](/Objects/teamsubteam/). Its members are [`TeamSubteamMember`](/Objects/teamsubteammember/) objects.

## Read groups

These routes are read by any member of the team, and by apps for the member they act for once the team opens its directory. Each has a `puter.teams` page.

| Route | Method |
| -- | -- |
| `GET /teams/:uid/subteams` | [`listSubteams()`](/Teams/listSubteams/) |
| `GET /teams/:uid/subteams/:subteamUid` | [`getSubteam()`](/Teams/getSubteam/) |
| `GET /teams/:uid/subteams/:subteamUid/members` | [`listSubteamMembers()`](/Teams/listSubteamMembers/) |

An owner's or admin's own session sees every group and each member's `disabled` and `passwordPending`. Members and apps see only the groups the member is in. `GET /teams/:uid/subteams` also takes `name`, and `member=<account uuid>`, which a member can only set to their own uuid. Only the owner and admins can filter by `externalId`.

## Create, rename and delete

Owner or admin, session only.

| Route | Body | Answer |
| -- | -- | -- |
| `POST /teams/:uid/subteams` | `name`, optional `description` | The new group. |
| `PATCH /teams/:uid/subteams/:subteamUid` | `name` and/or `description` | The group. |
| `DELETE /teams/:uid/subteams/:subteamUid` | none | `{ "success": true }` |

```sh
curl -X POST https://api.puter.com/teams/$TEAM/subteams \
  -H "Authorization: Bearer $PUTER_TOKEN" -H "Content-Type: application/json" \
  -d '{ "name": "Support", "description": "Customer support" }'
```

`name` is 1 to 256 characters and `description` up to 500. Both are trimmed and normalized. A description can have line breaks and tabs, and other control characters and bidirectional overrides are refused with `400` `bad_request`. Two groups made in the team can share a name. Deleting a group deletes its membership and its policy, and leaves the accounts alone.

A group that a team's identity provider made through [SCIM](/Teams/administration/scim/) has `managedBy: "directory"`. Its name, members and deletion belong to the provider, and changing them fails with `409` `subteam_managed_by_directory`. Its description and policy can still change.

## Change members

Owner or admin, session only, or an admin of the group ([below](#group-admins)). Only accounts that are in the team can be added, the owner and admins included.

| Route | Does |
| -- | -- |
| `PUT /teams/:uid/subteams/:subteamUid/members/:userUuid` | Adds an account. |
| `DELETE /teams/:uid/subteams/:subteamUid/members/:userUuid` | Removes an account. |
| `POST /teams/:uid/subteams/:subteamUid/members/batch` | Adds and removes up to 100 accounts. |

The single-account routes answer with one result and the batch with `{ "results": [...] }`, one for each distinct uuid, additions first and then removals:

```sh
curl -X POST https://api.puter.com/teams/$TEAM/subteams/$GROUP/members/batch \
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

`status` is `added`, `already_member`, `removed`, `not_member` or `refused`. A refusal has a `code` of `not_a_team_member` or `subteam_limit_reached`. The batch applies what it can. A batch that names something that isn't an account uuid, names more than 100 accounts, or lists a uuid in both `add` and `remove` is a `400` `bad_request` and changes nothing. Removing an account that isn't in the group is `not_member`. For the single-account routes, a refusal is an error instead of a result, `404` `not_a_team_member` or `409` `subteam_limit_reached`.

## Group admins

The owner or an admin can make a group's member its admin, directory groups included:

| Route | Body | Answer |
| -- | -- | -- |
| `PATCH /teams/:uid/subteams/:subteamUid/members/:userUuid` | `{ "role": "admin" }` or `{ "role": null }` | `{ "userUuid": "…", "role": "admin" }` |

`puter.teams.setSubteamMemberRole(uid, subteamUid, userUuid, role)` calls it. An account that isn't in the group is `404` `not_a_subteam_member`. The role ends when the account leaves the group or the team.

A group admin who isn't a team admin, in its own session:

- adds and removes accounts of its group with the [member routes](#change-members). It can't add or remove the owner, a team admin or another admin of the group, which is `403` `not_a_team_admin` (a refused result in a batch). It can remove itself. It can't change the members of a directory group.
- reads and narrows its group's [policy](/Teams/administration/policies/).
- picks accounts with `GET /teams/:uid/subteams/:subteamUid/candidates`, which the owner and admins can read too. It takes `limit`, `cursor`, `includeTotal` and `search` (by username) and answers the team's accounts as `{ "uuid", "username", "role", "inSubteam" }`, with `role` the team role (`owner`, `admin` or `member`). `puter.teams.listSubteamCandidates(uid, subteamUid, options)` returns the same.
- can't make, rename or delete a group, change a role, or reach another group.

A session's member rows carry `role` (`"admin"` or `null`) and `teamRole` (`owner`, `admin` or `member`), a group list by member (`member=`) carries `memberRole` on each group, and `GET /teams/:uid/subteams/:subteamUid` carries the caller's `memberRole`. Apps get none of these.

A group admin can add ordinary members to its group, so if a team admin gave the group wider access than the team, the group admin decides who gets it.

## Limits and errors

| Limit | Value |
| -- | -- |
| Groups per team | 500 |
| Groups of one team an account can be in | 100 |
| Accounts per batch | 100 |

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | A field isn't valid, or `externalId` was sent. It is set only by directory sync. |
| 403 | `not_a_team_admin` | The caller is not the owner or an admin, or is a group admin doing more than managing its group's members. |
| 404 | `team_not_found` | The team doesn't exist, or the caller isn't on it. |
| 404 | `subteam_not_found` | The group doesn't exist in this team, or a member isn't in it. |
| 404 | `not_a_subteam_member` | A role was set for an account that isn't in the group. |
| 404 | `not_a_team_member` | An account to add isn't a member of the team. |
| 409 | `subteam_limit_reached` | A group or account limit is reached. `limit` has the number. |
| 409 | `subteam_managed_by_directory` | The group belongs to the identity provider. |
| 409 | `conflict` | Other changes were in progress. Retry. |
| 503 | `subteams_unavailable` | Groups can't be used right now. Retry later. |

Changes count against the shared change limit, reads against the read limit.
