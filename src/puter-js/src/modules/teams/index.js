import { PuterModule } from '../../lib/PuterModule.js';
import { addSubteamMember } from './addSubteamMember.js';
import { changeSubteamMembers } from './changeSubteamMembers.js';
import { clearPolicy } from './clearPolicy.js';
import { create } from './create.js';
import { createMember } from './createMember.js';
import { createSubteam } from './createSubteam.js';
import { del } from './delete.js';
import { deleteAppConfig } from './deleteAppConfig.js';
import { deleteAppData } from './deleteAppData.js';
import { deleteMemberAccount } from './deleteMemberAccount.js';
import { deleteSubteam } from './deleteSubteam.js';
import { disableMember } from './disableMember.js';
import { enableMember } from './enableMember.js';
import { get } from './get.js';
import { getAppConfig } from './getAppConfig.js';
import { getAppData } from './getAppData.js';
import { getAuditSettings } from './getAuditSettings.js';
import { getDirectoryEntry } from './getDirectoryEntry.js';
import { getMemberPolicy } from './getMemberPolicy.js';
import { getSubteam } from './getSubteam.js';
import { getSubteamPolicy } from './getSubteamPolicy.js';
import { ActivityQueue } from './lib/activityQueue.js';
import { list } from './list.js';
import { listActivityLog } from './listActivityLog.js';
import { listAudit } from './listAudit.js';
import { listDirectory } from './listDirectory.js';
import { listMembers } from './listMembers.js';
import { listOwnAudit } from './listOwnAudit.js';
import { listPolicies } from './listPolicies.js';
import { listSubteamCandidates } from './listSubteamCandidates.js';
import { listSubteamMembers } from './listSubteamMembers.js';
import { listSubteams } from './listSubteams.js';
import { placeAuditHold } from './placeAuditHold.js';
import { releaseAuditHold } from './releaseAuditHold.js';
import { removeSubteamMember } from './removeSubteamMember.js';
import { reportActivity } from './reportActivity.js';
import { resendActivation } from './resendActivation.js';
import { resetPassword } from './resetPassword.js';
import { resetTwoFactor } from './resetTwoFactor.js';
import { setAppConfig } from './setAppConfig.js';
import { setAppData } from './setAppData.js';
import { setAuditSettings } from './setAuditSettings.js';
import { setMemberRole } from './setMemberRole.js';
import { setPolicy } from './setPolicy.js';
import { setSubteamMemberRole } from './setSubteamMemberRole.js';
import { update } from './update.js';
import { updateSubteam } from './updateSubteam.js';

/** @typedef {import('../../index.js').Puter} Puter */

// Every `this`-context method exposed on the module, rebound in the
// constructor so both `puter.teams.create(...)` and destructured
// `const { create } = puter.teams` calls keep the right `this`.
const METHODS = [
    'create', 'list', 'get', 'update', 'delete',
    'listMembers', 'createMember', 'resendActivation',
    'disableMember', 'enableMember', 'resetPassword', 'resetTwoFactor', 'deleteMemberAccount', 'setMemberRole',
    'listAudit', 'listOwnAudit', 'listDirectory', 'getDirectoryEntry', 'reportActivity',
    'getAppConfig', 'setAppConfig', 'deleteAppConfig',
    'listActivityLog', 'placeAuditHold', 'releaseAuditHold', 'getAuditSettings', 'setAuditSettings',
    'getAppData', 'setAppData', 'deleteAppData',
    'listPolicies', 'setPolicy', 'clearPolicy', 'getMemberPolicy',
    'listSubteams', 'getSubteam', 'createSubteam', 'updateSubteam', 'deleteSubteam',
    'listSubteamMembers', 'addSubteamMember', 'removeSubteamMember', 'changeSubteamMembers', 'getSubteamPolicy',
    'setSubteamMemberRole', 'listSubteamCandidates',
];

/**
 * The `puter.teams` module. The public surface reads teams, keeps the app's
 * own config for one, and manages members from an app the deployment allows
 * once the team's owner turns that on. The rest of team administration
 * (creating teams, provisioning accounts, credentials, settings) only an
 * account's own session can call, and `reportActivity` is limited to apps the
 * deployment allows, so those methods are omitted from the public types below.
 *
 * Every method takes a team `uid`, never a handle: a handle is a mutable
 * label that deleting the team releases, so a stored one can later resolve
 * to a different team.
 *
 * Method implementations live in the sibling files as `this`-context functions
 * whose JSDoc (including the per-form `@overload` declarations) is the source
 * of truth for the public signatures — `types/` is generated from it, never
 * edited by hand.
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
    createMember = createMember;
    resendActivation = resendActivation;
    disableMember = disableMember;
    enableMember = enableMember;
    resetPassword = resetPassword;
    resetTwoFactor = resetTwoFactor;
    deleteMemberAccount = deleteMemberAccount;
    setMemberRole = setMemberRole;

    listAudit = listAudit;
    listOwnAudit = listOwnAudit;
    listDirectory = listDirectory;
    getDirectoryEntry = getDirectoryEntry;
    reportActivity = reportActivity;

    getAppConfig = getAppConfig;
    setAppConfig = setAppConfig;
    deleteAppConfig = deleteAppConfig;
    listActivityLog = listActivityLog;
    placeAuditHold = placeAuditHold;
    releaseAuditHold = releaseAuditHold;
    getAuditSettings = getAuditSettings;
    setAuditSettings = setAuditSettings;

    getAppData = getAppData;
    setAppData = setAppData;
    deleteAppData = deleteAppData;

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
 * The public face of the module: derived from the class, with the internal
 * `puter` handle and queue, the legacy `authToken` accessor, and every method
 * most callers can't use omitted. `list`, `get`, `listMembers`,
 * `listDirectory`, `getDirectoryEntry`, `listSubteams`, `getSubteam`,
 * `listSubteamMembers`, the member management methods an allowed app can
 * call, and the `AppConfig` and deprecated `AppData` methods are what remains.
 *
 * @typedef {import('../../lib/types.js').OmitMembers<
 *     typeof TeamsModule,
 *     'puter' | 'authToken' | 'activityQueue'
 *     | 'create' | 'update' | 'delete'
 *     | 'createMember' | 'resendActivation'
 *     | 'resetPassword' | 'resetTwoFactor'
 *     | 'listAudit' | 'listOwnAudit' | 'reportActivity'
 *     | 'listActivityLog' | 'placeAuditHold' | 'releaseAuditHold' | 'getAuditSettings' | 'setAuditSettings'
 *     | 'listPolicies' | 'setPolicy' | 'clearPolicy' | 'getMemberPolicy'
 *     | 'createSubteam' | 'updateSubteam' | 'deleteSubteam'
 *     | 'addSubteamMember' | 'removeSubteamMember' | 'changeSubteamMembers' | 'getSubteamPolicy'
 *     | 'setSubteamMemberRole' | 'listSubteamCandidates'
 * >} TeamsConstructor
 */

export const Teams = /** @type {TeamsConstructor} */ (TeamsModule);

export default Teams;
