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
 * @property {TeamMemberRole} role What the caller is in this team.
 * @property {number} createdAt When the team was created, in epoch milliseconds.
 * @property {boolean} directoryEnabled Whether apps acting for a member may read the member list
 * through `Teams.listDirectory()`. Off unless the owner or an admin turns it on.
 * @property {boolean} require2fa Whether the accounts this team provisioned, its admins and its owner must hold 2FA.
 * @property {TeamFeatures} [features] Which of the team's features it can use. A server
 *     without feature reporting leaves it out.
 * @property {boolean} [appsManageEnabled] Whether the team's owner lets apps Puter allows manage
 * the team's members. For the team's owner and admins only.
 * @property {TeamSeats} [seats] For the team's owner and admins only.
 */

/**
 * Whether a team can use a feature: `available`, `plan_required` (the team's
 * plan doesn't include it) or `unavailable` (not offered on this server).
 *
 * @typedef {'available' | 'plan_required' | 'unavailable'} TeamFeatureState
 */

/**
 * @typedef {Record<'subteams' | 'policies' | 'directorySync' | 'domains' | 'domainAutoCreate'
 *     | 'activityLog' | 'activityExport' | 'activityHolds' | 'appManagement', TeamFeatureState>} TeamFeatures
 */

/**
 * The accounts a team created.
 *
 * @typedef {Object} TeamSeats
 * @property {number} used How many there are, suspended ones included.
 * @property {number} disabled How many of them are suspended.
 * @property {number | null} limit The most the team may have. `null` when there is no limit or it couldn't be read.
 * @property {boolean} unlimited Whether the team has no limit.
 * @property {boolean} domainOnly Whether new accounts must use one of the team's domains.
 * @property {number} [offDomainAccounts] How many accounts use an address outside the team's domains.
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
 * Off by default; turning it on is recorded in the team's activity log.
 * @property {boolean} [require2fa] Whether the accounts this team provisioned, its admins and its owner must hold 2FA.
 * The caller and the team's owner need 2FA on their own accounts first.
 * @property {boolean} [appsManageEnabled] Whether apps Puter allows may manage the team's members
 * for its owner and admins. The owner's own session only; recorded in the team's activity log.
 * Send it on its own: with any other attribute the call rejects with `bad_request`.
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
 * An account of a team, as its owner and admins see it.
 *
 * @typedef {Object} TeamMember
 * @property {string} uuid The account's identifier, stable across a username change.
 * @property {string} username The member's Puter username.
 * @property {string | null} [name] The person's name as the team's directory sent it, `null` when
 * it sent none or the team didn't provision the account. Left out for apps and workers.
 * @property {string | null} [email] The address of an account the team provisioned, else `null`.
 * Left out for apps and workers.
 * @property {TeamMemberRole} role What the account is in the team.
 * @property {boolean} orgOwned Whether the team provisioned and pays for this account, as opposed
 * to a pre-existing account that joined it.
 * @property {boolean} disabled Whether the account is suspended.
 * @property {boolean} passwordPending True until the account sets its own password.
 * @property {boolean} twoFactor Whether the account has two-factor authentication.
 * @property {number} createdAt When the account joined the team, in epoch milliseconds.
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
 * The one-time credential for an account. It is shown once and cannot be
 * retrieved afterwards, so deliver it out of band.
 *
 * @typedef {Object} TemporaryCredential
 * @property {string} temporaryPassword The password the member signs in with once, then must change.
 */

/**
 * What `Teams.createMember()` resolves to. The password is null for an address
 * on a domain that requires single sign-on: the account has none.
 *
 * @typedef {TeamMember & { temporaryPassword: string | null }} CreatedTeamMember
 */

/**
 * What `Teams.updateMember()` changes. Omitted fields are left alone.
 *
 * @typedef {Object} UpdateMemberAttributes
 * @property {'admin' | 'member'} [role] The owner only.
 * @property {boolean} [disabled] `true` suspends the account and ends its sessions; `false` restores it.
 * @property {string} [email] A new address for an account whose address isn't confirmed yet.
 */

