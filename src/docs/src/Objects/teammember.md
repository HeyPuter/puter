---
title: TeamMember
description: The TeamMember object containing an account of a Puter team, as the team owner and admins see it.
---

The `TeamMember` object contains one account of a Puter team, as the team owner and admins see it. [`puter.teams.listMembers()`](/Teams/listMembers/), [`puter.teams.disableMember()`](/Teams/disableMember/), [`puter.teams.enableMember()`](/Teams/enableMember/) and [`puter.teams.setMemberRole()`](/Teams/setMemberRole/) return it.

## Attributes

#### `uuid` (String)

The account's identifier. It stays the same when the user changes their username, so store it instead of the username. Every member method takes it.

#### `username` (String)

The account's Puter username.

#### `name` (String | null)

The person's name, as the team's directory sync sent it. `null` when it sent none, or when the team didn't create the account. Sent in the owner's or an admin's own session only.

#### `email` (String | null)

The email address of an account the team created, otherwise `null`. Sent in the owner's or an admin's own session only.

#### `role` (String)

What the account is in the team: `owner`, `admin` or `member`.

#### `orgOwned` (Boolean)

`true` for an account the team created and pays for.

#### `disabled` (Boolean)

Whether the account is disabled.

#### `passwordPending` (Boolean)

`true` until the account sets its own password.

#### `twoFactor` (Boolean)

Whether the account has two-factor authentication.

#### `createdAt` (Number)

When the account joined the team, in epoch milliseconds.
