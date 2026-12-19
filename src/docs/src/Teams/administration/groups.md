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

The owner and admins see every group and each member's `disabled` and `passwordPending`. A member sees the groups they are in. `GET /teams/:uid/subteams` also takes `member=<account uuid>`, `name` and, for the owner and admins, `externalId`.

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

`name` is 1 to 256 characters and `description` up to 500. Both are trimmed, and control characters and bidirectional overrides are refused with `400` `bad_request`. Two groups made in the team can share a name. Deleting a group deletes its membership and its policy, and leaves the accounts alone.

A group that a team's identity provider made through [SCIM](/Teams/administration/scim/) has `managedBy: "directory"`. Its name, members and deletion belong to the provider, and changing them fails with `409` `subteam_managed_by_directory`. Its description and policy can still change.

## Change members

Owner or admin, session only. Only accounts that are in the team can be added, the owner and admins included.

| Route | Does |
| -- | -- |
| `PUT /teams/:uid/subteams/:subteamUid/members/:userUuid` | Adds an account. |
| `DELETE /teams/:uid/subteams/:subteamUid/members/:userUuid` | Removes an account. |
| `POST /teams/:uid/subteams/:subteamUid/members/batch` | Adds and removes up to 100 accounts. |

The single-account routes answer with one result and the batch with `{ "results": [...] }`, in the order sent:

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

`status` is `added`, `already_member`, `removed`, `not_member` or `refused`. A refusal has a `code` of `not_a_team_member` or `subteam_limit_reached`. The batch applies what it can. A batch that names something that isn't an account uuid, or more than 100 accounts, is a `400` `bad_request` and changes nothing. For the single-account routes, a refusal is an error instead of a result, `404` `not_a_team_member` or `409` `subteam_limit_reached`.

## Limits and errors

| Limit | Value |
| -- | -- |
| Groups per team | 500 |
| Groups of one team an account can be in | 100 |
| Accounts per batch | 100 |

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | A field isn't valid, or `externalId` was sent. It is set only by directory sync. |
| 403 | `not_a_team_admin` | The caller is not the owner or an admin. |
| 404 | `team_not_found` | The team doesn't exist, or the caller isn't on it. |
| 404 | `subteam_not_found` | The group doesn't exist in this team, or a member isn't in it. |
| 404 | `not_a_team_member` | The account isn't a member of the team. |
| 409 | `subteam_limit_reached` | A group or account limit is reached. `limit` has the number. |
| 409 | `subteam_managed_by_directory` | The group belongs to the identity provider. |
| 409 | `conflict` | Other changes were in progress. Retry. |
| 503 | `subteams_unavailable` | Groups can't be used right now. Retry later. |

Changes count against the shared change limit, reads against the read limit.
