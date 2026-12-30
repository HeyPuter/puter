---
title: puter.fs.setMetadata()
description: Set metadata such as a title or tags on files and folders.
platforms: [websites, apps, nodejs, workers]
---

This method sets metadata, such as a title or tags, on one or more files and folders.

> **Availability.** This method is on for some accounts only. Where it's off, it rejects with `not_enabled`.

Any file or folder can hold any field, so there is nothing to declare first. A folder's values are its own and don't apply to what is inside it.

You need write access to each file. Metadata is stored by Puter next to the file, so setting it does not change the file's contents. A downloaded original still contains whatever metadata is inside the file, including values you changed or cleared here.

To react when metadata changes, [subscribe to `meta` events](/Events/subjects/#watching-metadata).

## Syntax

```js
puter.fs.setMetadata(path, changes)
puter.fs.setMetadata(paths, changes)
puter.fs.setMetadata(options)
```

## Parameters

#### `path` (String | Array) (required)

The file to change, or an array of up to 500 files.
If `path` is not absolute, it will be resolved relative to the app's root directory.

#### `changes` (Object) (required)

The fields to change, by name. Fields you don't name keep their values. Every key in this object is a field name, and you can use your own.

- A field name starts with a letter and has up to 64 letters, digits, `_` or `-`. Names are case-sensitive. The names `name`, `kind`, `modified`, `size` and `isDir` are reserved, since [`search()`](/FS/search/) uses them for the file itself.
- `changes` has to name at least one field. An empty string or an empty array clears a field, like `null`.
- The standard fields have set types. `width` and `height` are numbers, `tags` is an array, `dateTaken` is a `YYYY-MM-DD` date, and the others listed under [`getMetadata()`](/FS/getMetadata/) are text.
- Other fields keep the type of the value you give. A value is a string of up to 2,000 characters, a finite number, a boolean, or an array of up to 200 strings of up to 128 characters each.
- `null` clears the field. For a value that comes from inside the file, clearing hides it.
- An array replaces the current list. To edit the list instead, pass `{ add, remove }`, such as `{ tags: { add: ['boats'] } }`.

A file holds at most 100 fields and 32 KB of metadata. All its fields together can have at most 300 values, where each string in an array is one value and strings that differ only in case count once, and 15,000 characters of different words.

The files of one call can hold at most 25,000 values and 4 MB of metadata together, counted after the change and including what they had before. That is 50 values each for 500 files. A call over that rejects with `metadata_too_large` and changes nothing, so name fewer files per call.

#### `options` (Object) (optional)

An object with the following properties, as an alternative to the two arguments above:

| Option | Type | Description |
|--------|------|-------------|
| `path` | `String \| Array` | The file, or files. |
| `changes` | `Object` | The fields to change. |
| `uid` | `String \| Array` | The file, or files, by UID. Can be used instead of `path`. |

## Return value

For one file, a `Promise` that resolves to an object with:

- `path` (String) - Path of the file.
- `uid` (String) - UID of the file.
- `values` (Object) - All of the file's metadata values after the change.

For an array, the `Promise` resolves to an array with one object per file. A file that could not be changed has `error`, `{ code, message }`, instead of `values`, and the other files are still changed. A failed item that couldn't be found, or that you can't write to, only has the `path` or `uid` you named it by. One that was found but whose change was refused, as with `metadata_too_large`, has both. Check each item for `error`.

## Errors

The promise rejects with `{ message, code }` when the one file you named couldn't be changed, or when the call itself isn't valid. In an array call, `invalid_metadata` for a standard field's type, `metadata_too_large`, `subject_does_not_exist`, `forbidden`, `conflict` and `not_enabled` can apply to single items.

| `code` | Meaning |
| --- | --- |
| `invalid_metadata` | A field name or value isn't allowed, doesn't match a standard field's type, or `{ add, remove }` was used on a field that isn't a list. The message names the field. |
| `metadata_too_large` | The file, or the files of the call together, would go over one of the limits described under `changes`. |
| `subject_does_not_exist` | No such item, or you can't see it. |
| `forbidden` | You can see the file but can't write to it. |
| `conflict` | The file's metadata kept changing while this call was saving. Try again. |
| `NO_PATH_OR_UID` | No file was named. |
| `invalid_request` | `changes` is missing or isn't an object. |
| `bad_request` | The list of files is empty or has more than 500. |
| `too_many_requests` | Over a [rate limit](/rate-limits-and-quotas/#filesystem). |
| `not_enabled` | This feature is off for your account or for the file's owner. |

## Examples

### Set a title and tags

```html;fs-set-metadata
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            await puter.fs.write('harbour.txt', 'Notes from the harbour');

            const result = await puter.fs.setMetadata('harbour.txt', {
                title: 'Harbour at dawn',
                tags: ['water', 'boats'],
                city: 'Valencia',
            });
            puter.print(`Title: ${result.values.title}<br>`);

            // Add one tag and remove another.
            const updated = await puter.fs.setMetadata('harbour.txt', {
                tags: { add: ['morning'], remove: ['boats'] },
            });
            puter.print(`Tags: ${updated.values.tags.join(', ')}<br>`);
        })();
    </script>
</body>
</html>
```

### Tag several files at once

```js
const items = await puter.fs.setMetadata(['harbour.jpg', 'hill.jpg'], {
    tags: { add: ['summer'] },
});
const failed = items.filter((item) => item.error);
```

### Change everything that matches

To change every file with some value, such as renaming a tag, find them all with [`search()`](/FS/search/) first and then change up to 500 at a time. As the search is over by then, it doesn't matter that changed files stop matching it.

```js
// Waits while a rate limit is reached.
const patiently = async (call) => {
    for (;;) {
        try {
            return await call();
        } catch (error) {
            if (error.code !== 'too_many_requests') throw error;
            await new Promise((resolve) => setTimeout(resolve, 15_000));
        }
    }
};

const renameTag = async (path, from, to) => {
    const uids = [];
    let page;
    do {
        const cursor = page?.cursor;
        page = await patiently(() => puter.fs.search({
            path,
            where: { tags: from },
            customMetadata: true,
            limit: 200,
            // Files edited meanwhile move to the end, which is still to come.
            sortBy: 'modified',
            sortOrder: 'asc',
            cursor,
        }));
        for (const { uid, customMetadata } of page.items) {
            // The search finds `Boats` for `boats` as well.
            if (customMetadata?.tags?.includes(from)) uids.push(uid);
        }
    } while (page.cursor);

    const failed = [];
    for (let i = 0; i < uids.length; i += 500) {
        const items = await patiently(() => puter.fs.setMetadata({
            uid: uids.slice(i, i + 500),
            changes: { tags: { add: [to], remove: [from] } },
        }));
        failed.push(...items.filter((item) => item.error));
    }
    return { found: uids.length, failed, indexing: page.indexing };
};

const result = await renameTag('photos', 'boats', 'ships');
puter.print(`Renamed on ${result.found - result.failed.length} files`);
```

If it stops halfway, or `indexing` is `true` because some files may not have been found yet, run it again. It only changes what still has the old tag. Another spelling of the tag, such as `Boats`, is a change of its own. For any other field, search for the old value and set the new one, such as `where: { city: 'Valencia' }` and `{ city: 'Porto' }`.

Each user can make this many calls a minute in your app:

| | Paid | Free | Anonymous |
| --- | --- | --- | --- |
| `search()` | 300 | 150 | 60 |
| Files found, at 200 a page | 60,000 | 30,000 | 12,000 |
| `setMetadata()`, counted together with moves, renames and deletes | 1,200 | 900 | 600 |

See [rate limits](/rate-limits-and-quotas/#filesystem) for the hourly limit on changes.
