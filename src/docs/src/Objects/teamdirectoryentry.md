---
title: TeamDirectoryEntry
description: The TeamDirectoryEntry object containing information about a team member.
---

The `TeamDirectoryEntry` object contains information about a team member, returned by [`puter.teams.listDirectory()`](/Teams/listDirectory/) and [`puter.teams.getDirectoryEntry()`](/Teams/getDirectoryEntry/).

## Attributes

#### `username` (String)

The member's Puter username.

#### `uuid` (String)

The member's unique account identifier. Unlike the username, it never changes.

#### `role` (String)

What the member is in the team: `owner`, `admin` or `member`. An admin manages the team's accounts and settings. Billing, admins and deleting the team belong to the owner.
