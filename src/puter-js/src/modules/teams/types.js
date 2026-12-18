// Shapes shared across the `puter.teams` operations. JSDoc-only; no runtime exports.

/**
 * What an account is in a team. An `admin` manages its accounts and settings;
 * billing, admins and the team's deletion are the `owner`'s.
 *
 * @typedef {'owner' | 'admin' | 'member'} TeamMemberRole
 */

/**
 * A team. `uid` is the only stable reference: `handle` is a label that
 * `update()` can change and deleting the team releases, so a stored
 * handle can later resolve to a different team.
 *
 * @typedef {Object} Team
 * @property {string} uid The team's unique identifier. Pass this to every other `puter.teams` method.
 * @property {string | null} name The team's display name.
 * @property {string | null} handle The team's short handle, unique while it exists. `null` when unset.
 * @property {boolean} isOwner Whether the caller is the owner account of this team.
 * @property {TeamMemberRole} role What the caller is in this team.
 * @property {boolean} directoryEnabled Whether apps acting for a member may read the member list
 * through `Teams.listDirectory()`. Off unless the owner or an admin turns it on.
 * @property {boolean} require2fa Whether the accounts this team provisioned, its admins and its owner must hold 2FA.
 * @property {string} createdAt When the team was created, in `YYYY-MM-DDTHH:MM:SSZ` format.
 * @property {TeamSeats} [seats] From `Teams.get()`, for the team's owner and admins only.
 */

/**
 * The accounts a team created.
 *
 * @typedef {Object} TeamSeats
 * @property {number} used How many there are, suspended ones included.
 * @property {number} disabled How many of them are suspended.
 * @property {number | null} limit The most the team may have. `null` when it couldn't be read.
 */

/**
 * Options for `Teams.create()`.
 *
 * @typedef {Object} CreateTeamOptions
 * @property {string} name The team's display name.
 * @property {string | null} [handle] A short handle, lowercase letters, digits and single hyphens.
 * Omit or pass `null` for none.
 */

/**
 * Attributes to change with `Teams.update()`. Omitted fields are left alone.
 *
 * @typedef {Object} UpdateTeamAttributes
 * @property {string} [name] The team's new display name.
 * @property {string | null} [handle] A new handle, or `null` to release the current one.
 * @property {boolean} [directoryEnabled] Whether apps acting for a member may read the member list.
 * Off by default; turning it on is recorded in the team's audit log.
 */

/**
 * An account belonging to a team.
 *
 * @typedef {Object} TeamDirectoryEntry
 * @property {string} username The colleague's Puter username.
 * @property {string} uuid Their account identifier, stable across a username change.
 * @property {TeamMemberRole} role What they are in the team.
 */

/**
 * A page of `Teams.listDirectory()`. `version` is a non-negative integer within
 * `Number.MAX_SAFE_INTEGER`, a hint that grows when the directory may have
 * changed; it is absent from a server that doesn't keep one.
 *
 * @typedef {import('../../lib/types.js').ListPage<TeamDirectoryEntry> & { version?: number }} TeamDirectoryPage
 */

/**
 * What `Teams.listDirectory()` resolves to when `ifVersion` is the directory's current version.
 *
 * @typedef {Object} TeamDirectoryUnchanged
 * @property {true} unchanged The directory hasn't changed since `ifVersion`.
 * @property {number} version The directory's current version.
 */

/**
 * @typedef {Object} TeamMember
 * @property {string} username The member's Puter username.
 * @property {boolean} [orgOwned] Whether the team provisioned and pays for this account, as opposed
 * to a pre-existing account that joined it. Absent when an app calls: it gets `username` only.
 * @property {TeamMemberRole} [role] What the account is in the team. Absent when an app calls.
 * @property {string} [createdAt] When the account joined the team. Absent when an app calls.
 * @property {string} [uuid] Present only when the team's owner or an admin calls with their own session or
 * API token; billing keys a seat's plan on it.
 * @property {boolean} [disabled] Whether the account is suspended; sent to the team's owner and admins only.
 * @property {boolean} [passwordPending] True until the account sets its own password; sent to the team's owner and admins only.
 * @property {boolean} [twoFactor] Whether the account has two-factor authentication; sent to the team's owner and admins only.
 */

/**
 * Details for the account `Teams.createMember()` provisions.
 *
 * @typedef {Object} CreateMemberOptions
 * @property {string} username The username for the new account. Must be free across all of Puter.
 * @property {string} [email] Optional. These accounts sign in by username, so an
 *   address is not needed; supply one only to have the team's notices delivered.
 *   If given it must not already own an account.
 */

