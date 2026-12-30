---
title: puter.fs.scanMetadata()
description: Read the metadata inside images that are already in a folder.
platforms: [websites, apps, nodejs, workers]
---

This method reads the metadata inside the JPEG, PNG, WebP and TIFF images already in a folder and its subfolders, such as the camera, date and title of a photo.

> **Availability.** This method is on for some accounts only. Where it's off, it rejects with `not_enabled`.

Call it for images that were in the folder before you started using [metadata](/FS/getMetadata/). You need write access to the folder. The images are read in the background, so values appear some time after the promise resolves.

## Syntax

```js
puter.fs.scanMetadata(folder)
puter.fs.scanMetadata(options)
```

## Parameters

#### `folder` (String) (required)

The folder.
If `folder` is not absolute, it will be resolved relative to the app's root directory.

#### `options` (Object) (optional)

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String` | The folder. |
| `uid` | `String` | The folder, by UID. |

## Return value

A `Promise` that resolves to `{ queued: true }`.

## Errors

A rejection carries `{ message, code }`.

| `code` | Meaning |
| --- | --- |
| `dest_is_not_a_directory` | The path is a file. |
| `subject_does_not_exist` | No such folder, or you can't see it. |
| `forbidden` | You can see the folder but can't write to it. |
| `NO_PATH_OR_UID` | No folder was named. |
| `insufficient_funds` | The user has no [usage credit](/rate-limits-and-quotas/#usage-credit) left. |
| `too_many_requests` | Over a [rate limit](/rate-limits-and-quotas/#filesystem). |
| `not_enabled` | This feature is off for your account or for the folder's owner. |

## Examples

### Scan a folder of photos

```html;fs-scan-metadata
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            const dir = puter.randName();
            await puter.fs.mkdir(dir);

            const result = await puter.fs.scanMetadata(dir);
            puter.print(`Queued: ${result.queued}`);
        })();
    </script>
</body>
</html>
```
