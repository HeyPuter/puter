import * as utils from '../../lib/utils.js';
import { parseCounterArgs } from './lib/args.js';
import { assertKeyPresent, assertKeySize, parseCounterTtl } from './lib/validate.js';

/** @typedef {import('./types.js').KVIncrementObject} KVIncrementObject */
/** @typedef {import('./types.js').KVIncrementPath} KVIncrementPath */
/** @typedef {import('./types.js').KVOptConfig} KVOptConfig */
/** @typedef {import('./types.js').KVValue} KVValue */

/**
 * @template [T = KVValue]
 * @overload
 * @param {string} key
 * @param {KVIncrementPath} pathAndAmount
 * @param {KVOptConfig} [optConfig]
 * @returns {Promise<T>}
 */
/**
 * @overload
 * @param {string} key
 * @param {KVOptConfig} optConfig
 * @returns {Promise<number>}
 */
/**
 * @overload
 * @param {string} key
 * @param {number} [amount]
 * @param {KVOptConfig} [optConfig]
 * @returns {Promise<number>}
 */
/**
 * @template [T = KVValue]
 * @overload
 * @param {string} key
 * @param {KVIncrementPath} pathAndAmount
 * @param {number | string | null} [ttl] Seconds until the key expires, as a number or numeric string, given only to a key with no expiry. `null` sets no expiry.
 * @param {KVOptConfig} [optConfig]
 * @returns {Promise<T>}
 */
/**
 * @overload
 * @param {string} key
 * @param {number} [amount]
 * @param {number | string | null} [ttl] Seconds until the key expires, as a number or numeric string, given only to a key with no expiry. `null` sets no expiry.
 * @param {KVOptConfig} [optConfig]
 * @returns {Promise<number>}
 */
/**
 * @template [T = KVValue]
 * @overload
 * @param {KVIncrementObject} options
 * @returns {Promise<T>}
 */
/**
 * Increments the value of a key, returning the new value. If the key does
 * not exist — or has expired — it is initialized to `0` first and loses any
 * TTL the old value had.
 *
 * `amount` defaults to `1`, or maps dot-separated paths within an object
 * value to the amount to increment each by; with a path map the call returns
 * the whole stored value, not just the changed field. Rejects with
 * `value_not_a_number` when the target — the whole value, or with a path map
 * the field at that path — isn't a number, and `invalid_path` when a path
 * runs through something that isn't an object or through a missing list
 * element.
 *
 * `ttl` gives a key with no expiry one that many seconds from now, in the
 * same atomic write as the increment, and a key that already has an expiry
 * keeps it. Rejects with `ttl_invalid` unless `ttl` is a whole number above 0.
 *
 * @this {import('./index.js').KVModule}
 * @param {string | KVIncrementObject} keyOrOptions
 * @param {number | KVIncrementPath | KVOptConfig} [amountOrMap]
 * @param {number | string | KVOptConfig | null} [ttlOrOptConfig]
 * @param {KVOptConfig} [optConfig]
 * @returns {Promise<unknown>}
 */
export async function incr (keyOrOptions, amountOrMap, ttlOrOptConfig, optConfig) {
    const options = parseCounterArgs(keyOrOptions, amountOrMap, ttlOrOptConfig, optConfig);
    assertKeyPresent(options.key);
    assertKeySize(options.key);
    options.ttl = parseCounterTtl(options.ttl);
    this.guiCache.invalidate(options.key);
    return await utils.makeDriverMethod({ iface: 'puter-kvstore', method: 'incr', argNames: ['key'], puter: this.puter })(options);
}
