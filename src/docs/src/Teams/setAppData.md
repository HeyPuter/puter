---
title: puter.teams.setAppData()
description: Save the data your app keeps for a team.
platforms: [websites, apps, nodejs, workers]
---

Save the data your app keeps for a team.

**Deprecated** Use [`puter.teams.setAppConfig()`](/Teams/setAppConfig/) instead. It works on the same record, and it's where new behavior is documented.

## Syntax

```js
puter.teams.setAppData(uid, data)
```

## Parameters

The same as [`setAppConfig()`](/Teams/setAppConfig/#parameters).

## Return value

A `Promise` that resolves to nothing once the data is saved. `data` is a JSON object of up to 8 KB, and the call replaces the whole object.
