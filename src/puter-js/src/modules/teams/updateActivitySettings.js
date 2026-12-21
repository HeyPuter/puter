import { PuterJSError } from '../../lib/PuterJSError.js';
import { req, requireSegment } from './lib/req.js';

const MIN_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 3650;

/**
 * @overload
 * @param {string} uid
 * @param {import('./types.js').TeamActivitySettingsChange} change
 * @returns {Promise<import('./types.js').TeamActivitySettingsResult>}
 */
/**
 * Changes the settings of a team's activity log; a field left out is kept. The
 * team's owner and admins only. `export` sets where the log is sent, and
 * `{ mode: 'none' }` stops sending it.
 *
 * With `standingHold` on, every new record is kept and the purge is paused.
 * Turning it off resolves with `pastRetention`, the records the next purge
 * deletes. Rejects with `team_feature_unavailable` where holds or export are not
 * available on the server.
 *
 * @this {import('./index.js').TeamsModule}
 * @param {string} uid
 * @param {import('./types.js').TeamActivitySettingsChange} change
 * @returns {Promise<import('./types.js').TeamActivitySettingsResult>}
 */
export async function updateActivitySettings (uid, change) {
    const segment = requireSegment(uid, 'uid');
    const { retentionDays, standingHold, export: exportChange, ...rest } = change ?? {};
    const unknown = Object.keys(rest);
    if ( unknown.length ) {
        throw new PuterJSError(`\`${unknown[0]}\` is not a known setting`, 'invalid_request');
    }
    if ( retentionDays === undefined && standingHold === undefined && exportChange === undefined ) {
        throw new PuterJSError('Give `retentionDays`, `standingHold` or `export`', 'invalid_request');
    }
    if ( exportChange !== undefined && typeof /** @type {{ mode?: unknown } | null} */ (exportChange)?.mode !== 'string' ) {
        throw new PuterJSError('`export` must be an object with a `mode`', 'invalid_request');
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
    return /** @type {import('./types.js').TeamActivitySettingsResult} */ (
        await req(this.puter, 'PATCH', `/teams/${segment}/activity/settings`, {
            body: { retentionDays, standingHold, export: exportChange },
            operation: 'updateActivitySettings',
        })
    );
}
