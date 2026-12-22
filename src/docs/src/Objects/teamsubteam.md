---
title: TeamSubteam
description: The TeamSubteam object containing information about a subteam of a team.
---

The `TeamSubteam` object contains information about a subteam, a named group of a team's members, returned by [`puter.teams.listSubteams()`](/Teams/listSubteams/) and [`puter.teams.getSubteam()`](/Teams/getSubteam/).

## Attributes

#### `uid` (String)

The subteam's unique identifier. Pass this to [`puter.teams.getSubteam()`](/Teams/getSubteam/) and [`puter.teams.listSubteamMembers()`](/Teams/listSubteamMembers/).

#### `name` (String)

The subteam's name, 1 to 256 characters. Two subteams of a team can have the same name.

#### `managedBy` (String)

`team` for a subteam made in the [Teams dashboard](https://puter.com/#teams), or `directory` for one the team's identity provider keeps in sync. The name and members of a `directory` subteam change only in the identity provider.

#### `description` (String)

The subteam's description, up to 500 characters, or `null` if it has none.

#### `memberRole` (String)

In a user's own session, when the subteams of one account are listed, or from [`getSubteam()`](/Teams/getSubteam/): `'admin'` if that account (for `getSubteam()`, the caller) is an admin of the subteam, otherwise `null`. Missing elsewhere.

#### `memberCount` (Number)

How many accounts are in the subteam. For an app, suspended accounts and accounts that haven't set their password yet aren't counted, as [`puter.teams.listSubteamMembers()`](/Teams/listSubteamMembers/) leaves them out.

#### `version` (Number)

A number that goes up with every change to the subteam, including a member added or removed.

#### `createdAt` (Number)

When the subteam was made, in milliseconds since the epoch.

#### `updatedAt` (Number)

When the subteam or its members last changed, in milliseconds since the epoch.
