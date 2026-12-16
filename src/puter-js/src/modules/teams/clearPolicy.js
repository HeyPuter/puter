import { policyRoute } from './lib/policyRoute.js';
import { req } from './lib/req.js';

/**
 * Removes every setting made for a team, a role or an account. The team's
 * owner and admins only, and only the owner for admins.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamPolicyTarget} target
 * @returns {Promise<void>}
 */
export async function clearPolicy (uid, target) {
    await req(this.puter, 'DELETE', policyRoute(uid, target), { operation: 'clearPolicy' });
}
