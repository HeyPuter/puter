import { PuterModule } from '../../lib/PuterModule.js';
import { addSubteamMember } from './addSubteamMember.js';
import { changeSubteamMembers } from './changeSubteamMembers.js';
import { clearPolicy } from './clearPolicy.js';
import { create } from './create.js';
import { createMember } from './createMember.js';
import { createSubteam } from './createSubteam.js';
import { del } from './delete.js';
import { deleteAppConfig } from './deleteAppConfig.js';
import { deleteMemberAccount } from './deleteMemberAccount.js';
import { deleteSubteam } from './deleteSubteam.js';
import { disableMember } from './disableMember.js';
import { enableMember } from './enableMember.js';
import { get } from './get.js';
import { getActivitySettings } from './getActivitySettings.js';
import { getAppConfig } from './getAppConfig.js';
import { getDirectoryEntry } from './getDirectoryEntry.js';
import { getMember } from './getMember.js';
import { getMemberPolicy } from './getMemberPolicy.js';
import { getSubteam } from './getSubteam.js';
import { getSubteamPolicy } from './getSubteamPolicy.js';
import { ActivityQueue } from './lib/activityQueue.js';
import { list } from './list.js';
import { listActivity } from './listActivity.js';
import { listAppGrants } from './listAppGrants.js';
import { listDirectory } from './listDirectory.js';
import { listMembers } from './listMembers.js';
import { listOwnActivity } from './listOwnActivity.js';
import { listPolicies } from './listPolicies.js';
import { listSubteamCandidates } from './listSubteamCandidates.js';
import { listSubteamMembers } from './listSubteamMembers.js';
import { listSubteams } from './listSubteams.js';
import { placeActivityHold } from './placeActivityHold.js';
import { releaseActivityHold } from './releaseActivityHold.js';
import { removeSubteamMember } from './removeSubteamMember.js';
import { reportActivity } from './reportActivity.js';
import { resendActivation } from './resendActivation.js';
import { resetPassword } from './resetPassword.js';
import { resetTwoFactor } from './resetTwoFactor.js';
import { revokeAppGrant } from './revokeAppGrant.js';
import { setAppConfig } from './setAppConfig.js';
import { setMemberRole } from './setMemberRole.js';
import { setPolicy } from './setPolicy.js';
import { setSubteamMemberRole } from './setSubteamMemberRole.js';
import { testActivityExport } from './testActivityExport.js';
import { update } from './update.js';
import { updateActivitySettings } from './updateActivitySettings.js';
import { updateMember } from './updateMember.js';
import { updateMemberEmail } from './updateMemberEmail.js';
import { updateSubteam } from './updateSubteam.js';

/** @typedef {import('../../index.js').Puter} Puter */

// Every `this`-context method exposed on the module, rebound in the
// constructor so both `puter.teams.create(...)` and destructured
// `const { create } = puter.teams` calls keep the right `this`.
const METHODS = [
    'create', 'list', 'get', 'update', 'delete',
    'listMembers', 'getMember', 'createMember', 'updateMember',
    'disableMember', 'enableMember', 'setMemberRole', 'updateMemberEmail',
    'resendActivation', 'resetPassword', 'resetTwoFactor', 'deleteMemberAccount',
    'listDirectory', 'getDirectoryEntry',
    'getAppConfig', 'setAppConfig', 'deleteAppConfig',
    'listAppGrants', 'revokeAppGrant',
    'listActivity', 'listOwnActivity', 'getActivitySettings', 'updateActivitySettings', 'testActivityExport',
    'placeActivityHold', 'releaseActivityHold', 'reportActivity',
    'listPolicies', 'setPolicy', 'clearPolicy', 'getMemberPolicy',
    'listSubteams', 'getSubteam', 'createSubteam', 'updateSubteam', 'deleteSubteam',
    'listSubteamMembers', 'addSubteamMember', 'removeSubteamMember', 'changeSubteamMembers', 'getSubteamPolicy',
    'setSubteamMemberRole', 'listSubteamCandidates',
];

/**
 * The `puter.teams` module. Apps read teams, their directory and subteams,
 * keep their own config for a team, and, where the deployment allows it,
 * manage members. The administration methods (creating teams, provisioning
 * accounts, credentials, settings, policies, the activity log) need the
 * account's own session, and `reportActivity` is limited to apps the
 * deployment allows.
 *
 * Every method takes a team `uid`, never a handle: a handle is a mutable
 * label that deleting the team releases, so a stored one can later resolve
 * to a different team.
 *
 * Method implementations live in the sibling files as `this`-context functions
 * whose JSDoc (including the per-form `@overload` declarations) is the source
 * of truth for the public signatures; `types/` is generated from it.
 */
export class TeamsModule extends PuterModule {
    // The fields hold the unbound functions so they keep the full overloaded
    // types (`bind` erases overloads); the constructor rebinds them at runtime
    // so destructured calls keep working.
    create = create;
    list = list;
    get = get;
    update = update;
    delete = del;

    listMembers = listMembers;
    getMember = getMember;
    createMember = createMember;
    updateMember = updateMember;
    disableMember = disableMember;
    enableMember = enableMember;
    setMemberRole = setMemberRole;
    updateMemberEmail = updateMemberEmail;
    resendActivation = resendActivation;
    resetPassword = resetPassword;
    resetTwoFactor = resetTwoFactor;
    deleteMemberAccount = deleteMemberAccount;

    listDirectory = listDirectory;
    getDirectoryEntry = getDirectoryEntry;

    getAppConfig = getAppConfig;
    setAppConfig = setAppConfig;
    deleteAppConfig = deleteAppConfig;

    listAppGrants = listAppGrants;
    revokeAppGrant = revokeAppGrant;

    listActivity = listActivity;
    listOwnActivity = listOwnActivity;
    getActivitySettings = getActivitySettings;
    updateActivitySettings = updateActivitySettings;
    testActivityExport = testActivityExport;
    placeActivityHold = placeActivityHold;
    releaseActivityHold = releaseActivityHold;
    reportActivity = reportActivity;

    listPolicies = listPolicies;
    setPolicy = setPolicy;
    clearPolicy = clearPolicy;
    getMemberPolicy = getMemberPolicy;

    listSubteams = listSubteams;
    getSubteam = getSubteam;
    createSubteam = createSubteam;
    updateSubteam = updateSubteam;
    deleteSubteam = deleteSubteam;
    listSubteamMembers = listSubteamMembers;
    addSubteamMember = addSubteamMember;
    removeSubteamMember = removeSubteamMember;
    changeSubteamMembers = changeSubteamMembers;
    getSubteamPolicy = getSubteamPolicy;
    setSubteamMemberRole = setSubteamMemberRole;
    listSubteamCandidates = listSubteamCandidates;

    /** @param {Puter} puter */
    constructor (puter) {
        super(puter);
        /** @internal */
        this.activityQueue = new ActivityQueue(puter);

        const methods = /** @type {Record<string, (...args: unknown[]) => unknown>} */ (
            /** @type {unknown} */ (this)
        );
        for ( const name of METHODS ) {
            methods[name] = methods[name].bind(this);
        }
    }
}

/**
 * The public face of the module: derived from the class, without the
 * internal `puter` handle and the legacy `authToken` accessor.
 *
 * @typedef {import('../../lib/types.js').OmitMembers<
 *     typeof TeamsModule,
 *     'puter' | 'authToken'
 * >} TeamsConstructor
 */

export const Teams = /** @type {TeamsConstructor} */ (TeamsModule);

export default Teams;
