---
title: puter.fs.searchCounts()
description: Count the matches of a file search and the values they have.
platforms: [websites, apps, nodejs, workers]
---

This method counts what a [`search()`](/FS/search/) finds, both in total and by field value. Use it to show a total and filters next to the results, or to suggest field names and values while someone types.

> **Availability.** This method is on for some accounts only. Where it's off, it rejects with `not_enabled`.

It takes the same `query`, `path` and `where` as `search()` and follows the same access rules. An app has to pass `path`.

## Syntax

```js
puter.fs.searchCounts(query)
puter.fs.searchCounts(query, options)
puter.fs.searchCounts(options)
```

## Parameters

#### `query` (String)

Words to look for, as for [`search()`](/FS/search/). Can be empty when `path`, `where`, `fieldPrefix` or `valuePrefix` is given.

#### `options` (Object) (optional)

| Option | Type | Description |
|--------|------|-------------|
| `query` | `String` | Same as the `query` argument. |
| `path` | `String` | Folder to count in, including its subfolders. You need read access to it. |
| `where` | `Object` | Conditions that all have to match. See [Filtering](/FS/search/#filtering). |
| `fields` | `Array` | Up to 10 metadata field names, or `kind`, to count the values of. `[]` counts only the total. |
| `valuePrefix` | `String` | Count only the values of `fields` that start with this text. See [Suggestions while typing](#suggestions-while-typing). |
| `fieldPrefix` | `String` | Get the field names in use that start with this text, without counts. See [Suggestions while typing](#suggestions-while-typing). |

Without `fields`, you get the fields you filtered on, then the kind of file, tags and your own fields, then the [standard fields](/FS/getMetadata/#return-value). The most used among the matches come first. Fields where nearly every file has its own value, such as a title or an ID, are left out, since they make poor filters.

## Return value

A `Promise` that resolves to an object with:

- `total` (Number) - Number of matches. It's left out when counting takes too long, and with `valuePrefix` or `fieldPrefix`.
- `fields` (Array) - One object per field, with:
    - `name` (String) - The field.
    - `type` (String) - `text`, `list`, `boolean`, `number` or `date`.
    - `values` (Array) - Up to 50 `{ value, count }` entries, most common first. Numbers and dates have no `values`. Filter them with a range instead. No field has `values` with `fieldPrefix`.
- `indexing` (Boolean) - `true` while the files are still being indexed, so counts may be low.
- `sharesOmitted` (Boolean) - `true` when more is shared with the user than one search looks in, so counts may be low.

A field whose counts take too long is left out of `fields`, so a number you get is never partial. A field's own value or any-of condition in `where` is left out of that field's counts, so you can show the other choices.

To show results without waiting for the counts, see [Show results first and fill in counts](/FS/search/#show-results-first-and-fill-in-counts).

## Errors

A rejection carries `{ message, code }`.

| `code` | Meaning |
| --- | --- |
| `not_enabled` | File search is off for your account or for the owner of the folder in `path`. |
| `bad_request` | An option isn't valid, there's no `query`, `path`, `where` or prefix, or an app left out `path`. |
| `dest_is_not_a_directory` | `path` is a file. |
| `subject_does_not_exist` | No such folder, or you can't see it. |
| `forbidden` | You can see the folder but can't read it. A scoped access token also gets this when it leaves out `path`. |
| `too_many_requests` | Over a [rate limit](/rate-limits-and-quotas/#filesystem). |

## Suggestions while typing

To suggest values, pass the field in `fields` and what was typed so far as `valuePrefix`. You get the values that start with that text and how many files have each one, most common first:

```js
const { fields } = await puter.fs.searchCounts({ path: 'photos', fields: ['tags'], valuePrefix: 'be' });
// [{ name: 'tags', type: 'list', values: [{ value: 'Beach', count: 12 }, { value: 'Bergen', count: 3 }] }]
```

To suggest field names, pass what was typed so far as `fieldPrefix`. You get up to 50 names in alphabetical order, so an exact match comes first:

```js
const { fields } = await puter.fs.searchCounts({ path: 'photos', fieldPrefix: 'asset i' });
// [{ name: 'assetId', type: 'text' }]
```

Upper and lower case and accents don't matter. In names, spaces, `-` and `_` don't matter either, so `asset i` finds both `assetId` and `asset_id`. When a name or value is spelled in several ways, you get one entry with the most common spelling.

An empty string matches every name or value. A prefix can have up to 100 characters. Use `fieldPrefix` without `fields` and `valuePrefix`.

Add `where` or `query` to get only the names and values of the files that match. When finding the names takes too long, `fields` is empty. Wait for a short pause in typing before each call to stay within the [rate limits](/rate-limits-and-quotas/#filesystem).

See the [suggest tags example](/playground/fs-search-suggestions/).

## Examples

### Count files by city

```html;fs-search-counts
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            const dir = puter.randName();
            await puter.fs.mkdir(dir);
            await puter.fs.write(`${dir}/harbour.txt`, 'Harbour');
            await puter.fs.write(`${dir}/hill.txt`, 'Hill');
            await puter.fs.setMetadata(`${dir}/harbour.txt`, { city: 'Valencia' });
            await puter.fs.setMetadata(`${dir}/hill.txt`, { city: 'Porto' });

            const counts = await puter.fs.searchCounts({ path: dir, fields: ['city'] });
            puter.print(`Matches: ${counts.total ?? 'too many to count'}<br>`);
            for (const field of counts.fields) {
                for (const { value, count } of field.values ?? []) {
                    puter.print(`${field.name} ${value}: ${count}<br>`);
                }
            }
            if (counts.indexing) puter.print('Still indexing. Count again shortly.');
        })();
    </script>
</body>
</html>
```

### Suggest tags while someone types

```html;fs-search-suggestions
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <input id="tag" list="tags" placeholder="Type a tag, such as sea">
    <datalist id="tags"></datalist>
    <script>
        (async () => {
            const dir = puter.randName();
            await puter.fs.mkdir(dir);
            await puter.fs.write(`${dir}/harbour.txt`, 'Harbour');
            await puter.fs.write(`${dir}/beach.txt`, 'Beach');
            await puter.fs.setMetadata(`${dir}/harbour.txt`, { tags: ['Seaside', 'Boats'] });
            await puter.fs.setMetadata(`${dir}/beach.txt`, { tags: ['Seaside', 'Season opening'] });

            const input = document.getElementById('tag');
            let timer;
            input.addEventListener('input', () => {
                clearTimeout(timer);
                timer = setTimeout(suggest, 200);
            });

            const suggest = async () => {
                const typed = input.value;
                const { fields } = await puter.fs.searchCounts({
                    path: dir,
                    fields: ['tags'],
                    valuePrefix: typed,
                });
                // Something else was typed in the meantime
                if (input.value !== typed) return;
                const options = (fields[0]?.values ?? []).map(({ value, count }) => new Option(`Files: ${count}`, value));
                document.getElementById('tags').replaceChildren(...options);
            };
        })();
    </script>
</body>
</html>
```
