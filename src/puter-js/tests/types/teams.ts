// Compiled by `npm run check:puterjs:types` against the generated declarations;
// never run. A line marked `@ts-expect-error` must fail to compile.
import type { Puter, Team, TeamMember } from '../../index.js';

export const lists = async (puter: Puter): Promise<void> => {
    const page = await puter.teams.list({ limit: 10 });
    const team: Team = page.items[0];
    const next: string | undefined = page.cursor;
    // @ts-expect-error A team has no isOwner.
    void team.isOwner;
    void team.features?.subteams;
    void next;

    for await ( const members of puter.teams.listMembers(team.uid, { stream: true }) ) {
        const member: TeamMember = members.items[0];
        void member.uuid;
    }

    // @ts-expect-error List methods resolve a page, not an array.
    (await puter.teams.listMembers(team.uid)).map((member: TeamMember) => member.username);
};

export const administration = async (puter: Puter, uid: string, userUuid: string): Promise<void> => {
    const created = await puter.teams.createMember(uid, { username: 'ann' });
    const password: string | null = created.temporaryPassword;
    void password;

    const member: TeamMember = await puter.teams.updateMember(uid, userUuid, { role: 'admin', disabled: false });
    void member;
    await puter.teams.setMemberRole(uid, userUuid, 'member');
    // Deprecated, still typed for one release.
    await puter.teams.setMemberRole(uid, userUuid, null);
    // @ts-expect-error `owner` is not a role to set.
    await puter.teams.setMemberRole(uid, userUuid, 'owner');

    await puter.teams.update(uid, { require2fa: true });
    const settings = await puter.teams.getActivitySettings(uid);
    void settings.export.mode;
    await puter.teams.updateActivitySettings(uid, { export: { mode: 'none' } });
    const activity = await puter.teams.listActivity(uid, { category: 'team', held: true });
    void activity.items[0]?.ref;
    await puter.teams.reportActivity(uid, { action: 'board.opened' });
    await puter.teams.revokeAppGrant(uid, 'app-uid', userUuid);
    // Deprecated one-argument form, typed for one release.
    await puter.teams.reportActivity({ action: 'board.opened' });
    // @ts-expect-error Events are required.
    await puter.teams.reportActivity();
    for await ( const grants of puter.teams.listAppGrants(uid, { stream: true }) ) void grants.items;
    const own = await puter.teams.listOwnActivity(uid);
    // @ts-expect-error Own records carry no ref.
    void own.items[0].ref;
    const grants = await puter.teams.listAppGrants(uid, { all: true });
    void grants.items[0]?.appUid;

    // @ts-expect-error Removed in favour of listActivity.
    await puter.teams.listAudit(uid);
};
