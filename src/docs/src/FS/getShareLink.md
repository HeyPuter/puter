---
title: puter.fs.getShareLink()
description: Build a link that shows a file on Puter, for the people the file is shared with.
platforms: [websites, apps, nodejs, workers]
---

Builds a link that shows a file on Puter.

The link has the form `https://puter.com/app/<appName>?file=<uid>`. Send it to whoever the file is shared with. Following it signs them in if needed, then opens Files on Puter with the file selected. It doesn't open the app.

The link carries no access of its own. It works for the file's owner, for anyone the file was shared with through [`share()`](/FS/share/), and for any signed-in account once the file is open to **anyone with the link**. For everyone else, Puter says the file wasn't found.

## Syntax

```js
puter.fs.getShareLink(item)
puter.fs.getShareLink(item, appName)
puter.fs.getShareLink(options)
```

## Parameters

#### `item` (String) (required)

The file, as a path or a UID. If a path is not absolute, it is resolved relative to the app's root directory. Directories are refused.

#### `appName` (String) (optional)

The name of the app the link is for. It goes in the link's path. Defaults to the app the code is running in. Outside a Puter app it's required.

#### `options` (Object) (optional)

An object with the following properties:

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String` | The file. Required when passing options as the only argument, unless `uid` is given. |
| `appName` | `String` | The name of the app the link is for. Same as the `appName` argument. |
| `uid` | `String` | The file, by UID. Can be used instead of `path`. |

## Return value

A `Promise` that resolves to the link, as a string. It is built on the file's UID, so renaming or moving the file does not break it.

## Errors

| `code` | Meaning |
| --- | --- |
| `field_missing` | Neither a path nor a UID was given. |
| `app_name_required` | No `appName` was given, and the code is not running inside a Puter app. |
| `not_a_file` | The item is a directory. |

A file that does not exist, or that you cannot see, rejects the way [`stat()`](/FS/stat/) does.

## What the recipient sees

Files opens on the recipient's Puter at the folder the file is in, with the file selected. A file shared with them directly shows in their Shared folder. They can open it from there with any app, and get the access they have to it, so a file shared read-only opens read-only.

## Related

- [`puter.fs.share()`](/FS/share/) - Grant access, or open the file to anyone with the link
- [`puter.fs.getReadURL()`](/FS/getReadURL/) - A URL that reads the file's bytes without signing in

## Examples

### Link to a shared file

```html;fs-getShareLink
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            await puter.fs.write('notes.txt', 'Meeting notes');
            // Anyone signed in who has the link may read it (paid plans).
            await puter.fs.share('notes.txt', { anyone: true }, 'read');

            const link = await puter.fs.getShareLink('notes.txt', 'editor');
            puter.print(`Show on Puter: <a href="${link}" target="_blank">${link}</a>`);
        })()
    </script>
</body>
</html>
```

### Send a collaborator a link to a file

```js
await puter.fs.share('draft.md', 'friend@example.com', 'write');
const link = await puter.fs.getShareLink('draft.md');
```
