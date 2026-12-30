---
title: puter.fs.searchCounts()
description: Count the matches of a file search and the values they have.
platforms: [websites, apps, nodejs, workers]
---

This method counts what a [`search()`](/FS/search/) finds, both in total and by field value. Use it to show a total and filters next to the results.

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

Words to look for, as for [`search()`](/FS/search/). Can be empty when `path` or `where` is given.

#### `options` (Object) (optional)

| Option | Type | Description |
|--------|------|-------------|
| `query` | `String` | Same as the `query` argument. |
| `path` | `String` | Folder to count in, including its subfolders. You need read access to it. |
| `where` | `Object` | Conditions that all have to match. See [Filtering](/FS/search/#filtering). |
| `fields` | `Array` | Up to 10 metadata field names, or `kind`, to count the values of. `[]` counts only the total. |

Without `fields`, you get the fields you filtered on, then the kind of file, tags and your own fields, then the [standard fields](/FS/getMetadata/#return-value). The most used among the matches come first. Fields where nearly every file has its own value, such as a title or an ID, are left out, since they make poor filters.

## Return value

A `Promise` that resolves to an object with:

- `total` (Number) - Number of matches. It's left out when counting takes too long.
- `fields` (Array) - One object per field, with:
    - `name` (String) - The field.
    - `type` (String) - `text`, `list`, `boolean`, `number` or `date`.
    - `values` (Array) - Up to 50 `{ value, count }` entries, most common first. Numbers and dates have no `values`. Filter them with a range instead.
- `indexing` (Boolean) - `true` while the files are still being indexed, so counts may be low.
- `sharesOmitted` (Boolean) - `true` when more is shared with the user than one search looks in, so counts may be low.

A field whose counts take too long is left out of `fields`, so a number you get is never partial. A field's own value or any-of condition in `where` is left out of that field's counts, so you can show the other choices.

To show results without waiting for the counts, see [Show results first and fill in counts](/FS/search/#show-results-first-and-fill-in-counts).

## Errors

A rejection carries `{ message, code }`.

| `code` | Meaning |
| --- | --- |
| `not_enabled` | File search is off for your account or for the owner of the folder in `path`. |
| `bad_request` | An option isn't valid, there's no `query`, `path` or `where`, or an app left out `path`. |
| `dest_is_not_a_directory` | `path` is a file. |
| `subject_does_not_exist` | No such folder, or you can't see it. |
| `forbidden` | You can see the folder but can't read it. A scoped access token also gets this when it leaves out `path`. |
| `insufficient_funds` | The user has no [usage credit](/rate-limits-and-quotas/#usage-credit) left. |
| `too_many_requests` | Over a [rate limit](/rate-limits-and-quotas/#filesystem). |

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
