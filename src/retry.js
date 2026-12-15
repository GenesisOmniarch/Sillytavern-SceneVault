/** SceneVault retry policy. Each failed send belongs to at most one budget. */
export const MAX_RETRIES = 10;
export const DEFAULT_RETRY_524 = 0;
export const DEFAULT_RETRY_INTERRUPTED = 3;

export function retryCount(value, fallback) {
    if (value == null || String(value).trim() === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(MAX_RETRIES, Math.trunc(n))) : fallback;
}

export function errorChain(err) {
    const chain = [];
    for (let e = err; e && chain.length < 8 && !chain.includes(e); e = e.cause) chain.push(e);
    return chain;
}

/** Detect only HTTP status evidence, not arbitrary numbers in an error or reply. */
export function httpStatus(err) {
    for (const e of errorChain(err)) {
        for (const candidate of [e, e.error].filter(Boolean)) {
            const message = typeof candidate === 'string' ? candidate : candidate.message;
            for (const value of [candidate.status, candidate.statusCode, candidate.response?.status,
                candidate === e.error && candidate.code]) {
                if (/^[45]\d{2}$/.test(String(value))) return Number(value);
            }
            const match = /\b(?:HTTP(?:\s*\/\s*[\d.]+)?(?:\s+(?:error|status))?|status(?:\s+code)?|error\s+code)\s*[:=]?\s*([45]\d{2})\b/i.exec(message ?? '');
            if (match) return Number(match[1]);
        }
    }
    return null;
}

export function retryDecision(err, settings, used, { chunks = 0, gained = false } = {}) {
    if (err?.name === 'GenerationCancelled' || err?.name === 'AbortError'
        || /検証エラー|履歴が変更/.test(err?.message ?? '')) return null;
    const status = httpStatus(err);
    const temporary = status === 408 || [500, 502, 503, 504, 520, 521, 522, 523].includes(status);
    const dropped = !status && (err?.incomplete || err?.name === 'StreamStalledError' || chunks > 0
        || errorChain(err).some(e => /\b(?:ECONN\w*|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)\b|fetch failed|failed to fetch|network(?: error| connection)|timed? ?out|タイムアウト|接続が切断/i.test(e?.message ?? String(e))));
    const key = status === 524 ? 'timeout524' : (temporary || dropped) ? 'interrupted' : null;
    if (!key) return null;
    const max = key === 'timeout524' ? retryCount(settings.retry524, DEFAULT_RETRY_524)
        : retryCount(settings.retryInterrupted, settings.autoContinue === false ? 0 : DEFAULT_RETRY_INTERRUPTED);
    const n = (used[key] ?? 0) + 1;
    if (n > max) return null;
    const delays = key === 'timeout524' ? [5000, 15000, 30000] : [3000, 10000, 30000];
    return { key, n, max, delay: gained ? 1000 : delays[Math.min(n - 1, delays.length - 1)],
        label: key === 'timeout524' ? 'HTTP 524' : '接続・応答の中断' };
}
