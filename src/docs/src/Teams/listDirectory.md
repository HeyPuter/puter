---
title: puter.teams.listDirectory()
description: Get the list of members of a team.
platforms: [websites, apps, nodejs, workers]
---

Get the list of members of a team.

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The current user must be a member of the team, and the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams).

## Syntax

```js
puter.teams.listDirectory(uid)
puter.teams.listDirectory(uid, options)
```

## Parameters

#### `uid` (String) (required)

The team's `uid`, from [`puter.teams.list()`](/Teams/list/).

#### `options` (Object) (optional)

An object with the following optional properties:

| Option | Type | Description |
|--------|------|-------------|
| `limit` | `Number` | Maximum number of items to return in a single call. |
| `cursor` | `String` | A pagination cursor from a previous call. Pass the `cursor` value returned by the previous page to fetch the next one. |
| `stream` | `Boolean` | If `true`, the method returns an async iterator of pages instead of a promise, for use with `for await ... of`. |
| `includeTotal` | `Boolean` | If `true`, the result includes a `total` count of every item across all pages. |
| `ifVersion` | `Number` | A `version` from an earlier page. While the directory is still at that version, the call resolves to `{ unchanged: true, version }` without the list. See [Watch for changes](#watch-for-changes). |

## Return value

A `Promise` that resolves to either:

- An array of [`TeamDirectoryEntry`](/Objects/teamdirectoryentry/) objects, or
- A page object `{ items, cursor, total, version }` when using `cursor`, `includeTotal` or `ifVersion` in `options`. `items` is an array of [`TeamDirectoryEntry`](/Objects/teamdirectoryentry/) objects, `cursor` is present only when there are more pages, `total` is present only when `includeTotal` is `true`, and `version` is the directory's version when the page was read.
- `{ unchanged: true, version }` when `ifVersion` equals the directory's current version.

With `stream: true`, the method returns an async iterator of page objects instead. `ifVersion` can't be combined with `stream`.

## Errors

A rejection carries an `Error` with a `code`:

| Code | Meaning |
| -- | -- |
| `invalid_request` | `uid` is empty, `options` contains `offset`, which is not supported (use `cursor` instead), or `ifVersion` isn't a non-negative integer or is combined with `stream`. |
| `token_missing` | The user is not signed in. |
| `token_auth_failed` | The user's session is invalid. |
| `forbidden` | Called with a scoped access token. |
| `account_is_not_verified` | The user's email has not been confirmed. |
| `team_not_found` | The team does not exist, the user is not a member, or the directory setting is off. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits & Quotas](/rate-limits-and-quotas/). |

## Watch for changes

The directory has a `version`, a number that grows whenever the list changes. That happens when a member joins, leaves, is disabled, enabled or suspended, activates their account, changes their username, or gets or loses the admin role, and when the directory is switched off or on.

To keep a copy of the list up to date, poll with `ifVersion` set to the version you last read. The call is cheap while nothing changed. When the result is a page, read every page again and keep the smallest `version` among them, so a change made while you were reading shows up on the next poll. A `team_not_found` error means the directory was switched off, the team was deleted, or the user left the team. Read the whole list now and then anyway, in case a change was missed.

## Examples

### Pick a colleague from a team's directory

```html;teams-directory
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <select id="colleagues"><option>Loading…</option></select>
    <button id="pick">Pick</button>
    <script>
        const select = document.getElementById('colleagues');

        (async () => {
            const [team] = await puter.teams.list();
            if (!team) {
                select.innerHTML = '<option>You are not on a team</option>';
                return;
            }

            // Off by default, and the usual reason the list comes back empty.
            if (!team.directoryEnabled) {
                select.innerHTML = '<option>Directory is closed to apps</option>';
                return;
            }

            const entries = await puter.teams.listDirectory(team.uid);
            select.innerHTML = '';
            for (const { username, uuid } of entries) {
                const option = document.createElement('option');
                // Store the uuid: it survives a username change.
                option.value = uuid;
                option.textContent = username;
                select.append(option);
            }
        })();

        document.getElementById('pick').addEventListener('click', () => {
            const option = select.selectedOptions[0];
            if (option) puter.print(`${option.textContent} → ${option.value}<br>`);
        });
    </script>
</body>
</html>
```

### Keep a copy of the directory up to date

```js
let known = null;
let members = [];

async function readAll(teamUid) {
    let items = [];
    let version = Infinity;
    let cursor = null;
    do {
        const page = await puter.teams.listDirectory(teamUid, { cursor });
        items = items.concat(page.items);
        version = Math.min(version, page.version);
        cursor = page.cursor ?? null;
    } while (cursor);
    members = items;
    known = version;
}

async function poll(teamUid) {
    if (known === null) return readAll(teamUid);
    const result = await puter.teams.listDirectory(teamUid, { ifVersion: known });
    if (!result.unchanged) await readAll(teamUid);
}

const [team] = await puter.teams.list();
await readAll(team.uid);
setInterval(() => poll(team.uid), 30_000);
```
