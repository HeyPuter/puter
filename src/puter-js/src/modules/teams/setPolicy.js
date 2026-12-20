import { policyRoute } from './lib/policyRoute.js';
import { req } from './lib/req.js';

/**
 * Replaces what a team, a role, a subteam or an account is set to. A key left
 * out of an account's settings falls back to its subteams', then its role's,
 * then the team's, then allowed; an account in several subteams gets the most
 * permissive value they set. A subteam's settings hold its admins and the
 * owner too. The team's owner and admins only, and only the owner sets what
 * admins may do. A subteam's admin may set that subteam's settings, only
 * narrower than the team's: otherwise `team_policy_exceeds_team`. An admin
 * changing settings the owner set on it gets `team_policy_locked`.
 * Pass `ifUpdatedAt` to keep a change someone else made since you read the
 * settings: the call rejects with `team_policy_conflict` instead.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamPolicyTarget} target
 * @param {Partial<import('./types.js').TeamPolicy>} policy
 * @param {import('./types.js').TeamPolicyChangeOptions} [options]
 * @returns {Promise<import('./types.js').TeamPolicyLayer>}
 */
export async function setPolicy (uid, target, policy, { ifUpdatedAt } = {}) {
    return /** @type {import('./types.js').TeamPolicyLayer} */ (
        await req(this.puter, 'PUT', policyRoute(uid, target), {
            body: { policy, ifUpdatedAt },
            operation: 'setPolicy',
        })
    );
}