/**
 * An app a manager allowed to manage the team's members.
 *
 * @typedef {Object} TeamAppGrant
 * @property {string} appUid
 * @property {string | null} name
 * @property {string | null} title
 * @property {string} [userUuid] With `all: true`, the manager who allowed it.
 * @property {string} [username] With `all: true`, that manager's username.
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
 * Who a policy is for: everyone in the team, the accounts with a role, the
 * accounts in a subteam, or one account.
 *
 * @typedef {'team' | { role: 'admin' | 'member' } | { subteamUid: string } | { userUuid: string }} TeamPolicyTarget
 */

/**
 * The settings made for the team, a role, a subteam or an account.
 *
 * @typedef {Object} TeamPolicyLayer
 * @property {'team' | 'role' | 'subteam' | 'user'} scope Who the settings are for.
 * @property {string | null} scopeId The role, the subteam's uid, or the account's uuid. `null` for the team.
 * @property {string | null} username The account's username. `null` for the team, roles and subteams.
 * @property {Partial<TeamPolicy>} policy Only the keys that are set.
 * @property {number | null} updatedAt When it last changed, in milliseconds. `null` once cleared.
 * @property {boolean} [setByOwner] An account's settings: whether the team's owner set them last.
 * @property {boolean} [locked] An admin's settings the owner set: only the owner changes them.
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
 * @property {Record<keyof TeamPolicy, 'user' | 'subteam' | 'role' | 'team' | 'default'>} sources Where each value comes from.
 * @property {number | null} updatedAt When the account's own settings last changed, in milliseconds. `null` if it has none.
 * @property {TeamPolicyApp[]} apps The apps `policy` names.
 */

/**
 * A subteam's settings, from `Teams.getSubteamPolicy()`, with the apps they name.
 *
 * @typedef {TeamPolicyLayer & {
 *     apps: TeamPolicyApp[],
 *     managerKeys?: string[],
 *     setBySubteamAdmin?: boolean,
 *     teamAllows?: TeamPolicy,
 * }} TeamSubteamPolicy
 *
 * `managerKeys` are the keys a manager set, which a subteam admin can't change. `setBySubteamAdmin`
 * is true when a subteam admin set any key. Both come with the answers to `setPolicy()` and `clearPolicy()` on a subteam too.
 */

/**
 * A named group of a team's accounts. A subteam holds accounts, never other
 * subteams.
 *
 * @typedef {Object} TeamSubteam
 * @property {string} uid The subteam's unique identifier.
 * @property {string} name Its name. Names of subteams made in the team don't have to be unique.
 * @property {'team' | 'directory'} managedBy `directory` for one the team's directory sync made: its name and
 * members change there, and only its description and settings can change through `puter.teams`.
 * @property {string | null} description
 * @property {'admin' | null} [memberRole] What an account is in the subteam, in a session: listed for an account, and from `getSubteam()` the caller's.
 * @property {string | null} [externalId] The identity provider's id for the group. Sent to the team's owner and admins, in their own session, only.
 * @property {number} memberCount How many accounts it holds, of those the caller can see.
 * @property {number} version Goes up with every change to the subteam, its members included.
 * @property {number} createdAt When it was made, in epoch milliseconds.
 * @property {number} updatedAt When it or its members last changed, in epoch milliseconds.
 */

/**
 * A page of `Teams.listSubteams()`.
 *
 * @typedef {import('../../lib/types.js').ListPage<TeamSubteam>} TeamSubteamPage
 */

/**
 * What narrows `Teams.listSubteams()`.
 *
 * @typedef {Object} TeamSubteamFilter
 * @property {string} [userUuid] The subteams this account is in. Anyone other than the team's owner and admins
 * may only pass their own.
 * @property {string} [name] Subteams with this name, ignoring case.
 * @property {string} [namePrefix] Subteams whose name starts with this, compared like `name`. Not with `name`.
 * @property {string} [externalId] The subteam with this identity provider id. The team's owner and admins, in their own session, only.
 */

