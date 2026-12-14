/**
 * SceneVault — SillyTavern Regex extension support.
 *
 * In a normal chat, every message goes through the Regex extension before it
 * is put into the prompt ("Alter Outgoing Prompt" scripts, with depth limits).
 * SceneVault sends the scene the same way. Scripts without an "only" flag
 * change what the user sends (user input) and what the AI replies (AI
 * output); SceneVault runs them on the text the AI writes for each edit.
 *
 * The scene itself keeps the raw text. When the AI returns a refined message,
 * the parts the regex removed or replaced (status blocks, hidden tags…) are put
 * back into the AI's text at the corresponding positions, so refining never
 * loses them.
 */

import { diffText, OP_EQUAL, OP_INSERT, OP_DELETE } from './diff.js';

const PLACEMENT_USER_INPUT = 1;
const PLACEMENT_AI_OUTPUT = 2;

let enginePromise = null;

/** Loads SillyTavern's own regex engine module (same instance ST uses). */
function loadEngine() {
    if (!enginePromise) {
        const url = new URL('../../../regex/engine.js', import.meta.url).href;
        enginePromise = import(/* webpackIgnore: true */ url).catch((e) => {
            console.warn('[SceneVault] regex engine unavailable', e);
            return null;
        });
    }
    return enginePromise;
}

/**
 * Returns the texts as a normal chat prompt would contain them.
 * @param {{messages: Array<{id:string, role:string}>}} scene
 * @param {Record<string,string>} texts raw texts
 * @returns {Promise<{texts: Record<string,string>, changedIds: string[], available: boolean}>}
 */
export async function promptTexts(scene, texts) {
    const out = { ...texts };
    const engine = await loadEngine();
    if (typeof engine?.getRegexedString !== 'function') return { texts: out, changedIds: [], available: false };
    const user = engine.regex_placement?.USER_INPUT ?? PLACEMENT_USER_INPUT;
    const ai = engine.regex_placement?.AI_OUTPUT ?? PLACEMENT_AI_OUTPUT;
    const changedIds = [];
    const n = scene.messages.length;
    scene.messages.forEach((m, index) => {
        const raw = texts[m.id] ?? '';
        try {
            const r = engine.getRegexedString(raw, m.role === 'user' ? user : ai, { isPrompt: true, depth: n - index - 1 });
            if (typeof r === 'string' && r !== raw) {
                out[m.id] = r;
                changedIds.push(m.id);
            }
        } catch (e) {
            console.warn('[SceneVault] regex failed for a message', e);
        }
    });
    return { texts: out, changedIds, available: true };
}

/**
 * The "input / output" regex of a normal chat (scripts without an "only"
 * flag): user input for user messages, AI output for the others. Null when
 * the Regex extension is not available.
 * @param {{messages: Array<{id:string, role:string}>}} scene
 * @returns {Promise<((messageId: string, text: string) => string)|null>}
 */
export async function outputRegexer(scene) {
    const engine = await loadEngine();
    if (typeof engine?.getRegexedString !== 'function') return null;
    const user = engine.regex_placement?.USER_INPUT ?? PLACEMENT_USER_INPUT;
    const ai = engine.regex_placement?.AI_OUTPUT ?? PLACEMENT_AI_OUTPUT;
    const roles = new Map(scene.messages.map((m) => [m.id, m.role]));
    return (messageId, text) => {
        if (!text) return text;
        try {
            const r = engine.getRegexedString(text, roles.get(messageId) === 'user' ? user : ai);
            return typeof r === 'string' ? r : text;
        } catch (e) {
            console.warn('[SceneVault] output regex failed', e);
            return text;
        }
    };
}

/** Diff operations annotated with positions on both sides. */
function spans(oldText, newText) {
    const list = [];
    let o = 0;
    let n = 0;
    for (const { op, text } of diffText(oldText, newText, { semantic: false })) {
        const len = text.length;
        if (op === OP_EQUAL) {
            list.push({ op, oldStart: o, oldEnd: o + len, newStart: n, newEnd: n + len, text });
            o += len;
            n += len;
        } else if (op === OP_DELETE) {
            list.push({ op, oldStart: o, oldEnd: o + len, newStart: n, newEnd: n, text });
            o += len;
        } else if (op === OP_INSERT) {
            list.push({ op, oldStart: o, oldEnd: o, newStart: n, newEnd: n + len, text });
            n += len;
        }
    }
    return list;
}

/** Maps a position of the prompt text to the AI's text. */
function mapPoint(map, p) {
    // Prefer an unchanged stretch that contains the point.
    for (const s of map) {
        if (s.op === OP_EQUAL && s.oldStart <= p && p <= s.oldEnd) return s.newStart + (p - s.oldStart);
    }
    for (const s of map) {
        if (s.op === OP_DELETE && s.oldStart <= p && p <= s.oldEnd) return s.newStart;
    }
    return map.length ? map[map.length - 1].newEnd : 0;
}

/**
 * Maps a range of a raw message text to the same range of its regexed text.
 * @returns {[number, number]}
 */
export function mapRawRange(raw, regexed, start, end) {
    if (raw === regexed) return [start, end];
    const map = spans(raw, regexed);
    const a = start === 0 ? 0 : mapPoint(map, start);
    const b = end === raw.length ? regexed.length : mapPoint(map, end);
    return [Math.min(a, b), Math.max(a, b)];
}

/** Maps a range of the prompt text if the AI left it untouched. */
function mapRange(map, start, end) {
    for (const s of map) {
        if (s.op === OP_EQUAL && s.oldStart <= start && end <= s.oldEnd) {
            return [s.newStart + (start - s.oldStart), s.newStart + (end - s.oldStart)];
        }
    }
    return null;
}

/**
 * Puts the parts changed by regex back into the AI's version of a message.
 * @param {string} raw      original message text
 * @param {string} regexed  the same message as it was sent (after regex)
 * @param {string} output   the AI's refined version of `regexed`
 * @returns {{text: string, restored: number, lost: string[]}}
 */
export function restoreRegexed(raw, regexed, output) {
    if (raw === regexed) return { text: output, restored: 0, lost: [] };
    const toPrompt = spans(raw, regexed);
    const toOutput = spans(regexed, output);
    const edits = [];
    const lost = [];
    // Group raw→prompt changes into blocks of (removed raw text, prompt text).
    for (let i = 0; i < toPrompt.length; i++) {
        if (toPrompt[i].op === OP_EQUAL) continue;
        let del = '';
        let ins = '';
        const start = toPrompt[i].newStart;
        while (i < toPrompt.length && toPrompt[i].op !== OP_EQUAL) {
            if (toPrompt[i].op === OP_DELETE) del += toPrompt[i].text;
            else ins += toPrompt[i].text;
            i++;
        }
        i--;
        if (!ins) {
            // Blocks at the very start / end of the message stay there.
            const at = start === 0 ? 0 : start === regexed.length ? output.length : mapPoint(toOutput, start);
            edits.push({ at, end: null, text: del, order: start });
        } else {
            const range = mapRange(toOutput, start, start + ins.length);
            if (range) edits.push({ at: range[0], end: range[1], text: del, order: start });
            else lost.push(del);
        }
    }
    edits.sort((a, b) => b.at - a.at || b.order - a.order);
    let text = output;
    for (const e of edits) {
        text = text.slice(0, e.at) + e.text + text.slice(e.end ?? e.at);
    }
    return { text, restored: edits.length, lost };
}
