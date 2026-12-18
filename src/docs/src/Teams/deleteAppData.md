---
title: puter.teams.deleteAppData()
description: Delete the data your app keeps for a team.
platforms: [websites, apps, nodejs, workers]
---

Delete the data your app keeps for a team.

**Deprecated** Use [`puter.teams.deleteAppConfig()`](/Teams/deleteAppConfig/) instead. It works on the same record, and it's where new behavior is documented.

## Syntax

```js
puter.teams.deleteAppData(uid)
```

## Parameters

The same as [`deleteAppConfig()`](/Teams/deleteAppConfig/#parameters).

## Return value

A `Promise` that resolves to nothing once the data is deleted.