/**
 * The one-time credential for an account that has not been used yet. It is
 * shown once and cannot be retrieved afterwards — deliver it out of band.
 *
 * @typedef {Object} TemporaryCredential
 * @property {string} username The account the credential is for.
 * @property {string} temporaryPassword The password the member signs in with once, then must change.
 */

/**
 * What `Teams.getAppConfig()` and `Teams.setAppConfig()` resolve to.
 *
 * @typedef {Object} TeamAppConfig
 * @property {Record<string, unknown> | null} config The object last saved with `Teams.setAppConfig()`, or `null` if there is none.
 * @property {boolean} setByOwner Whether the team's current owner saved `config`, or saved the same object again
 * after an admin did. `false` when there is no config.
 */

/**
 * One entry in a team's record of what it did to its accounts.
 *
 * @typedef {Object} TeamAuditEntry
 * @property {string} action What was done, e.g. `create_member`, `disable_member`, `delete_team`.
 * @property {string | null} reason The reason recorded with the action, when one was given.
 * @property {string | null} username The account the action was about. `null` if that account is gone.
 * @property {string | null} actorUsername Who performed it. `null` when Puter itself did.
 * @property {string} createdAt When it happened, in `YYYY-MM-DDTHH:MM:SSZ` format.
 */

/**
 * What a team lets one of its accounts do. A feature that is `false` fails with
 * `team_feature_disabled`.
 *
 * @typedef {Object} TeamPolicy
 * @property {boolean} ai AI models, voices and images.
 * @property {boolean} email Sending email.
 * @property {boolean} hosting Creating and changing websites.
 * @property {boolean} workers Creating and deploying workers.
 * @property {boolean} apiTokens Creating API tokens.
 * @property {'on' | 'team' | 'off'} sharing Sharing with anyone, only with people in the team, or with nobody.
 * @property {boolean} publicLinks Sharing with anyone who has the link.
 * @property {TeamAppAccess} apps The apps it can use.
 */

/**
 * An account's own policy. `apps` is missing when an app asks.
 *
 * @typedef {Omit<TeamPolicy, 'apps'> & { apps?: TeamAppAccess }} OwnTeamPolicy
 */

/**
 * @typedef {Object} TeamAppAccess
 * @property {'all' | 'allow' | 'block'} mode Every app, only `uids`, or every app except `uids`.
 * @property {string[]} uids App uids. Empty when `mode` is `all`.
 */

/**
 * Who a policy is for: everyone in the team, the accounts with a role, or one
 * account.
 *
 * @typedef {'team' | { role: 'admin' | 'member' } | { userUuid: string }} TeamPolicyTarget
 */

/**
 * The settings made for the team, a role or an account.
 *
 * @typedef {Object} TeamPolicyLayer
 * @property {'team' | 'role' | 'user'} scope Who the settings are for.
 * @property {string | null} scopeId The role, or the account's uuid. `null` for the team.
 * @property {string | null} username The account's username. `null` for the team and roles.
 * @property {Partial<TeamPolicy>} policy Only the keys that are set.
 * @property {number | null} updatedAt When it last changed, in milliseconds. `null` once cleared.
 */

/**
 * @typedef {Object} TeamPolicyChangeOptions
 * @property {number | null} [ifUpdatedAt] The `updatedAt` of the settings you read, or `null` if there were none. Leave it out to replace whatever is set.
 */

/** @typedef {{ uid: string, name: string, title: string }} TeamPolicyApp */

/**
 * A page of settings, with the apps those settings name. An app that no longer
 * exists is in a setting's `uids` but not in `apps`.
 *
 * @typedef {import('../../lib/types.js').ListPage<TeamPolicyLayer> & { apps: TeamPolicyApp[] }} TeamPolicyPage
 */

/**
 * @typedef {Object} ResolvedTeamPolicy
 * @property {TeamPolicy} policy What the account may do.
 * @property {Record<keyof TeamPolicy, 'user' | 'role' | 'team' | 'default'>} sources Where each value comes from.
 * @property {number | null} updatedAt When the account's own settings last changed, in milliseconds. `null` if it has none.
 * @property {TeamPolicyApp[]} apps The apps `policy` names.
 */

/**
 * Something the signed-in user did, for `Teams.reportActivity()`.
 *
 * @typedef {Object} TeamActivityEvent
 * @property {string} action Lowercase words joined by dots or underscores, at most 64 characters, such as `board.opened`.
 * @property {{ type: string, id?: string | null, name?: string | null } | null} [target] What it was done to.
 * @property {Record<string, unknown> | null} [details] At most 4096 bytes of JSON.
 */

export {};
