/**
 * SceneVault — how long refinement requests take, for choosing
 * "一度に推敲する量" (characters of target text per request).
 */

/** Requests kept in the log (settings.requestLog). */
export const REQUEST_LOG_MAX = 30;

/** Seconds one request should take, for the suggested amount. */
export const TARGET_SECONDS = 250;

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

/**
 * Seconds of the attempt that succeeded, out of a request that took
 * `total` seconds in all: Tool Delivery's earlier attempts and its waits
 * (retry.history, Tool Delivery 0.5.8+) are left out.
 */
export function successSeconds(total, retry) {
    const spent = (retry?.history ?? []).reduce((n, h) => n + (h.seconds ?? 0) + (h.waitSeconds ?? 0), 0);
    return Math.max(0, Math.round(total - spent));
}

/**
 * The longest single attempt of a failed request (each attempt is one
 * request to the provider, which is what a time limit cuts); `total` when
 * Tool Delivery reported none.
 */
export function longestAttemptSeconds(total, retry) {
    const list = (retry?.history ?? []).map((h) => h.seconds).filter((x) => typeof x === 'number');
    return list.length ? Math.max(...list) : Math.round(total);
}

/**
 * How many characters one request handles in about `target` seconds, at the
 * speed of a successful request (chars in seconds); null when it is too
 * short to go by. Rounded down to 500.
 */
export function capacityChars(entry, target = TARGET_SECONDS) {
    if (!entry || !entry.ok || !(entry.chars > 0) || !(entry.seconds >= 10)) return null;
    return Math.max(500, Math.floor((entry.chars * target) / entry.seconds / 500) * 500);
}