/**
 * An account in a subteam.
 *
 * @typedef {Object} TeamSubteamMember
 * @property {string} uuid The account's identifier.
 * @property {string} username
 * @property {number} addedAt When it was added to the subteam, in epoch milliseconds.
 * @property {boolean} [disabled] Whether the account is suspended; sent to the team's owner and admins, in their own session, only.
 * @property {boolean} [passwordPending] True until the account sets its own password; sent to the team's owner and admins, in their own session, only.
 * @property {string | null} [name] As on `TeamMember`; sent to the team's owner and admins, in their own session, only.
 * @property {string | null} [email] As on `TeamMember`; sent to the team's owner and admins, in their own session, only.
 * @property {'admin' | null} [role] What the account is in the subteam. Sent in a session only.
 * @property {TeamMemberRole} [teamRole] What the account is in the team. Sent in a session only.
 */

/**
 * An account of the team, for picking a subteam's members.
 *
 * @typedef {Object} TeamSubteamCandidate
 * @property {string} uuid
 * @property {string} username
 * @property {TeamMemberRole} role What the account is in the team.
 * @property {boolean} inSubteam Whether it is already in the subteam.
 */

/**
 * What `Teams.setSubteamMemberRole()` set.
 *
 * @typedef {Object} TeamSubteamMemberRoleResult
 * @property {string} userUuid
 * @property {'admin' | null} role
 */

/**
 * Options for `Teams.createSubteam()`.
 *
 * @typedef {Object} CreateSubteamOptions
 * @property {string} name 1 to 256 characters.
 * @property {string | null} [description] Up to 500 characters.
 */

/**
 * What `Teams.updateSubteam()` changes. Omitted fields are left alone.
 *
 * @typedef {Object} UpdateSubteamAttributes
 * @property {string} [name] 1 to 256 characters.
 * @property {string | null} [description] Up to 500 characters, or `null` to clear it.
 */

/**
 * The accounts `Teams.changeSubteamMembers()` adds and removes, by uuid. Up to
 * 100 in all.
 *
 * @typedef {Object} TeamSubteamMemberChange
 * @property {string[]} [add]
 * @property {string[]} [remove]
 */

/**
 * What happened to one account of a subteam change.
 *
 * @typedef {Object} TeamSubteamMemberResult
 * @property {string} userUuid
 * @property {'add' | 'remove'} op
 * @property {'added' | 'already_member' | 'removed' | 'not_member' | 'refused'} status
 * @property {'not_a_team_member' | 'subteam_limit_reached'} [code] Why the account was refused.
 * @property {number} [limit] With `subteam_limit_reached`: how many of the team's subteams an account can be in.
 */

/**
 * Something the signed-in user did, for `Teams.reportActivity()`.
 *
 * @typedef {Object} TeamActivityEvent
 * @property {string} action Lowercase words joined by dots or underscores, at most 64 characters, such as `board.opened`.
 * @property {{ type: string, id?: string | null, name?: string | null } | null} [target] What it was done to.
 * @property {Record<string, unknown> | null} [details] At most 4096 bytes of JSON.
 */

/**
 * What narrows a team's activity log. `since` and `until` are epoch milliseconds.
 *
 * @typedef {Object} TeamActivityFilter
 * @property {'team' | 'auth' | 'file' | 'share' | 'app' | 'usage'} [category]
 * @property {string} [action] One action, such as `file.opened`.
 * @property {string} [app] An app uid.
 * @property {string} [username] What that account did, or what was done to it.
 * @property {string} [targetId] What it was done to.
 * @property {number} [since] Records at or after this time.
 * @property {number} [until] Records before this time.
 */

/**
 * One record in a team's activity log.
 *
 * @typedef {Object} TeamActivityRecord
 * @property {string} id
 * @property {string} ref Names the record to `placeActivityHold()` and `releaseActivityHold()`. Opaque.
 * @property {number} createdAt When it happened, in epoch milliseconds.
 * @property {string} category
 * @property {string} action
 * @property {string} source `platform`, `app` or `import`.
 * @property {string | null} username Who did it.
 * @property {string | null} targetUsername The account it was done to.
 * @property {{ type: string, id: string | null, name: string | null } | null} target
 * @property {{ uid: string, name: string | null } | null} app
 * @property {string | null} ip
 * @property {string | null} userAgent
 * @property {Record<string, unknown> | null} details
 * @property {boolean} held Whether the record is on hold.
 */

