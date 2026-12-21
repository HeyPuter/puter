---
title: Share a Setting with Everyone in a Team
description: "Learn how to let a team's owner choose a setting in your app with Puter.js, so every member's copy of the app starts with the same choice."
tags: [teams]
order: 73
---

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

On Puter, a user can create a team and add accounts to it. When a team uses your app, some choices belong to the whole team rather than to each user, such as which workspace in your app the team works in. The owner picks it once, and every member's copy of your app opens that workspace.

Your app keeps such a choice in its config for the team. It's a small JSON object that every member's copy of your app can read, and only the team's owner or an admin can save. Each member's own data still goes in your app's own storage, such as [`puter.kv`](/KV/). The rules, limits and costs are in [How app config works](/Teams/getAppConfig/#how-app-config-works).

To find the user's team, see [Add Team Support](/recipes/add-team-support/).

## Read the Setting on Start

When your app starts, read the team's config with [`puter.teams.getAppConfig()`](/Teams/getAppConfig/). It resolves to `{ config, setByOwner }`, and `config` is `null` until someone saves one, so fall back to a default:

```js
const DEFAULT_CONFIG = { workspaceId: 'personal' };

const { items: [team] } = await puter.teams.list();
const { config } = await puter.teams.getAppConfig(team.uid);
const workspaceId = config?.workspaceId ?? DEFAULT_CONFIG.workspaceId;
```

## Fall Back When There Is No Team Setting

Not every user can read a team config. [`puter.teams.list()`](/Teams/list/) returns a page with no items when the user isn't on a team, and [`getAppConfig()`](/Teams/getAppConfig/) rejects with `team_directory_closed` when the team's directory setting is off. The owner and admins can save anything in the config, not only what your app's pages send, so check its shape too. In each case, use the default:

```js
function workspaceOf (config) {
    return typeof config?.workspaceId === 'string' ? config.workspaceId : null;
}

async function loadTeamSetting () {
    const { items: [team] } = await puter.teams.list();
    if (!team) return { team: null, workspaceId: DEFAULT_CONFIG.workspaceId, confirmed: true };
    try {
        const { config, setByOwner } = await puter.teams.getAppConfig(team.uid);
        const workspaceId = workspaceOf(config);
        if (!workspaceId) return { team, workspaceId: DEFAULT_CONFIG.workspaceId, confirmed: true };
        return { team, workspaceId, confirmed: setByOwner };
    } catch (e) {
        if (e.code === 'team_not_found' || e.code === 'team_directory_closed') return { team: null, workspaceId: DEFAULT_CONFIG.workspaceId, confirmed: true };
        throw e;
    }
}
```

`confirmed` is the `setByOwner` from the config. The next sections use it.

## Let the Owner Choose

The settings page has a select with the id `workspace-picker` and a paragraph with the id `workspace-note`. The team's owner and admins can change the setting, so enable the picker for them only. The `role` of the team from [`puter.teams.list()`](/Teams/list/) tells you which one the user is. When they pick a workspace, save it with [`puter.teams.setAppConfig()`](/Teams/setAppConfig/):

```js
const picker = document.getElementById('workspace-picker');
const note = document.getElementById('workspace-note');

let setting = await loadTeamSetting();

function showSetting () {
    picker.value = setting.workspaceId;
    picker.disabled = !setting.team || setting.team.role === 'member';
}

picker.addEventListener('change', async () => {
    const { team } = setting;
    const { config, setByOwner } = await puter.teams.setAppConfig(team.uid, { workspaceId: picker.value });
    setting = { team, workspaceId: workspaceOf(config), confirmed: setByOwner };
    showSetting();
});

showSetting();
```

The call replaces the whole object, so save every field your config has, not only the one that changed.

## Ask the Owner to Confirm

An admin can save the setting too. `setByOwner` is `true` only when the team's owner saved the config now stored, so when it's `false`, tell members the choice isn't confirmed. When the owner saves the same config again, it counts as saved by the owner. Give the owner a button with the id `confirm-workspace` that does that, and use this whole new version of `showSetting()`:

```js
const confirmButton = document.getElementById('confirm-workspace');

function showSetting () {
    picker.value = setting.workspaceId;
    picker.disabled = !setting.team || setting.team.role === 'member';
    const isOwner = setting.team?.role === 'owner';
    confirmButton.hidden = setting.confirmed || !isOwner;
    if (setting.confirmed) note.textContent = '';
    else if (isOwner) note.textContent = 'An admin chose this workspace. Confirm it for the team.';
    else note.textContent = "Your team's owner hasn't confirmed this workspace yet.";
}

confirmButton.addEventListener('click', async () => {
    const { team, workspaceId } = setting;
    const { setByOwner } = await puter.teams.setAppConfig(team.uid, { workspaceId });
    setting = { ...setting, confirmed: setByOwner };
    showSetting();
});
```

Check `confirmed` before you act on a value only the owner should choose, such as where the team's files are stored. For a value any admin may choose, such as a default view, you can use it either way.

## Full Code

The settings page has a `workspace-picker` select, a `workspace-note` paragraph and a `confirm-workspace` button.

```js
const DEFAULT_CONFIG = { workspaceId: 'personal' };

const picker = document.getElementById('workspace-picker');
const note = document.getElementById('workspace-note');
const confirmButton = document.getElementById('confirm-workspace');

function workspaceOf (config) {
    return typeof config?.workspaceId === 'string' ? config.workspaceId : null;
}

async function loadTeamSetting () {
    const { items: [team] } = await puter.teams.list();
    if (!team) return { team: null, workspaceId: DEFAULT_CONFIG.workspaceId, confirmed: true };
    try {
        const { config, setByOwner } = await puter.teams.getAppConfig(team.uid);
        const workspaceId = workspaceOf(config);
        if (!workspaceId) return { team, workspaceId: DEFAULT_CONFIG.workspaceId, confirmed: true };
        return { team, workspaceId, confirmed: setByOwner };
    } catch (e) {
        if (e.code === 'team_not_found' || e.code === 'team_directory_closed') return { team: null, workspaceId: DEFAULT_CONFIG.workspaceId, confirmed: true };
        throw e;
    }
}

let setting = await loadTeamSetting();

function showSetting () {
    picker.value = setting.workspaceId;
    picker.disabled = !setting.team || setting.team.role === 'member';
    const isOwner = setting.team?.role === 'owner';
    confirmButton.hidden = setting.confirmed || !isOwner;
    if (setting.confirmed) note.textContent = '';
    else if (isOwner) note.textContent = 'An admin chose this workspace. Confirm it for the team.';
    else note.textContent = "Your team's owner hasn't confirmed this workspace yet.";
}

picker.addEventListener('change', async () => {
    const { team } = setting;
    const { config, setByOwner } = await puter.teams.setAppConfig(team.uid, { workspaceId: picker.value });
    setting = { team, workspaceId: workspaceOf(config), confirmed: setByOwner };
    showSetting();
});

confirmButton.addEventListener('click', async () => {
    const { team, workspaceId } = setting;
    const { setByOwner } = await puter.teams.setAppConfig(team.uid, { workspaceId });
    setting = { ...setting, confirmed: setByOwner };
    showSetting();
});

showSetting();
```
