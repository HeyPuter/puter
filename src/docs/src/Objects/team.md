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

#### `isOwner` (Boolean)

Whether the current user is the team owner.

#### `role` (String)

What the current user is in the team: `owner`, `admin` or `member`. An admin manages the team's accounts and settings. Billing, admins and deleting the team belong to the owner.

#### `directoryEnabled` (Boolean)

Whether the directory setting is on, which lets apps use the Teams API for this team.

#### `appsManageEnabled` (Boolean)

Whether the team owner lets apps manage the team's members. See [Manage members from an app](/Teams/appManagement/). Only the team owner and admins get this field.

#### `createdAt` (String)

When the team was created, in `YYYY-MM-DDTHH:MM:SSZ` format.
