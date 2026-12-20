---
title: puter.teams.list()
description: Get the current user's team information.
platforms: [websites, apps, nodejs, workers]
---

Get the current user's team information.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

It resolves to one page of teams. If the user is not on a team, the page's `items` is empty.

The team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams) for the team to be returned to your app. An app that can manage teams also gets the teams whose owner lets apps manage them. See [Manage members from an app](/Teams/appManagement/).

## Syntax

```js
puter.teams.list()
puter.teams.list(options)
```

## Parameters

#### `options` (Object) (optional)

An object with the following optional properties:

| Option | Type | Description |
|--------|------|-------------|
| `limit` | `Number` | Most teams in the page. Defaults to 50, up to 200. |
| `cursor` | `String` | The `cursor` of the previous page, to get the next one. |
| `stream` | `Boolean` | If `true`, the method returns an async iterator of pages instead of a promise, for use with `for await ... of`. |
| `includeTotal` | `Boolean` | If `true`, the page includes `total`, the count of teams across all pages. |

## Return value

A `Promise` that resolves to a page object `{ items, cursor, total }`. `items` is an array of [`Team`](/Objects/team/) objects. The page includes `cursor` if there are more pages to load, and `total` only when `includeTotal` is `true`.

With `stream: true`, the method returns an async iterator of page objects instead.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `options` contains `offset`, which is not supported. Use `cursor` instead. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `scoped_token_not_allowed` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Examples

### List the teams the user is on

```html;teams-list
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            const { items: teams } = await puter.teams.list();

            if (teams.length === 0) {
                puter.print('You are not on a team.');
                return;
            }

            for (const team of teams) {
                puter.print(`${team.name ?? team.handle ?? 'Unnamed team'}<br>`);
                puter.print(`uid: ${team.uid}<br>`);
                puter.print(`role: ${team.role}<br>`);
                puter.print(`directory open to apps: ${team.directoryEnabled}<br><br>`);
            }
        })();
    </script>
</body>
</html>
```
