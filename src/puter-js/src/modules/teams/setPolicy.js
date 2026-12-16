import { policyRoute } from './lib/policyRoute.js';
import { req } from './lib/req.js';

/**
 * Replaces what a team, a role or an account is set to. A key left out of
 * `policy` falls back to the role's setting, then the team's, then allowed.
 * The team's owner and admins only, and only the owner sets what admins may do.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamPolicyTarget} target
 * @param {Partial<import('./types.js').TeamPolicy>} policy
 * @returns {Promise<import('./types.js').TeamPolicyLayer>}
 */
export async function setPolicy (uid, target, policy) {
    return /** @type {import('./types.js').TeamPolicyLayer} */ (
        await req(this.puter, 'PUT', policyRoute(uid, target), {
            body: { policy },
            operation: 'setPolicy',
        })
    );
}
