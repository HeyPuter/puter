import { PuterJSError } from '../../lib/PuterJSError.js';
import { req, requireSegment } from './lib/req.js';

const MIN_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 3650;

/**
 * Changes the settings of a team's activity log; a field left out is kept. The
 * team's owner and admins only.
 *
 * With `standingHold` on, every new record is kept and the purge is paused.
 * Turning it off resolves with `pastRetention`, the records the next purge
 * deletes. Rejects with `audit_holds_unavailable` where holds are not available.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamAuditSettingsChange} change
 * @returns {Promise<import('./types.js').TeamAuditSettingsResult>}
 */
export async function setAuditSettings (uid, change) {
    const segment = requireSegment(uid, 'uid');
    const { retentionDays, standingHold, ...rest } = change ?? {};
    const unknown = Object.keys(rest);
    if ( unknown.length ) {
        throw new PuterJSError(`\`${unknown[0]}\` is not a known setting`, 'invalid_request');
    }
    if ( retentionDays === undefined && standingHold === undefined ) {
        throw new PuterJSError('Give `retentionDays` or `standingHold`', 'invalid_request');
    }
    if (
        retentionDays !== undefined &&
        ! (Number.isInteger(retentionDays) && retentionDays >= MIN_RETENTION_DAYS && retentionDays <= MAX_RETENTION_DAYS)
    ) {
        throw new PuterJSError(
            `\`retentionDays\` must be a whole number from ${MIN_RETENTION_DAYS} to ${MAX_RETENTION_DAYS}`,
            'invalid_request',
        );
    }
    if ( standingHold !== undefined && typeof standingHold !== 'boolean' ) {
        throw new PuterJSError('`standingHold` must be true or false', 'invalid_request');
    }
    return /** @type {import('./types.js').TeamAuditSettingsResult} */ (
        await req(this.puter, 'PUT', `/teams/${segment}/audit/settings`, {
            body: { retentionDays, standingHold },
            operation: 'setAuditSettings',
        })
    );
}