/**
 * One of the caller's own records, from `listOwnActivity()`. It has no `ref`
 * or `held`.
 *
 * @typedef {Omit<TeamActivityRecord, 'ref' | 'held'>} TeamOwnActivityRecord
 */

/**
 * Which records a hold or release is for: records by `ref`, the records a
 * filter matches, or every record.
 *
 * @typedef {{ refs: string[] } | { filter: TeamActivityFilter } | { all: true }} TeamHoldScope
 */

/**
 * @typedef {Object} TeamHoldResult
 * @property {number} held Records newly put on hold. Records already held are not counted.
 * @property {string} [cursor] Present when more records remain. Pass it as `cursor` to carry on.
 */

/**
 * @typedef {Object} TeamReleaseResult
 * @property {number} released Records released.
 * @property {number} pastRetention How many of those the next purge deletes.
 * @property {string} [cursor] Present when more records remain. Pass it as `cursor` to carry on.
 */

/**
 * Where a team's activity log is sent, as `getActivitySettings()` shows it. Secrets are never sent back.
 *
 * @typedef {Object} TeamActivityExport
 * @property {'none' | 'sentinel' | 'webhook'} mode
 * @property {string[] | null} categories The categories sent. `null` for all of them.
 * @property {TeamSentinelTarget | null} sentinel
 * @property {{ url: string } | null} webhook
 * @property {boolean} hasSecret
 * @property {boolean} hasToken
 * @property {TeamActivityExportStatus | null} status
 */

/**
 * @typedef {Object} TeamSentinelTarget
 * @property {string} tenantId
 * @property {string} clientId
 * @property {string} endpoint The logs ingestion URL.
 * @property {string} dcrId The data collection rule's immutable id.
 * @property {string} stream
 */

/**
 * @typedef {Object} TeamActivityExportStatus
 * @property {number | null} lastSuccessAt In epoch milliseconds.
 * @property {number | null} lastErrorAt In epoch milliseconds.
 * @property {string | null} lastError
 * @property {number} sentCount
 * @property {number} failures Failures in a row since the last success.
 */

/**
 * Where to send a team's activity log. `{ mode: 'none' }` turns sending off.
 *
 * @typedef {{ mode: 'none' }
 *     | { mode: 'sentinel', categories?: string[] | null, sentinel: TeamSentinelTarget, secret?: string }
 *     | { mode: 'webhook', categories?: string[] | null, webhook: { url: string }, secret?: string, token?: string | null }} TeamActivityExportChange
 */

/**
 * The settings of a team's activity log.
 *
 * @typedef {Object} TeamActivitySettings
 * @property {boolean} recordsActivity False when only the team's own actions are recorded.
 * @property {number} retentionDays How long records are kept, from 30 to 3650.
 * @property {boolean} holdsAvailable Whether holds can be used on this server.
 * @property {boolean} standingHold Whether every record is kept and the purge is paused.
 * @property {number | null} standingHoldSince When the standing hold began, in epoch milliseconds.
 * @property {boolean} exportAvailable Whether SIEM export can be used on this server.
 * @property {TeamActivityExport} export Where the log is sent.
 */

/**
 * @typedef {Object} TeamActivitySettingsChange
 * @property {number} [retentionDays] A whole number from 30 to 3650.
 * @property {boolean} [standingHold] Keep every record, and pause the purge.
 * @property {TeamActivityExportChange} [export] Where to send the log.
 */

/**
 * @typedef {TeamActivitySettings & { pastRetention?: number }} TeamActivitySettingsResult
 * `pastRetention` is set when the standing hold is turned off: the records the next purge deletes.
 */

/**
 * What `testActivityExport()` resolves to.
 *
 * @typedef {Object} TeamActivityExportTest
 * @property {boolean} success Whether the receiver accepted the test record.
 * @property {string | null} error Why it didn't.
 */

/**
 * The paging options every `puter.teams` list method takes.
 *
 * @typedef {Object} TeamListOptions
 * @property {number} [limit] Most items in the page.
 * @property {string | null} [cursor] A page's `cursor`, to get the next one. `null` or absent for the first.
 * @property {boolean} [includeTotal] Add `total`, the count across all pages.
 */

/**
 * @typedef {TeamListOptions & { stream: true }} TeamStreamOptions
 */

export {};
