---
title: Team
description: The Team object containing information about a Puter team.
---

The `Team` object contains information about a Puter team, returned by [`puter.teams.list()`](/Teams/list/).

## Attributes

#### `uid` (String)

The team's unique identifier. Pass this to [`puter.teams.listDirectory()`](/Teams/listDirectory/).

#### `name` (String)

The team's display name, or `null` if it has none.

#### `handle` (String)

The team's short handle, or `null` if it has none. The handle can change, so store the `uid` instead.

#### `role` (String)

What the current user is in the team: `owner`, `admin` or `member`. The team owner's `role` is `owner`. An admin manages the team's accounts and settings. Billing, admins and deleting the team belong to the owner.

#### `directoryEnabled` (Boolean)

Whether the directory setting is on, which lets apps use the Teams API for this team.

#### `require2fa` (Boolean)

Whether the team's accounts, its admins and its owner must use two-factor authentication.

#### `features` (Object)

Which of the team's features it can use. Each key is a feature, and its value is `available`, `plan_required` (the team's plan doesn't include it) or `unavailable` (not offered yet). The keys are `subteams`, `policies`, `directorySync`, `domains`, `domainAutoCreate`, `activityLog`, `activityExport`, `activityHolds` and `appManagement`. Every member gets this field.

#### `appsManageEnabled` (Boolean)

Whether the team owner lets apps manage the team's members. See [Manage members from an app](/Teams/appManagement/). Only the team owner and admins get this field.

#### `seats` (Object)

The accounts the team created. Only the team owner and admins get this field.

| Field | Type | Description |
| -- | -- | -- |
| `used` | `Number` | How many there are, suspended ones included. |
| `disabled` | `Number` | How many of them are suspended. |
| `limit` | `Number` | The most the team may have, or `null` when there's no limit. |
| `unlimited` | `Boolean` | Whether the team has no limit. |
| `domainOnly` | `Boolean` | Whether new accounts must use one of the team's email domains. |
| `offDomainAccounts` | `Number` | How many accounts use an address outside the team's domains. Not always present. |

#### `createdAt` (Number)

When the team was created, in epoch milliseconds.
