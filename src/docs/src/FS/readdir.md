---
title: puter.fs.readdir()
description: List files and directories in the user's own Puter file system.
platforms: [websites, apps, nodejs, workers]
---

Reads the contents of a directory, returning an array of items (files and directories) within it.

This method is useful for listing all items in a specified directory in the Puter cloud storage.

## Syntax

```js
puter.fs.readdir(path)
puter.fs.readdir(path, options)
puter.fs.readdir(options)
```

## Parameters

#### `path` (String)

The path to the directory to read.
If `path` is not absolute, it will be resolved relative to the app's root directory.

#### `options` (Object) (optional)

An object with the following properties:

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String` | The path to the directory to read. Required when passing options as the only argument. |
| `recursive` | `Boolean` | If `true`, the contents of subdirectories are listed too. Defaults to `false`. |
| `depth` | `Number` | How many levels to descend when `recursive` is `true`. Defaults to `10`, which is also the maximum. |
| `sortBy` | `String` | Sort field. One of `name`, `modified`, `type`, or `size`. Default is `name`. With `recursive`, sorting by `name` orders by full path, so each directory's contents stay together. The other fields sort across the whole subtree. |
| `sortOrder` | `String` | Either `asc` or `desc`. Default is `asc`. |
| `limit` | `Number` | Maximum number of entries to return. |
| `cursor` | `String \| null` | Opts into paginated results. Pass `null` for the first page, then the `cursor` from each page to fetch the next one. The cursor pins the sort, so later pages must not request a different `sortBy` or `sortOrder`. |
| `offset` | `Number` | Skips the given number of entries. Prefer `cursor` for paging through large directories. On a `recursive` listing, `offset` is ignored when a `cursor` is passed. Start with `offset`, then follow the returned `cursor`. |
| `includeTotal` | `Boolean` | If `true`, the paginated result includes a `total` count of all entries in the directory. |
| `stream` | `Boolean` | If `true`, the method returns an async iterator of page objects instead of a promise, for use with `for await ... of`. Combine with `limit` to control the page size, or `cursor` to resume from a previous page. Cannot be combined with `offset`. With `includeTotal`, only the first page carries `total`. |
| `uid` | `String` | The UID of the directory to read. |
| `customMetadata` | `Boolean` | If `true`, each item you can read has `customMetadata`, its [metadata](/FS/setMetadata/) values by field name. It's left out of an item you can't read, and of every item if metadata is off for your account or the folder's owner. With `limit` or `offset`, pass `cursor` as well, `null` for the first page, or the call is rejected with `bad_request`. Defaults to `false`. |

## Return value

A `Promise` that resolves to an array of [`FSItem`](/Objects/fsitem/) objects (files and directories) within the specified directory.

Each item carries `is_shared`: `true` when it has been shared with someone, `false` when it has not, and `null` for items that are not yours. Only shares on the item itself count — the children of a folder you shared report `false`, since the share lives on the folder. Use [`getShares()`](/FS/getShares/) on an item to see who can reach it, including access inherited from a parent.

When the request includes `cursor` (even `null`) or `includeTotal`, or is `recursive` with a `limit` or `offset`, the promise instead resolves to a page object:

- `items` (Array): The [`FSItem`](/Objects/fsitem/) objects on this page.
- `cursor` (String) (optional): Present while more pages exist; pass it to the next call.
- `total` (Number) (optional): Total entry count, present when `includeTotal` was set.

With `customMetadata`, a page has at most 1,000 items and ends early once they carry 4 MB of metadata. `cursor` is there while more items follow, so don't take a short page for the last one.

Without pagination params, the full listing is returned as a plain array.

With `stream: true`, the method returns an async iterator of page objects instead:

```js
for await (const page of puter.fs.readdir({ path: './large-dir', stream: true })) {
    for (const item of page.items) {
        console.log(item.name);
    }
}
```

## Examples

### List files with their metadata

```js
const items = await puter.fs.readdir('photos', { customMetadata: true });
for (const item of items) {
    puter.print(`${item.name}: ${item.customMetadata?.title ?? ''}<br>`);
}
```

### Read a directory

```html;fs-readdir
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        puter.fs.readdir('./').then((items) => {
            // print the path of each item in the directory
            puter.print(`Items in the directory:<br>${items.map((item) => item.path)}<br>`);
        }).catch((error) => {
            puter.print(`Error reading directory: ${error}`);
        });
    </script>
</body>
</html>
```
