/**
 * SceneVault — small shared helpers (no SillyTavern dependencies).
 */

export const EXT_ID = 'SceneVault';
export const SETTINGS_KEY = 'sceneVault';

/** Creates a short, sortable, collision-resistant id. */
export function uid(prefix = '') {
    const time = Date.now().toString(36);
    const rand = Math.random().toString(36).slice(2, 8);
    return `${prefix}${time}${rand}`;
}

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function debounce(fn, ms) {
    let timer = null;
    const debounced = (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            fn(...args);
        }, ms);
    };
    debounced.flush = (...args) => {
        if (timer) {
            clearTimeout(timer);
            timer = null;
            fn(...args);
        }
    };
    debounced.cancel = () => {
        clearTimeout(timer);
        timer = null;
    };
    debounced.pending = () => timer !== null;
    return debounced;
}

const pad = (n) => String(n).padStart(2, '0');

export function formatDate(ts, withSeconds = false) {
    if (!ts) return '';
    const d = new Date(ts);
    const base = `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return withSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}

export function formatRelative(ts) {
    if (!ts) return '';
    const diff = Date.now() - ts;
    const sec = Math.round(diff / 1000);
    if (sec < 45) return 'たった今';
    const min = Math.round(sec / 60);
    if (min < 60) return `${min}分前`;
    const hr = Math.round(min / 60);
    if (hr < 24) return `${hr}時間前`;
    const day = Math.round(hr / 24);
    if (day < 7) return `${day}日前`;
    return formatDate(ts).slice(0, 10);
}

export function fileStamp(ts = Date.now()) {
    const d = new Date(ts);
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

export function deepClone(value) {
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
}

/** Makes a string usable as a download file name on every OS. */
export function safeFileName(name, fallback = 'scene') {
    const cleaned = String(name ?? '')
        .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);
    return cleaned || fallback;
}

export function downloadText(fileName, content, mime = 'text/plain') {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        let ok = false;
        try {
            ok = document.execCommand('copy');
        } catch { /* ignore */ }
        ta.remove();
        return ok;
    }
}

/** Unicode-safe base64 of a UTF-8 string. */
export function utf8ToBase64(text) {
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

export function truncate(text, max) {
    text = String(text ?? '');
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Normalises text for fuzzy comparisons (whitespace + full/half width). */
export function normalizeForMatch(text) {
    return String(text ?? '')
        .normalize('NFKC')
        .replace(/[\s　]+/g, '')
        .toLowerCase();
}

export function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
}

export function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

/** Splits a free-form tag string ("a, b、c") into a clean unique list. */
export function parseTags(input) {
    const parts = Array.isArray(input) ? input : String(input ?? '').split(/[,、，\n]/);
    const seen = new Set();
    const out = [];
    for (const p of parts) {
        const tag = String(p).trim().replace(/^#/, '').slice(0, 40);
        if (!tag) continue;
        const key = tag.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(tag);
    }
    return out;
}
