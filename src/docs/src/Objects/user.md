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
