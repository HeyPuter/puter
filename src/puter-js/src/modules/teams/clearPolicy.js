import { policyRoute } from './lib/policyRoute.js';
import { req } from './lib/req.js';

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamPolicyTarget} target
 * @param {import('./types.js').TeamPolicyChangeOptions} [options]
 * @returns {Promise<void>}
 */
/**
 * Removes every setting made for a team, a role, a subteam or an account. The team's
 * owner and admins only, and only the owner for admins. `ifUpdatedAt` works as
 * in `setPolicy()`.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamPolicyTarget} target
 * @param {import('./types.js').TeamPolicyChangeOptions} [options]
 * @returns {Promise<void>}
 */
export async function clearPolicy (uid, target, { ifUpdatedAt } = {}) {
    await req(this.puter, 'DELETE', policyRoute(uid, target), {
        body: { ifUpdatedAt },
        operation: 'clearPolicy',
    });
}
