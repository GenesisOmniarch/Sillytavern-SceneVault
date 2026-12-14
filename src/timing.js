/**
 * SceneVault — how long refinement requests take (measured, per request).
 */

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

