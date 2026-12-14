/**
 * SceneVault — how long refinement requests take, for choosing
 * "一度に推敲する量" (characters of target text per request).
 */

/** Requests kept in the log (settings.requestLog). */
export const REQUEST_LOG_MAX = 30;

/** Seconds one request should take, for the suggested amount. */
export const TARGET_SECONDS = 200;

/**
 * Adds one request to the log, newest first.
 * @param {object[]|undefined} list
 * @param {{at: number, chars: number, seconds: number, ok: boolean, error?: string, scene?: string, batch?: string}} entry
 */
export function addRequestLog(list, entry, max = REQUEST_LOG_MAX) {
    return [entry, ...(Array.isArray(list) ? list : [])].slice(0, max);
}

/**
 * The amount ("一度に推敲する量", characters) at which one request takes about
 * `target` seconds, measured from a request that sent `chars` characters and
 * took `seconds`; null when that request gives nothing to go by (too short,
 * or splitting would not make it shorter). Rounded down to 500.
 */
export function suggestBatchChars(entry, target = TARGET_SECONDS) {
    if (!entry || !(entry.chars > 0) || !(entry.seconds >= 30)) return null;
    if (entry.ok && entry.seconds <= target) return null;
    const value = Math.max(500, Math.floor((entry.chars * target) / entry.seconds / 500) * 500);
    return value < entry.chars ? value : null;
}
