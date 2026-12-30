---
title: puter.fs.getMetadata()
description: Read the metadata values of a file or folder.
platforms: [websites, apps, nodejs, workers]
---

This method returns the metadata of a file or folder.

You need read access to the file.

> **Availability.** This method is on for some accounts only. Where it's off, it rejects with `not_enabled`.

## Syntax

```js
puter.fs.getMetadata(path)
puter.fs.getMetadata(options)
```

## Parameters

#### `path` (String) (required)

The file to read the metadata of.
If `path` is not absolute, it will be resolved relative to the app's root directory.

#### `options` (Object) (optional)

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String` | The file. Required when passing options as the only argument, unless `uid` is given. |
| `uid` | `String` | The file, by UID. |

## Return value

A `Promise` that resolves to an object with:

- `values` (Object) - The values, by field name.
- `embedded` (Array) - Names of the values that come from inside the file, such as a photo's camera.

JPEG, PNG, WebP and TIFF images can fill these fields from the metadata inside them: `title`, `description`, `tags`, `creator`, `credit`, `copyright`, `dateTaken`, `camera`, `city`, `region`, `country`, `width` and `height`. A value set with [`setMetadata()`](/FS/setMetadata/) takes priority over the one inside the file.

A photo's own XMP properties show up under their own names, with a lowercase first letter. A `Department` property fills `department`. These are the properties of a namespace that no metadata standard, camera maker or photo program owns. A standard field wins a clash. Properties with a name that can't be a field name, very long values and positions are left out, and a file gets at most 30 of these fields.

## Errors

A rejection carries `{ message, code }`.

| `code` | Meaning |
| --- | --- |
| `subject_does_not_exist` | No such item, or you can't see it. |
| `forbidden` | You can see the file but can't read it. |
| `NO_PATH_OR_UID` | No file was named. |
| `too_many_requests` | Over a [rate limit](/rate-limits-and-quotas/#filesystem). |
| `not_enabled` | This feature is off for your account or for the file's owner. |

## Examples

### Print every value

```html;fs-get-metadata
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            await puter.fs.write('harbour.txt', 'Notes from the harbour');
            await puter.fs.setMetadata('harbour.txt', { title: 'Harbour at dawn' });

            const { values } = await puter.fs.getMetadata('harbour.txt');
            for (const [name, value] of Object.entries(values)) {
                puter.print(`${name}: ${value}<br>`);
            }
        })();
    </script>
</body>
</html>
```
