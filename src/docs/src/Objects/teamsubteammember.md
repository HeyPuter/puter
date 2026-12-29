---
title: TeamSubteamMember
description: The TeamSubteamMember object containing information about a member of a subteam.
---

The `TeamSubteamMember` object contains information about a member of a subteam, returned by [`puter.teams.listSubteamMembers()`](/Teams/listSubteamMembers/).

## Attributes

#### `uuid` (String)

The member's unique account identifier. Unlike the username, it never changes.

#### `username` (String)

The member's Puter username.

#### `addedAt` (Number)

When the member was added to the subteam, in milliseconds since the epoch.

#### `name` (String | null)

The person's name, as in [`TeamMember`](/Objects/teammember/). Sent to the team's owner and admins, in their own session only.

#### `email` (String | null)

The account's email address, as in [`TeamMember`](/Objects/teammember/). Sent to the team's owner and admins, in their own session only.

#### `role` (String)

`'admin'` if the account is an admin of the subteam, otherwise `null`. Sent in a user's own session only.

#### `teamRole` (String)

What the account is in the team: `'owner'`, `'admin'` or `'member'`. Sent in a user's own session only.
