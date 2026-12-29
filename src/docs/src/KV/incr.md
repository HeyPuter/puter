---
title: puter.kv.incr()
description: Increment values in the user's own key-value store by a specified amount.
platforms: [websites, apps, nodejs, workers]
---

Increments the value of a key.

A missing or expired key starts from 0 and loses any TTL it had, and a live key keeps its TTL. The call rejects if the target holds anything other than a number, including a numeric string. The target is the whole value, or with a path map, the field at each path.

## Syntax

```js
puter.kv.incr(key)
puter.kv.incr(key, amount)
puter.kv.incr(key, pathAndAmount)
puter.kv.incr(key, amount, optConfig)
puter.kv.incr(key, amount, ttl)
puter.kv.incr(key, pathAndAmount, ttl)
puter.kv.incr(key, amount, ttl, optConfig)
puter.kv.incr({ key, pathAndAmountMap, ttl })
```

## Parameters

#### `key` (String) (required)

The key of the value to increment.

#### `amount` (Number | Object) (optional)

The amount to increment the value by, which may be fractional or negative. Defaults to 1. In the options object, pass it as `pathAndAmountMap`, which is always a path map, such as `{ '': 1 }` for the whole value.

When `amount` is an object, each of its keys is a path to a field inside the stored value, such as `"user.score"`, and its value is the amount to add to that field.

The amount must be within **±9,007,199,254,740,991** (`Number.MAX_SAFE_INTEGER`). A larger one is applied clamped to that bound. A counter stays exact only while its total is inside the same range, so store anything that has to count past it as a string with [`puter.kv.set()`](/KV/set/).

Paths support dot notation, array indexes at any level (`[0]`, `items[0]`, or `some.path[1].to.value`), and quoted property names (`["key.with.dots"]`). An empty path (`""`) targets the whole stored value. Use non-negative integer indexes in brackets to address arrays. When a path continues through an array element (for example, `[0].score`), that element must already exist. Missing object parents are created automatically, but sparse array elements aren't. A path may chain at most 31 levels, and a deeper one rejects with `bad_request`. Quoted names can't be empty. All of a call's paths go into one write, so a call fits at most 1,500 path segments and, with short field names, about 60 paths. Split larger changes across calls. See [Rate Limits and Quotas](/rate-limits-and-quotas/).

#### `ttl` (Number | String) (optional)

Time-to-live in seconds, set in the same write as the increment. Pass a whole number above 0. A numeric string such as `'60'` is read as that number. Leave it out, or pass `null`, `false`, or an empty string, to set no TTL. Any other value, such as `0`, `'1.5'`, `Infinity`, or `'soon'`, rejects with `ttl_invalid`.

The TTL applies only when the key has none. A new key, a key that had expired, or a key stored without a TTL gets it. A key that already has a TTL keeps it, so a counter's TTL counts from its first increment.

#### `optConfig` (Object) (optional)

<div class="info">KV sharing is in beta. Method shapes, limits, and behavior may change between releases.</div>

The last argument. It takes these properties:

| Option | Type | Description |
|--------|------|-------------|
| `handle` | `String` | Works on data another user shared with you, using the `handle` from [`puter.kv.listShared()`](/KV/listShared/). The key is then relative to the shared prefix, and the share needs `write` access. See [Sharing with other users](/KV/#sharing-with-other-users). |
| `appUuid` | `String` | Works on another app's data, which the user let your app reach with [`puter.perms.request('appData', …)`](/Perms/appData/). It can't be combined with `handle`. |

Pass `optConfig` after `amount`, as in `puter.kv.incr('stats', 1, { handle })`, or after `ttl`. An object in the place of `amount` is read as a path map.

## Return value

A `Promise` that resolves to the new value. That's a number for the plain form, or the whole stored value when `amount` is a path map.

## Errors

A rejection carries an `Error` with a stable `code`:

| Code | Meaning |
| -- | -- |
| `key_undefined` | No key was given. |
| `key_too_large` | The key is over the 1 KB limit. |
| `arguments_required` | Called with no arguments at all. |
| `ttl_invalid` | `ttl` isn't a whole number of seconds above 0, a numeric string of one, `null`, `false`, or an empty string. |
| `value_not_a_number` | The value, or with a path map the field at a path, isn't a number. |
| `invalid_path` | A path map addressed a field inside a stored number, boolean, null, string, or array, or went through a missing array element. |
| `value_too_large` | The write would take the stored value over 399 KB. |
| `bad_request` | A malformed path (including an empty quoted name such as `[""]`), a path nested over 31 levels, two paths that overlap (one is the same as or inside the other) or conflict (one treats a shared step as a list index, the other as a field name), more or longer paths than one write can apply (see [Rate Limits and Quotas](/rate-limits-and-quotas/)), or an amount that isn't a number. |
| `insufficient_funds` | No usage left on the account. |
| `forbidden` | Called with `optConfig.appUuid` for another app's data without permission, or the entry is private to that app. A `ttl` on another app's data needs `delete` access. |
| `subject_does_not_exist` | `optConfig.appUuid` names an app that doesn't exist. |
| `response_timeout` | Too many writers on the key at once. Try again. |
| `too_many_requests` | The rate limit was exceeded. See [Rate Limits and Quotas](/rate-limits-and-quotas/). |
| `kv_handle_not_found` | `handle` doesn't exist, the share stopped, it isn't shared with you, or the call comes from an app other than the one whose data it shares. |
| `kv_handle_access_denied` | The share's access doesn't allow this method, or the key is private to the owner's app. |
| `kv_handle_option_invalid` | `handle` was combined with `appUuid`. |
| `kv_handle_key_invalid` | With `handle`, the key is empty or longer than 768 bytes. |
| `kv_handles_disabled` | Calls through a share are turned off on this deployment. |

## Examples

### Increment the value of a key

```html;kv-incr
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        puter.kv.incr('testIncrKey').then((newValue) => {
            puter.print(`New value: ${newValue}`);
        });
    </script>
</body>
</html>
```

### Increment a property within an object value

```html;kv-incr-nested
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            // If 'stats' contains: { user: { score: 10 } }
            await puter.kv.set('stats', {user: {score: 10}})

            // This increments user.score by 2
            const newValue = await puter.kv.incr('stats', {"user.score": 2});

            // newValue will be: { user: { score: 12 } }
            puter.print(`New value: ${JSON.stringify(newValue)}`);
        })();
    </script>
</body>
</html>
```

### Count in a time window

```html;kv-incr-ttl
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            // The first call creates the counter with a 60-second TTL. Calls in
            // those 60 seconds add to it, and after that the count starts over.
            const count = await puter.kv.incr('recentVisits', 1, 60);

            puter.print(`Visits in this window: ${count}`);
        })();
    </script>
</body>
</html>
```
