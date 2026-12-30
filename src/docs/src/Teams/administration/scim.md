---
title: SCIM directory sync
description: Keep a team's accounts and groups in sync with an identity provider using SCIM 2.0.
platforms: [websites, apps, nodejs, workers]
---

A team's identity provider, such as Microsoft Entra ID or Okta, can create, update and turn off the team's accounts and fill its groups through SCIM 2.0. For the other routes, see the [Team administration API](/Teams/administration/).

<div class="info">The Teams API is in beta. Routes, fields and limits may change between releases.</div>

## Set up

The team needs an email domain that Puter has assigned to it, see [Domains and single sign-on](/Teams/administration/policies/#domains-and-single-sign-on). The owner then creates a key. The base URL for the provider is the API origin followed by `/scim/v2`, for example `https://api.puter.com/scim/v2`. Send the key as `Authorization: Bearer <key>`.

### Keys

Owner only, session only. A team has at most two keys, so one can be replaced without a gap.

| Route | Does |
| -- | -- |
| `POST /teams/:uid/scim/tokens` | Creates a key. The body can be `{ "assignsRoles": true }`, see [Roles](#roles). The answer has `token`, shown once, and `uid`, `lastFour`, `createdAt`, `lastUsedAt` and `assignsRoles`. |
| `GET /teams/:uid/scim/tokens` | Lists keys without their secret, with the `baseUrl`. |
| `DELETE /teams/:uid/scim/tokens/:id` | Revokes a key. `:id` is the key's `uid`. |

| Status | `code` | Meaning |
| -- | -- | -- |
| 400 | `bad_request` | `assignsRoles` isn't `true` or `false`. |
| 403 | `not_the_team_owner` | The caller isn't the owner. |
| 404 | `not_found` | No such key. |
| 409 | `team_domain_required` | The team has no assigned domain. |
| 409 | `scim_token_limit_reached` | The team has two keys. Revoke one first. |

Key changes are recorded in the activity log.

## Endpoints

| Route | Does |
| -- | -- |
| `GET /ServiceProviderConfig`, `/ResourceTypes`, `/ResourceTypes/:id`, `/Schemas`, `/Schemas/:id` | Discovery. |
| `GET /Users`, `POST /Users` | List and create users. |
| `GET`, `PUT`, `PATCH`, `DELETE /Users/:id` | Read, replace, change and remove a user. |
| `GET /Groups`, `POST /Groups` | List and create groups. |
| `GET`, `PUT`, `PATCH`, `DELETE /Groups/:id` | Read, replace, change and delete a group. |

All paths are under `/scim/v2`. Bodies are `application/scim+json` or `application/json`, up to 256 KB for users and 2 MB for groups. `GET /Users` and `GET /Groups` take `startIndex`, `count` (up to 200, default 100) and `filter`. Discovery routes return all their entries. Responses are `application/scim+json`.

```sh
curl -G https://api.puter.com/scim/v2/Users \
  --data-urlencode 'filter=userName eq "alice@acme.example"' \
  -H "Authorization: Bearer $SCIM_KEY"
```

## Other SCIM clients

Any client that speaks SCIM 2.0 can use the same endpoints. Puter has not tested every provider, and does not provide a Google Workspace integration.

1. Use the team's SCIM base URL, `https://api.puter.com/scim/v2`.
2. Send a key from [Keys](#keys) as `Authorization: Bearer <key>`. It is a bearer token, not a username and password.
3. Manage these resources: `Users` (with `active` to turn accounts off and on, and `roles` for the admin role, if the key was created with `assignsRoles`) and `Groups` (with `members`). Other resource types, bulk operations and sorting aren't supported, see [Not supported](#not-supported).
4. Map the client's user name to `userName` and the work email to `emails`, on one of the team's domains. Let the client find existing accounts with a `userName` eq filter.

## Users

A directory sees the team's own accounts only. The owner and accounts outside the team answer `404`.

| SCIM | Puter account |
| -- | -- |
| `id` | The account's uuid. |
| `userName` | Required, trimmed, up to 256 characters. |
| `emails` (work, otherwise primary) | The account's email, treated as confirmed. Without one, `userName` has to be the address. |
| `active` | `false` suspends the account and `true` restores it. |
| `externalId`, `displayName`, `name` | Stored and returned as sent, but only the `formatted`, `givenName` and `familyName` parts of `name`. An empty value clears the attribute. The team's owner and admins see the person's name in the Teams dashboard: `displayName`, else `name`. |
| `groups` | Read only. The directory's groups the user is in. |
| `roles` | The account's team role, see [Roles](#roles). |

The address has to be on one of the team's domains. Puter picks the username and never changes it. Other attributes, `password` included, are ignored.

- `POST /Users` answers `201` with a `Location` header. If the team already has the account, it is linked instead of created twice, and a provider can also find it with a `userName` filter. Creating an account that is already linked, active and has a confirmed address is `409` `uniqueness`.
- `PUT` needs `userName` and clears the optional profile fields it omits. It keeps the current email and suspension state when `emails` or `active` are omitted.
- `PATCH` takes `add`, `replace` and `remove` operations on paths such as `name.givenName` and `emails[type eq "work"].value`. `add` and `replace` can leave out `path` when `value` is an object. `remove` needs a path.
- Once a request is parsed and valid, turning an account off is applied first, so it stays in effect even if a later check on the username, email or role refuses the rest. Everything else is checked before it is written, so a refused request changes nothing more. The role is changed after the username and email, and the account is turned on last.
- `DELETE` answers `204`. It suspends the account and hides it from the directory, and keeps its files and its place in the team's account limit. Creating the address again restores it. The owner or an admin can delete a disabled ordinary seat for good from the [account routes](/Teams/administration/accounts/#delete-an-account). Only the owner can act on an admin.
- A user that has an `externalId` isn't taken over by a create with another one (`409`).
- An account that Puter suspended stays suspended (`403`), and while the owner is suspended, accounts can be turned off but not created or restored.
- The team's seat limit and the owner's verification (`403`) and the limit on new accounts (`429`) apply as they do to the owner.

Users can be filtered with `eq` on `userName`, `externalId`, `id` and `emails.value`. The email filter also accepts `emails`, `emails[type eq "work"]` and `emails[type eq "work"].value`.

## Roles

A user's `roles` is its team role: `[{ "value": "admin", "display": "Admin", "primary": true }]` for an admin, and absent for an ordinary member. Every key can read it. Only a key the owner created with `assignsRoles: true` can change it. The setting is fixed when the key is created: to change it, create the team's other key with the setting you want, move the provider to it and revoke the old one.

- `admin` is the only value, compared ignoring case. `primary`, `display` and `type` are ignored. Any other value, or an entry without `value`, is `400` `invalidValue`.
- `POST` and `PUT` set the role from `roles`. `[]` or `null` removes it. Leaving `roles` out keeps the current role, so a provider that doesn't manage roles never removes one.
- `PATCH` takes `add`, `replace` and `remove` of `roles` with a list, an object or the string `"admin"`. `remove` without a value removes the role, with a value only what it names. The paths `roles[value eq "admin"]` and `roles[primary eq true]` (as in `roles[primary eq "True"].value`) are accepted; other filters are `400` `invalidPath`. Paths such as `roles.display` change nothing.
- A key without `assignsRoles` that asks for a different role than the account has gets `403`, and nothing else in the request is applied. Sending the role the account already has is not a change.
- `active: false` removes the role whatever `roles` says in the same request.
- An account that is turned off can't be made an admin (`400` `invalidValue`). A request that turns an account on and makes it an admin does both: the account is turned on, then given the role.
- While the owner is suspended, the role can be removed but not given (`403`).
- Role changes follow the same rules as the owner's, and appear in the activity log as "Directory sync".

## Groups

A SCIM group is one of the team's [subteams](/Teams/administration/subteams/). The directory sees only the groups it made. A group made in the Teams dashboard is not listed, answers `404`, and can't be taken over by sending its name or id.

| SCIM | Puter group |
| -- | -- |
| `id` | The group's `uid`. |
| `displayName` | Its name. Unique among the directory's groups, compared ignoring case (`409` `uniqueness`). |
| `externalId` | Stored as sent and compared exactly. Unique per team (`409` `uniqueness`). |
| `members` | The group's members that are users here, by user `id`. Adding anyone else is a `400` that names them. |

- `POST`, `PUT` and `PATCH` apply fully or not at all. `PATCH` answers `204` and takes `add`, `remove` and `replace` of `members`, `displayName` and `externalId`, in the forms Entra ID and Okta send. `displayName` can't be removed (`400` `invalidValue`). Removing a member the group doesn't have, or adding one it has, isn't an error.
- `DELETE` deletes the group and its policy, and leaves its users.
- Lists can be filtered with `eq` on `displayName`, `externalId` and `id`. `excludedAttributes=members` leaves the members out.
- `POST` and `PUT` take at most 10,000 members. A `PATCH` has at most 1,000 operations, 10,000 members in an operation and 20,000 member references in total. A team has at most 500 groups and an account can be in 100 of them.
- Group writes have a budget of 100,000 units a minute for each key. A write costs one unit plus the member references it sends, and replacing the members or deleting a group also counts the current members. Past it the call fails with `429` and `Retry-After`.
- In the Teams dashboard, the description and policy of a directory group can be changed, but not its name or members.

## Errors and limits

Errors use the SCIM error schema, `urn:ietf:params:scim:api:messages:2.0:Error`, with `status`, `detail` and, where it applies, `scimType` (`invalidFilter`, `invalidPath`, `invalidSyntax`, `invalidValue`, `noTarget` or `uniqueness`).

| Status | Meaning |
| -- | -- |
| 400 | A body, filter or path isn't valid. |
| 401 | The key is missing or wrong. |
| 403 | The seat limit, the group or group-membership limit, a Puter suspension, an owner who doesn't meet the account-creation requirements, a suspended owner, or a role change with a key that can't make one. |
| 404 | No such user or group, or it isn't one the directory sees. |
| 409 | The address or `externalId` is already used, or a group name or `externalId` is taken (`uniqueness`). |
| 413 | A body is over its limit. |
| 415 | A body that isn't `application/scim+json` or `application/json`. |
| 429 | A rate limit was exceeded. See `Retry-After`. |
| 503 | Changes to the team are made one at a time and a request waited too long, or groups can't be used right now. See `Retry-After`. |

A key allows 500 requests in 10 seconds. Changes appear in the team's activity log as "Directory sync".

## Not supported

Bulk, sorting, ETags, password changes, `attributes` on users, nested groups, and filters other than the ones above or with an operator other than `eq`.
