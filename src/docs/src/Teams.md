---
title: Teams
description: Get the user's team and list its members with the Puter.js Teams API
platforms: [websites, apps, nodejs, workers]
---

<div class="info">The Teams API is in beta. Method shapes, limits, and behavior may change between releases.</div>

The Teams API lets your app interact with the Puter Teams feature.

Puter Teams lets an organization bring its members together. Any user can create a team. A team's accounts are created in it, by its owner or an admin, by a person's first single sign-on from one of the team's email domains, or by the organization's identity provider through SCIM. An existing account can't be invited into a team. The owner can manage the team's accounts and cover their paid plan in one place.

With this API, your app can get the team the user currently belongs to, list the members of that team and their roles, see the subteams the user is in, and keep a small object of its own for the team. To use the Teams API, the team owner or an admin must enable the directory setting in the [Teams dashboard](https://puter.com/#teams).

An app that Puter allows to manage teams can also disable, enable and remove members, and change their roles, for the team owner or an admin, once the owner lets apps manage the team. See [Manage members from an app](/Teams/appManagement/).

## Features

<div style="overflow:hidden; margin-bottom: 30px;">
    <div class="example-group active" data-section="list"><span>Get Team</span></div>
    <div class="example-group" data-section="list-directory"><span>List Members</span></div>
</div>

<div class="example-content" data-section="list" style="display:block;">

#### Get the current user's team information

```html;teams-list
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <script>
        (async () => {
            const { items: teams } = await puter.teams.list();

            if (teams.length === 0) {
                puter.print('You are not on a team.');
                return;
            }

            for (const team of teams) {
                puter.print(`${team.name ?? team.handle ?? 'Unnamed team'}<br>`);
                puter.print(`uid: ${team.uid}<br>`);
                puter.print(`role: ${team.role}<br>`);
                puter.print(`directory open to apps: ${team.directoryEnabled}<br><br>`);
            }
        })();
    </script>
</body>
</html>
```

</div>

<div class="example-content" data-section="list-directory">

#### List the members of the user's team

```html;teams-directory
<html>
<body>
    <script src="https://js.puter.com/v2/"></script>
    <select id="colleagues"><option>Loading…</option></select>
    <button id="pick">Pick</button>
    <script>
        const select = document.getElementById('colleagues');

        (async () => {
            const { items: [team] } = await puter.teams.list();
            if (!team) {
                select.innerHTML = '<option>You are not on a team</option>';
                return;
            }

            // Off by default, and the usual reason the list comes back empty.
            if (!team.directoryEnabled) {
                select.innerHTML = '<option>Directory is closed to apps</option>';
                return;
            }

            const { items: entries } = await puter.teams.listDirectory(team.uid);
            select.innerHTML = '';
            for (const { username, uuid } of entries) {
                const option = document.createElement('option');
                // Store the uuid: it survives a username change.
                option.value = uuid;
                option.textContent = username;
                select.append(option);
            }
        })();

        document.getElementById('pick').addEventListener('click', () => {
            const option = select.selectedOptions[0];
            if (option) puter.print(`${option.textContent} → ${option.value}<br>`);
        });
    </script>
</body>
</html>
```

</div>

## Functions

- **[`puter.teams.list()`](/Teams/list/)** - Get the current user's team information
- **[`puter.teams.get()`](/Teams/get/)** - Get one team the user is on
- **[`puter.teams.listDirectory()`](/Teams/listDirectory/)** - List the members of a team
- **[`puter.teams.getDirectoryEntry()`](/Teams/getDirectoryEntry/)** - Get one member of a team
- **[`puter.teams.listMembers()`](/Teams/listMembers/)** - List the accounts of a team, for the team owner and admins
- **[`puter.teams.getMember()`](/Teams/getMember/)** - Get one account of a team, for the team owner and admins
- **[`puter.teams.updateMember()`](/Teams/updateMember/)** - Change an account's role, whether it's disabled, or its unconfirmed address
- **[`puter.teams.disableMember()`](/Teams/disableMember/)** - Disable an account the team created
- **[`puter.teams.enableMember()`](/Teams/enableMember/)** - Enable an account the team disabled
- **[`puter.teams.deleteMemberAccount()`](/Teams/deleteMemberAccount/)** - Permanently delete an account the team created
- **[`puter.teams.setMemberRole()`](/Teams/setMemberRole/)** - Make a member an admin, or an ordinary member again
- **[`puter.teams.listSubteams()`](/Teams/listSubteams/)** - List the subteams of a team the user is in
- **[`puter.teams.getSubteam()`](/Teams/getSubteam/)** - Get one subteam of a team
- **[`puter.teams.listSubteamMembers()`](/Teams/listSubteamMembers/)** - List the members of a subteam
- **[`puter.teams.getAppConfig()`](/Teams/getAppConfig/)** - Get your app's config for a team, and whether the owner saved it
- **[`puter.teams.setAppConfig()`](/Teams/setAppConfig/)** - Save your app's config for a team
- **[`puter.teams.deleteAppConfig()`](/Teams/deleteAppConfig/)** - Delete your app's config for a team

## Administration

To create and manage a team's accounts, roles, subteams and policies from code, or to sync them from an identity provider, see the [Team administration API](/Teams/administration/).

## Examples

You can see various Puter.js Teams features in action from the following examples:

- [Find the user's team](/playground/teams-list/)
- [Offer colleagues in a picker](/playground/teams-directory/)
