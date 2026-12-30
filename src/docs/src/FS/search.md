---
title: puter.fs.search()
description: Search files and folders by name and metadata.
platforms: [websites, apps, nodejs, workers]
---

This method searches files and folders by name and [metadata](/FS/setMetadata/).

> **Availability.** File search is on for some accounts only. Where it's off, you get the name search, and options other than `query` and `limit` reject with `not_enabled`.

There are two kinds of search, and `path` decides which one an app gets.

| | File search | Name search |
|--|--------|-------------|
| When you get it | Every search, except from an app that leaves out `path`. | An app leaves out `path`, or file search is off. |
| What it looks at | Names and metadata. | Names only, in the app's own data folder. |
| `query` | Optional when `path` or `where` is given. | Required, and matched as one piece of a name. |
| Other options | All of them. | Only `limit`. |
| `limit` | Defaults to 50, at most 200. | Defaults to 200, at most 1,000. |
| Paging | With `cursor`. | None. There is only one page. |
| Order | `sortBy` and `sortOrder`. | Most recently modified first. |

A file search without `path` covers the user's own files and up to 100 items shared with them, where a shared folder is one item. With more than 100, everyone who shared something gets an equal part of them, and the result has `sharesOmitted`. Search a shared folder by its `path` to be sure it's covered. Trash and app data folders are left out, and so are items reached only through a link or shared by someone the user has blocked.

A name search without a `query` rejects with `bad_request`, even if it has `where`. With a `query` and any option besides `limit`, it rejects with `not_enabled`.

## Syntax

```js
puter.fs.search(query)
puter.fs.search(query, options)
puter.fs.search(options)
```

## Parameters

#### `query` (String)

Words to look for. A file search looks in names and text values, where every word has to match, ignoring case and accents. A word of three letters or more matches anywhere inside a word, so `bour` finds `Harbour`. A shorter one has to match the start of a word. Only the first 20 different words count, and the query can be up to 1,000 characters. Can be empty when `path` or `where` is given. A name search matches the whole `query` against names instead.

#### `options` (Object) (optional)

| Option | Type | Description |
|--------|------|-------------|
| `query` | `String` | Same as the `query` argument. |
| `path` | `String` | Folder to search, including its subfolders. You need read access to it. One that is only open to everyone, not shared with you, has no results until its owner uses file search or metadata. |
| `where` | `Object` | Conditions that all have to match, on up to 20 keys. See [Filtering](#filtering). |
| `limit` | `Number` | Items per page. Defaults to 50, at most 200. A name search defaults to 200. |
| `cursor` | `String` | The `cursor` of the previous page. |
| `sortBy` | `String` | `modified`, `name` or `size`. Defaults to `modified`. |
| `sortOrder` | `String` | `asc` or `desc`. Defaults to `asc` for `name` and `desc` for the others. |
| `includeTotal` | `Boolean` | Include `total`. Defaults to `false`. |
| `customMetadata` | `Boolean` | Add `customMetadata` to each item. A page then ends early once its items carry 4 MB of metadata. Defaults to `false`. |

## Return value

A `Promise` that resolves to an object with:

- `items` (Array) - The matching files and folders on this page, as plain objects with `uid`, `name`, `path`, `is_dir`, `size` and `modified`, like the ones [`readdir()`](/FS/readdir/) returns. They don't have the methods of an [`FSItem`](/Objects/fsitem/).
- `cursor` (String) - Present while more pages remain.
- `total` (Number) - Number of matches. Present when `includeTotal` was set. It's left out when counting takes too long.
- `indexing` (Boolean) - `true` while the files are still being indexed, so results may be missing.
- `sharesOmitted` (Boolean) - `true` when more is shared with the user than one search looks in, so results may be missing.

To count matches and their values for filters, call [`searchCounts()`](/FS/searchCounts/).

A page can hold fewer than `limit` items, and can be empty, while a `cursor` is still returned. Load pages until there is no `cursor`, not until a page comes back empty. Keep the same query, path, conditions and sort while paging, since a `cursor` is rejected with different ones.

## Filtering

The keys of `where` are metadata field names, or `name`, `kind`, `modified`, `size` or `isDir`. Each condition takes one of these forms:

| Condition | Matches |
|--------|-------------|
| `'Valencia'` | That value. |
| `['Valencia', 'Porto']` | Any of the values. |
| `{ all: ['boats', 'water'] }` | Every one of the values. |
| `{ from: '2026-01-01', to: '2026-03-31' }` | A number or date in the range, including both ends. Either end can be left out. Two ends must both be numbers or both be dates. For a metadata field, a date can be a year (`2026`), a month (`2026-03`), or a day. |

`isDir` only takes `true` or `false`. `name` matches the whole name, ignoring case, and takes a value, a list or `{ all }`, not a range.

A condition takes up to 100 values of up to 2,000 characters each, which is as long as a metadata value can be. All of `where` takes up to 200 values. The value of `kind` is one of `folder`, `image`, `video`, `audio`, `pdf`, `document`, `spreadsheet`, `presentation`, `text`, `code`, `archive` or `other`. Give `size` in bytes. Give `modified` as a Unix time in whole seconds, a day (`2026-03-01`), or a date and time with `Z` or an offset. A day on its own or in a range is the whole day in UTC.

## Errors

A rejection carries `{ message, code }`.

| `code` | Meaning |
| --- | --- |
| `not_enabled` | Only the name search is available, so options other than `query` and `limit` can't be used. This happens to an app that sends a `query` without `path`, or when file search is off for your account or for the owner of the folder in `path`. |
| `bad_request` | An option isn't valid, there's no `query`, `path` or `where`, or the `cursor` is from another search. |
| `dest_is_not_a_directory` | `path` is a file. |
| `subject_does_not_exist` | No such folder, or you can't see it. |
| `forbidden` | You can see the folder but can't read it. A scoped access token also gets this when it leaves out `path`. |
| `insufficient_funds` | The user has no [usage credit](/rate-limits-and-quotas/#usage-credit) left. |
| `too_many_requests` | Over a [rate limit](/rate-limits-and-quotas/#filesystem). |

## Examples

### Find files by a metadata value

```html;fs-search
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

            const page = await puter.fs.search({
                path: dir,
                where: { city: 'Valencia' },
                includeTotal: true,
            });
            puter.print(`Matches: ${page.total ?? 'too many to count'}<br>`);
            for (const item of page.items) {
                puter.print(`${item.name}<br>`);
            }
            if (page.indexing) puter.print('Still indexing. Search again shortly.');
        })();
    </script>
</body>
</html>
```

### Load every page

```js
let cursor;
const items = [];
do {
    const page = await puter.fs.search('harbour', { path: 'photos', cursor });
    items.push(...page.items);
    cursor = page.cursor;
} while (cursor);
```

### Show results first and fill in counts

Counting reads every match, so it can take longer than a page of results. Start [`searchCounts()`](/FS/searchCounts/) without waiting for it, show the items, and add the counts when they arrive.

```js
const options = { path: 'photos', where: { city: 'Valencia' } };

const showCounts = async () => {
    try {
        const { total, fields } = await puter.fs.searchCounts(options);
        puter.print(`Matches: ${total ?? 'many'}<br>`);
        for (const field of fields) puter.print(`Filter by ${field.name}<br>`);
    } catch (error) {
        puter.print(`No counts: ${error.code}<br>`);
    }
};
const counting = showCounts();

const page = await puter.fs.search(options);
for (const item of page.items) puter.print(`${item.name}<br>`);
await counting;
```
