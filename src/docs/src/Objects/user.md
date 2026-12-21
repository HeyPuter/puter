---
title: User
description: The User object containing Puter user details.
---

The `User` object contains Puter user details.

## Attributes

#### `uuid` (String)

A string containing the unique identifier of the user.

#### `username` (String)

A string containing the username of the user.

#### `email_confirmed` (Boolean)

A boolean value indicating whether the user's email address has been confirmed.

#### `actual_free_storage` (Number)

A number value containing the user's free storage.

#### `app_name` (String)

A string containing the current active app.

#### `created_ts` (Number)

A number value indicating when the user's account was created, in seconds since the Unix epoch. Only returned to user tokens; apps acting on a user's behalf do not receive it.

#### `is_temp` (Boolean)

A boolean value indicating whether the user's account is temporary.

#### `last_activity_ts` (Number)

A number value indicating the user's last active timestamp.

#### `paid_storage` (Number)

A number value indicating the amount of paid storage.

#### `referral_code` (String)

A string containing the user's referral code.

#### `requires_email_confirmation` (Boolean)

A boolean value indicating whether the user's account needs email confirmation.

#### `senderEmail` (String)

The email address to use when your app sends mail for the user, such as the Reply-To of a message. For an account a team created, it's the user's Puter mail address, `<username>@puter.email`. For any other account, it's the user's email address once they've confirmed it. It's missing when there's no address to use. Apps get it only after the user gives them access to their email with [`puter.perms.request('email')`](/Perms/request/).

#### `subscribed` (Boolean)

A boolean value indicating whether the user is subscribed.

#### `teamPolicy` (Object)

What the user's team lets this account do. Accounts that a team created have it, and so does a team's owner, who is held to what the team sets for everyone. For any other account it's missing and nothing is limited. Use it to hide the parts of your app that the user can't use.

| Attribute | Type | Description |
|-----------|------|-------------|
| `ai` | `Boolean` | Whether the account can use the [AI](/AI/) functions. |
| `sharing` | `String` | Who the account can share with. One of `'on'` (anyone), `'team'` (only people in the team), or `'off'` (nobody). |
| `publicLinks` | `Boolean` | Whether the account can share with anyone who has the link. |
| `email` | `Boolean` | Whether the account can send [email](/Email/). |
| `hosting` | `Boolean` | Whether the account can create and change [websites](/Hosting/). |
| `workers` | `Boolean` | Whether the account can create and deploy [workers](/Workers/). |
| `apiTokens` | `Boolean` | Whether the account can create API tokens. |

A call that uses something the team turned off rejects with the code `team_feature_disabled`. If the team doesn't allow your app, every call your app makes for the user rejects with the code `team_app_not_allowed`.
