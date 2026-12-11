---
title: puter.fs.copy()
description: Copy files or directories in the user's own Puter file system.
platforms: [websites, apps, nodejs, workers]
---

Copies a file or directory from one location to another.

## Syntax

```js
puter.fs.copy(source, destination)
puter.fs.copy(source, destination, options)
puter.fs.copy(options)
```

## Parameters

#### `source` (String) (Required)

The path or UID of the file or directory to copy.

#### `destination` (String) (Required)

The path or UID of the destination directory. If destination is a directory then the file or directory will be copied into that directory using the same name as the source file or directory. If the destination is a file, we overwrite if overwrite is `true`, otherwise we error.

Relative paths resolve against the app's root directory. A relative name that looks like a UID is read as one; prefix it with `./` to address a file by that name.

#### `options` (Object) (Optional)

The options for the `copy` operation. The following options are supported:

| Option | Type | Description |
|--------|------|-------------|
| `source` | `String` | Path to the file or directory to copy. Required when passing options as the only argument. |
| `destination` | `String` | Path to the destination. Required when passing options as the only argument. |
| `overwrite` | `Boolean` | Whether to overwrite the destination file or directory if it already exists. Defaults to `false`. |
| `newName` | `String` | The new name to use for the copied file or directory. Defaults to `undefined`. |
| `dedupeName` | `Boolean` | Whether to deduplicate the file or directory name if it already exists. Defaults to `false`. |

## Return value

A `Promise` that will resolve to the [`FSItem`](/Objects/fsitem) object of the copied file or directory.

## Errors

If the source file or directory does not exist, the promise will be rejected with an error.

If the destination already holds an item other than the source whose name differs from the new name only by accents or emoji, such as `😀.txt` for `😁.txt`, that item is never replaced. With `overwrite: true` the promise rejects with a `conflict` error, and otherwise with `item_with_same_name_exists`. To copy the item under a new name instead, set `dedupeName: true`.

Calls that copy a directory to the same destination with `overwrite: true` at the same time run one after the other. A call that waits more than 5 seconds for an earlier one rejects with a `conflict` error.

If a directory is deleted while a copy is writing into it, the promise rejects with a `conflict` or `dest_does_not_exist` error.

## Examples

### Copy a file

```html;fs-copy
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
    (async () => {
        // (1) Create a random text file
        let filename = puter.randName() + '.txt';
        await puter.fs.write(filename, 'Hello, world!');
        puter.print(`Created file: "${filename}"<br>`);

        // (2) create a random directory
        let dirname = puter.randName();
        await puter.fs.mkdir(dirname);
        puter.print(`Created directory: "${dirname}"<br>`);

        // (3) Copy the file into the directory
        puter.fs.copy(filename, dirname).then((file)=>{
            puter.print(`Copied file: "${filename}" to directory "${dirname}"<br>`);
        }).catch((error)=>{
            puter.print(`Error copying file: "${error}"<br>`);
        });
    })()
    </script>
</body>
</html>
```
