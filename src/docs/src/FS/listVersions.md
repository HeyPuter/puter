---
title: puter.fs.listVersions()
description: List the earlier versions of a file.
platforms: [websites, apps, nodejs, workers]
---

This method lists the versions of a file, newest first.

> **Availability.** This method is on for some accounts only. Where it's off, it rejects with `not_enabled`.

You need write access to the file. People who can only view it don't see earlier versions.

A file keeps its versions when you move, rename, or share it, up to the number that its new owner's account keeps. If you move a file into a folder where someone else has write access, or give someone write access to it, they can also read the versions from before that. To hand over only the current content, use [`copy()`](/FS/copy/). A copy starts without earlier versions.

How many earlier versions a file keeps is a [setting of its owner's account](/rate-limits-and-quotas/#earlier-versions). Older ones are deleted for good, and so are all of them when the owner turns version history off. Where it's off, this method rejects with `versions_unavailable`.

Earlier versions count towards the storage of the file's owner, so overwriting a file takes room for the new content next to the versions that are kept. They stop counting when the file is deleted for good, not while it is in Trash. Content that was replaced before the server kept versions for the owner may be listed but doesn't count. [`space()`](/FS/space/) says how much they take up.

## Syntax

```js
puter.fs.listVersions(path)
puter.fs.listVersions(path, options)
puter.fs.listVersions(options)
```

## Parameters

#### `path` (String) (required)

The file.
If `path` is not absolute, it will be resolved relative to the app's root directory.

#### `options` (Object) (optional)

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String` | The file. Required when passing options as the only argument, unless `uid` is given. |
| `uid` | `String` | The file, by UID. |
| `limit` | `Number` | Versions per page. Defaults to 50, at most 200. |
| `cursor` | `String` | The `cursor` of the previous page. |

## Return value

A `Promise` that resolves to an object with:

- `items` (Array) - The versions on this page.
- `cursor` (String) - Included if there are more pages to load.

Each version has:

- `id` (String) - Pass it to [`read()`](/FS/read/) or [`restoreVersion()`](/FS/restoreVersion/).
- `modified` (Number) - When the version was written, as a Unix time in seconds.
- `size` (Number) - Size in bytes.
- `isCurrent` (Boolean) - Whether this is the file's current content.
- `user` (Object) - `{ username }` of who wrote it, or `null` when unknown.
- `archived` (Boolean) - Whether the version is in archive storage, where it can't be read.

Moving or copying another file onto this one drops the replaced file's versions.

## Errors

A rejection carries `{ message, code }`.

| `code` | Meaning |
| --- | --- |
| `versions_unavailable` | Versions aren't kept for this file, for example because its owner has version history off. |
| `bad_request` | The path is a folder. |
| `subject_does_not_exist` | No such item, or you can't see it. |
| `forbidden` | You can see the file but can't write to it. |
| `NO_PATH_OR_UID` | No file was named. |
| `too_many_requests` | Over a [rate limit](/rate-limits-and-quotas/#filesystem). |
| `not_enabled` | This feature is off for your account or for the file's owner. |

## Examples

### Print the versions of a file

```html;fs-list-versions
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            await puter.fs.write('draft.txt', 'First draft');
            await puter.fs.write('draft.txt', 'Second draft');

            const { items } = await puter.fs.listVersions('draft.txt');
            for (const version of items) {
                const who = version.user?.username ?? 'unknown';
                puter.print(`${version.size} bytes by ${who}${version.isCurrent ? ' (current)' : ''}<br>`);
            }
        })();
    </script>
</body>
</html>
```
