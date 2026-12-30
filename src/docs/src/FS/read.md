---
title: puter.fs.read()
description: Read data from files in the user's own Puter file system.
platforms: [websites, apps, nodejs, workers]
---

Reads data from a file.

## Syntax

```js
puter.fs.read(path)
puter.fs.read(path, options)
puter.fs.read(options)
```

## Parameters

#### `path` (String) (required)

Path of the file to read, or its UID.
If `path` is not absolute, it will be resolved relative to the app's root directory. A relative name that looks like a UID is read as one; prefix it with `./` to address a file by that name.

#### `options` (Object) (optional)

An object with the following properties:

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String` | Path to the file to read. Required when passing options as the only argument. |
| `offset` | `Number` | The offset to start reading from. |
| `byte_count` | `Number` | The number of bytes to read from the offset. When omitted with `offset`, reads through the end of the file. |
| `version` | `String` | The `id` of a version from [`listVersions()`](/FS/listVersions/), to read that version instead of the current content. Needs write access to the file. |

## Return value

A `Promise` that will resolve to a `Blob` object containing the contents of the file.

## Errors

With `version`, the promise can reject with these codes:

| `code` | Meaning |
| --- | --- |
| `version_not_found` | The file has no version with that `id`. |
| `version_archived` | The version is in archive storage and can't be read. |
| `versions_unavailable` | Versions aren't kept for this file, for example because its owner has version history off. |
| `forbidden` | You can see the file but can't write to it. |
| `not_enabled` | [Versions](/FS/listVersions/) are off for your account or for the file's owner. |

## Examples

### Read a file

```html;fs-read
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            // (1) Create a random text file
            let filename = puter.randName() + ".txt";
            await puter.fs.write(filename, "Hello world! I'm a file!");
            puter.print(`"${filename}" created<br>`);

            // (2) Read the file and print its contents
            let blob = await puter.fs.read(filename);
            let content = await blob.text();
            puter.print(`"${filename}" read (content: "${content}")<br>`);
        })();
    </script>
</body>
</html>
```

### Read an earlier version

```js
const { items } = await puter.fs.listVersions('draft.txt');
const older = items.find((version) => !version.isCurrent);
if (older) {
    const blob = await puter.fs.read('draft.txt', { version: older.id });
    puter.print(await blob.text());
} else {
    puter.print('No earlier version yet.');
}
```
