---
title: puter.fs.listShared()
description: List the files and directories other users have shared with you.
platforms: [websites, apps, nodejs, workers]
---

This method lists what other Puter users have shared with you, a page at a time.

> **What an app can share.** An app never gets more reach than it was given. It
> can share its own AppData, and files the user specifically granted it, at up
> to the level of access it holds itself — so an app with read access can grant
> read, and nothing more. Files its user owns but never handed to the app stay
> out of reach, and `listShared()` shows an app only the shares it can reach.
> Shares an app creates are attributed to the user and carry `issuedByApp`, so
> the owner can tell them apart in [`getShares()`](/FS/getShares/) — and those
> are the only ones an app can list or withdraw on an item. An app can open an
> item to anyone with the link only in a folder the user allowed it for. See
> [Links an app makes](/FS/share/#links-an-app-makes).

## Syntax

```js
puter.fs.listShared()
puter.fs.listShared(options)
```

## Parameters

#### `options` (Object) (optional)

An object with the following properties:

| Option | Type | Description |
|--------|------|-------------|
| `limit` | `Number` | Maximum shares per page. |
| `cursor` | `String` | Continuation token from a previous page. |
| `includeTotal` | `Boolean` | Include the total count in the response. Defaults to `false`. |

## Return value

A `Promise` that resolves to an object with:

- `items` (Array) - The shares on this page. Each has `uid`, `mode`, `path`, `entryUid`, `isDir`, `name`, `type`, `thumbnail`, `owner`, `issuer`, `holder`, `modified` and `size`. A share row has no directory listing behind it, so `name`, `type` and `thumbnail` are carried on the row itself for rendering. An item shared with a team you belong to also has `holderTeam`, `{ uid, name, handle }`, and a `holder` of `null`; you can't leave it with [`unshare()`](/FS/unshare/), since the access is the team's. Items you shared with your own team, and team shares of items you own, are not listed. An item shared with you both directly and through a team appears once for each.
- `cursor` (String) - Pass to the next call to get the following page. **Present only while more pages remain.**
- `total` (Number) - Present only when `includeTotal` was set, and only when you are acting as the account: an app reads the page it was handed, not the size of everything else shared with you. An approximation even then: it counts the shares recorded for you, before the filtering described below, so it can be higher than the number of items paging actually yields. Treat it as a headline figure, not a count to reconcile against.

Iterate until `cursor` is absent rather than comparing `items.length` to `limit`. A page can come back short — items you can no longer see are filtered out after the page is read — while more pages still remain.

Items shared with you appear at a **masked path**, `/<owner>/<uid>/<name>`, where `<uid>` stands in for wherever the owner keeps the item. Pass that path back to any `puter.fs` method and it resolves normally; what it does not tell you is the folder the item lives in, or what sits beside it. Your own items are never listed here.

## Related

- [`puter.fs.share()`](/FS/share/) - Grant access
- [`puter.fs.getShares()`](/FS/getShares/) - See who can reach an item you manage

## Examples

### List everything shared with you

```html;fs-listShared
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            const page = await puter.fs.listShared({ includeTotal: true });
            puter.print(`About ${page.total} item(s) shared with you<br>`);
            for (const share of page.items) {
                puter.print(`${share.path} — ${share.mode} from ${share.issuer}<br>`);
            }
        })()
    </script>
</body>
</html>
```

### Page through every share

```js
let cursor;
const all = [];
do {
    const page = await puter.fs.listShared({ limit: 50, cursor });
    all.push(...page.items);
    cursor = page.cursor;
} while (cursor);
```

### Open a file someone shared with you

```js
const page = await puter.fs.listShared();
const shared = page.items.find((item) => !item.isDir);
if (shared) {
    const blob = await puter.fs.read(shared.path);
    puter.print(await blob.text());
}
```
