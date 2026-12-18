---
title: puter.teams.getAppData()
description: Get the data your app keeps for a team.
platforms: [websites, apps, nodejs, workers]
---

Get the data your app keeps for a team.

**Deprecated** Use [`puter.teams.getAppConfig()`](/Teams/getAppConfig/) instead. It works on the same record, and it's where new behavior is documented.

## Syntax

```js
puter.teams.getAppData(uid)
```

## Parameters

The same as [`getAppConfig()`](/Teams/getAppConfig/#parameters).

## Return value

A `Promise` that resolves to the object last saved, or `null` if there is none. It doesn't say who saved it. To find out whether the team's owner did, use [`puter.teams.getAppConfig()`](/Teams/getAppConfig/).
