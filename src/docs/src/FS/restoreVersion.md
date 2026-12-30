---
title: puter.fs.restoreVersion()
description: Make an earlier version of a file the current one.
platforms: [websites, apps, nodejs, workers]
---

This method makes an earlier version of a file the current one.

> **Availability.** This method is on for some accounts only. Where it's off, it rejects with `not_enabled`.

The content it replaces stays in the version list as the newest earlier version and [counts towards storage](/FS/listVersions/), so the owner can need room for the restored content as well. If the file then has more earlier versions than [its owner keeps](/rate-limits-and-quotas/#earlier-versions), the oldest is deleted. You need write access to the file.

## Syntax

```js
puter.fs.restoreVersion(path, version)
puter.fs.restoreVersion(options)
```

## Parameters

#### `path` (String) (required)

The file.
If `path` is not absolute, it will be resolved relative to the app's root directory.

#### `version` (String) (required)

The `id` of a version from [`listVersions()`](/FS/listVersions/).

#### `options` (Object) (optional)

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String` | The file. |
| `uid` | `String` | The file, by UID. |
| `version` | `String` | The version `id`. |

## Return value

A `Promise` that resolves to the file, as a plain object with `uid`, `name`, `path`, `size` and `modified`, like the ones [`readdir()`](/FS/readdir/) returns. It doesn't have the methods of an [`FSItem`](/Objects/fsitem/).

## Errors

A rejection carries `{ message, code }`.

| `code` | Meaning |
| --- | --- |
| `NO_PATH_OR_UID` | No file was named. |
| `invalid_request` | `version` wasn't given. |
| `version_not_found` | The file has no version with that `id`. |
| `version_archived` | The version is in archive storage and can't be read. |
| `versions_unavailable` | Versions aren't kept for this file, for example because its owner has version history off. |
| `bad_request` | The path is a folder. |
| `subject_does_not_exist` | No such item, or you can't see it. |
| `forbidden` | You can see the file but can't write to it. |
| `conflict` | The file was moved or renamed while it was being restored. Try again. |
| `storage_limit_reached` | The restored content doesn't fit in the owner's storage. |
| `too_many_requests` | Over a [rate limit](/rate-limits-and-quotas/#filesystem). |
| `not_enabled` | This feature is off for your account or for the file's owner. |

## Examples

### Go back to the previous version

```html;fs-restore-version
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            await puter.fs.write('draft.txt', 'First draft');
            await puter.fs.write('draft.txt', 'Second draft');

            const { items } = await puter.fs.listVersions('draft.txt');
            const previous = items.find((version) => !version.isCurrent);

            await puter.fs.restoreVersion('draft.txt', previous.id);
            const blob = await puter.fs.read('draft.txt');
            puter.print(await blob.text());
        })();
    </script>
</body>
</html>
```
