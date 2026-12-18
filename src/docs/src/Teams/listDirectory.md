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
- A page object `{ items, cursor, total, version }` when using `cursor`, `includeTotal` or `ifVersion` in `options`. `items` is an array of [`TeamDirectoryEntry`](/Objects/teamdirectoryentry/) objects, `cursor` is present only when there are more pages, `total` is present only when `includeTotal` is `true`, and `version` is the directory's version when the page was read: a non-negative integer no larger than `Number.MAX_SAFE_INTEGER`. A server that doesn't keep a version leaves `version` out and ignores `ifVersion`.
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

The directory has a `version`, a number that grows when the list may have changed: when a member joins, leaves, is disabled, enabled or suspended, activates their account, changes their username, or gets or loses the admin role, and when the directory is switched off or on. It can also grow when nothing you can see changed.

The version is a hint for when to read again, not a guarantee. To keep a copy of the list:

- Poll with `ifVersion` set to the version you last read, one poll at a time. The call is cheap while the version is the same.
- When the result is a page, read the remaining pages and keep the smallest `version` among them, so a change made while you were reading shows up on the next poll.
- If a page has no `version`, keep polling without `ifVersion` until every page of a full read has one.
- Read the whole list now and then anyway, for example every few minutes. A change can occasionally be missed, and only a full read catches it.
- A `team_not_found` error means the directory was switched off, the team was deleted, or the user left the team. Drop your copy and stop polling. Other errors, such as `too_many_requests` or a network failure, can be retried later with the same version.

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
const POLL_MS = 30_000;
const FULL_READ_MS = 10 * 60_000;

let members = [];
let known = null; // the version `members` was read at, when every page had one
let lastFullRead = 0;
let stopped = false;

// Reads every page, starting from `first` when a poll already returned it.
async function readAll(teamUid, first) {
    let page = first ?? await puter.teams.listDirectory(teamUid, { cursor: null });
    let items = page.items;
    let version = page.version;
    while (page.cursor) {
        page = await puter.teams.listDirectory(teamUid, { cursor: page.cursor });
        items = items.concat(page.items);
        version = version === undefined || page.version === undefined
            ? undefined
            : Math.min(version, page.version);
    }
    members = items;
    known = version ?? null;
    lastFullRead = Date.now();
}

async function poll(teamUid) {
    if (known === null || Date.now() - lastFullRead > FULL_READ_MS) {
        return readAll(teamUid);
    }
    const result = await puter.teams.listDirectory(teamUid, { ifVersion: known });
    if (!result.unchanged) await readAll(teamUid, result);
}

async function watch(teamUid) {
    while (!stopped) {
        try {
            await poll(teamUid);
        } catch (error) {
            if (error.code === 'team_not_found') {
                // Switched off, deleted, or no longer the user's team.
                members = [];
                known = null;
                stopped = true;
                return;
            }
            // Transient: keep the copy and try again on the next round.
            console.warn('Directory poll failed:', error);
        }
        // The next poll starts only after this one finished.
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
}

const [team] = await puter.teams.list();
watch(team.uid);
```
