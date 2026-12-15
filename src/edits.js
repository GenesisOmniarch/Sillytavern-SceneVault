/**
 * SceneVault — streamed scene passages and legacy edit blocks.
 *
 * The AI does not rewrite whole messages. It answers with a list of edits
 *
 *   <edit>
 *   <before>text copied verbatim from the scene</before>
 *   <after>replacement (empty = delete)</after>
 *   <reason>why</reason>
 *   </edit>
 *   …
 *   <done/>
 *
 * so the output costs only as much as the changes themselves. <before> alone
 * locates an edit (a message number, if the AI writes one, is only a hint). Edits are
 * parsed while the reply is still streaming and applied one by one; the
 * completed blocks are retained locally for playback after an interruption.
 * The retired scope="range" format is only supported for locally saved records.
 */

import { restoreRegexed } from './regex.js';

/** Opening tag of an edit block, whatever its attributes (`<edits>` is not one). */
const OPEN_RE = /<edit\b([^>]*)>/gi;

/** Half-width digits (models sometimes write ３ for 3). */
function asciiDigits(text) {
    return String(text ?? '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

/**
 * Message number from the attributes of an opening tag: `id="3"`, `id=3`,
 * `id="#3"`, `id="[#3 名前]"`, `id="3-1"`, `message="3"`, `id="３"`, …
 * @returns {number|null}
 */
export function editNumber(attrs) {
    const a = asciiDigits(attrs);
    const named = /\b(?:id|message|msg|message_id|num|number|no|index|target)\s*=\s*["'“”‘’]?[^"'“”‘’>\d]*?(\d+)/i.exec(a);
    if (named) return Number(named[1]);
    const any = /(\d+)/.exec(a);
    return any ? Number(any[1]) : null;
}

/** Message number written inside a block (`<id>3</id>`, a `[#3 名前]` heading), if any. */
function numberInBlock(block) {
    const b = asciiDigits(block);
    const tag = /<(id|message|msg|num|number|no)\s*>\s*\[?#?\s*(\d+)[^<]*<\/\1\s*>/i.exec(b);
    if (tag) return Number(tag[2]);
    const heading = /<before\s*>\s*\[#(\d+)/i.exec(b);
    return heading ? Number(heading[1]) : null;
}
/** Only explicitly marked blocks may replace a range by number. */
function rangeNumber(attrs) {
    const a = asciiDigits(attrs);
    if (!/\bscope\s*=\s*(?:"range"|'range'|range(?=\s|$))/i.test(a)) return undefined;
    const hit = /(?:^|\s)id\s*=\s*(?:"([1-9]\d*)"|'([1-9]\d*)'|([1-9]\d*)(?=\s|$))/i.exec(a);
    const n = Number(hit?.[1] ?? hit?.[2] ?? hit?.[3]);
    return Number.isSafeInteger(n) ? n : null;
}
const CLOSE_RE = /<\/edit\b[^>]*>/i;
const DONE_RE = /<done\s*\/?\s*>|<\/edits\s*>/i;
// A completion tag in quoted/replacement prose is data, not a terminator.
function doneBoundary(text) {
    const tags = /<(\/?)(edit|before|after|reason|done|edits)\b([^>]*)>/gi;
    let inEdit = false;
    let field = '';
    for (const m of text.matchAll(tags)) {
        const name = m[2].toLowerCase();
        const closing = Boolean(m[1]);
        if (field) {
            if (closing && name === field) field = '';
            continue;
        }
        if ((name === 'done' || name === 'edits') && DONE_RE.test(m[0])) return m.index;
        if (name === 'edit') inEdit = !closing && !/\/\s*$/.test(m[3]);
        else if (inEdit && !closing && ['before', 'after', 'reason'].includes(name) && !/\/\s*$/.test(m[3])) field = name;
    }
    return -1;
}

export function editKey(e) {
    return JSON.stringify([e.num, e.before, e.after]);
}

function lastEdits(edits) {
    const keys = new Set();
    const out = [];
    for (let i = edits.length - 1; i >= 0; i--) {
        const e = edits[i];
        // A malformed block is never a replacement for a completed edit.
        if (e.before != null && e.after != null && !e.range) {
            const key = editKey(e);
            if (keys.has(key)) continue;
            keys.add(key);
        }
        out.push(e);
    }
    return out.reverse();
}

const HEADING_RE = /^\s*\[#\d+[^\]\n]*\]\s*\n/;

/**
 * Removes reasoning blocks. An unclosed reasoning block (still streaming)
 * hides everything after it.
 */
export function visibleText(raw) {
    let text = String(raw ?? '').replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1\s*>/gi, '');
    const open = text.search(/<(think|thinking|reasoning)>/i);
    if (open >= 0) text = text.slice(0, open);
    // Reasoning without the opening tag ("…</think>" at the start).
    const close = text.search(/<\/(think|thinking|reasoning)\s*>/i);
    if (close >= 0) {
        const firstEdit = text.search(/<edit\b/i);
        if (firstEdit < 0 || close < firstEdit) text = text.slice(text.indexOf('>', close) + 1);
    }
    return text;
}

/** Reasoning tags removed but their content kept (an unclosed <think> that hid the edits). */
function unwrappedText(raw) {
    return String(raw ?? '').replace(/<\/?(think|thinking|reasoning)\s*>/gi, '');
}

/** Content of a tag, without the one line break that usually follows/precedes the tags. */
function tagBody(block, tag) {
    if (new RegExp(`<${tag}\\s*/>`, 'i').test(block)) return '';
    const m = block.match(new RegExp(`<${tag}\\s*>([\\s\\S]*?)<\\/${tag}\\s*>`, 'i'));
    if (!m) return null;
    return m[1].replace(/^[ \t]*\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
}

/**
 * @typedef {Object} ParsedEdit
 * @property {number} num      message number (1-based)
 * @property {string|null} before
 * @property {string|null} after
 * @property {string} reason
 */

/** End of the last closed tag of a block (the point after which the block is complete). */
function closedEnd(block, tag) {
    const re = new RegExp(`<\\/${tag}\\s*>|<${tag}\\s*/>`, 'gi');
    let end = -1;
    let m;
    while ((m = re.exec(block))) end = m.index + m[0].length;
    return end;
}

/**
 * Parses the complete edit blocks of a (possibly still streaming) reply.
 *
 * Models do not always close the blocks: `</edit>` may be missing or written
 * as `</edit id="3">`. A block therefore counts as complete when it is closed,
 * when the next block starts, when its <reason> is closed, or, once the reply
 * has ended (final), when its <after> is closed.
 * @param {string} raw
 * @param {{final?: boolean}} [opts]
 * @returns {{edits: ParsedEdit[], done: boolean, partial: boolean, tail: string}}
 *   done: the AI said it finished; partial: an edit block was cut off;
 *   tail: text after the last complete block.
 */
export function parseEdits(raw, { final = false } = {}) {
    let text = visibleText(raw);
    if (final && !/<edit\b/i.test(text) && /<edit\b/i.test(String(raw ?? ''))) text = unwrappedText(raw);
    const stop = doneBoundary(text);
    if (stop >= 0) text = text.slice(0, stop);
    const opens = [];
    let m;
    OPEN_RE.lastIndex = 0;
    while ((m = OPEN_RE.exec(text))) {
        if (/\/\s*$/.test(m[1])) continue; // <edit/>
        opens.push({ num: editNumber(m[1]), range: rangeNumber(m[1]), start: m.index, body: m.index + m[0].length });
    }
    const edits = [];
    let end = 0;
    for (let i = 0; i < opens.length; i++) {
        const o = opens[i];
        const next = i + 1 < opens.length ? opens[i + 1].start : text.length;
        let block = text.slice(o.body, next);
        let blockEnd = -1;
        const close = CLOSE_RE.exec(block);
        if (close) {
            blockEnd = o.body + close.index + close[0].length;
            block = block.slice(0, close.index);
        } else if (o.range === undefined) {
            const afterEnd = closedEnd(block, 'after');
            const reasonEnd = closedEnd(block, 'reason');
            if (afterEnd >= 0 && (i + 1 < opens.length || final || stop >= 0 || reasonEnd > afterEnd)) {
                const cut = Math.max(afterEnd, reasonEnd);
                blockEnd = o.body + cut;
                block = block.slice(0, cut);
            } else if (i + 1 < opens.length) {
                // A broken block followed by another one: reported as unusable.
                blockEnd = next;
            }
        }
        if (blockEnd < 0 && o.range !== undefined && i + 1 < opens.length) {
            edits.push({ num: o.range, before: null, after: null, reason: '', range: true });
            end = next;
            continue;
        }
        if (blockEnd < 0) break;
        let before = tagBody(block, 'before');
        let after = tagBody(block, 'after');
        if (before != null) before = before.replace(HEADING_RE, '');
        if (after != null) after = after.replace(HEADING_RE, '');
        const reason = (tagBody(block, 'reason') ?? '').trim();
        edits.push(o.range === undefined ? { num: o.num ?? numberInBlock(block), before, after, reason }
            : { num: o.range, before, after, reason, range: true });
        end = blockEnd;
    }
    const tail = text.slice(end);
    const unclosedRange = /<edit\b([^>]*?)>/i.exec(tail);
    const rangePartial = unclosedRange && rangeNumber(unclosedRange[1]) !== undefined;
    const done = !rangePartial && stop >= 0;
    const partial = !done && /<edit\b/i.test(tail);
    return { edits: lastEdits(edits), done, partial, tail };
}

/**
 * The edit block still being written at the end of a streamed reply, once
 * its <before> is complete: `after` is what has arrived of <after> so far.
 * @param {string} tail text after the last complete block (parseEdits().tail)
 * @returns {{num: number, before: string, after: string, afterComplete: boolean}|null}
 */
export function parseOpenEdit(tail) {
    const open = /<edit\b([^>]*)>/i.exec(tail);
    if (!open) return null;
    const body = tail.slice(open.index + open[0].length);
    const b = /<before\s*>([\s\S]*?)<\/before\s*>/i.exec(body);
    const range = rangeNumber(open[1]);
    if (!b && range === undefined) return null;
    const rest = b ? body.slice(b.index + b[0].length) : body;
    const a = /<after\s*>/i.exec(rest);
    if (!a) return null;
    let after = rest.slice(a.index + a[0].length);
    const close = after.search(/<\/after\s*>/i);
    const afterComplete = close >= 0;
    if (afterComplete) after = after.slice(0, close);
    else after = after.replace(/<[^>]*$/, ''); // a closing tag still arriving
    const trimEdge = (x) => x.replace(/^[ \t]*\r?\n/, '');
    const before = b ? trimEdge(b[1]).replace(/\r?\n[ \t]*$/, '').replace(HEADING_RE, '') : null;
    after = trimEdge(after).replace(HEADING_RE, '');
    if (afterComplete) after = after.replace(/\r?\n[ \t]*$/, '');
    return range === undefined ? { num: editNumber(open[1]) ?? numberInBlock(body), before, after, afterComplete }
        : { num: range, before, after, afterComplete, range: true };
}

/** Writes edits back in the canonical format (used to resume a reply). */
export function serializeEdits(edits) {
    return edits.map((e) => [
        '<edit>',
        `<before>${e.before ?? ''}</before>`,
        `<after>${e.after ?? ''}</after>`,
        `<reason>${e.reason ?? ''}</reason>`,
        '</edit>',
    ].join('\n')).join('\n');
}

/* ------------------------------------------------------------------------ */
/* Locating and applying edits                                               */
/* ------------------------------------------------------------------------ */

const isHigh = (s, i) => {
    const c = s.charCodeAt(i);
    return c >= 0xd800 && c <= 0xdbff;
};

/** Length of the common prefix / suffix, never splitting a surrogate pair. */
function commonEdges(a, b) {
    const max = Math.min(a.length, b.length);
    let p = 0;
    while (p < max && a[p] === b[p]) p++;
    if (p > 0 && p < max && isHigh(a, p - 1)) p--;
    let s = 0;
    while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    if (s > 0 && s < max - p && isHigh(a, a.length - s - 1)) s--;
    return [p, s];
}

/** One character as compared by the tolerant match (width / case folded). */
function fold(ch) {
    const n = ch.normalize('NFKC');
    return (n.length === 1 ? n : ch).toLowerCase();
}

/**
 * Non-space characters of a text with their positions, for matching that
 * ignores differences in spaces and line breaks.
 */
function compact(text) {
    let chars = '';
    const pos = [];
    for (let i = 0; i < text.length; i++) {
        if (/\s/.test(text[i])) continue;
        chars += fold(text[i]);
        pos.push(i);
    }
    return { chars, pos };
}

function overlaps(spans, start, end) {
    return spans.some((s) => (start === end
        ? s.start < start && start < s.end
        : start < s.end && s.start < end && !(s.start === s.end && (s.start === start || s.start === end))));
}

/**
 * Applies edits to the messages of one request. Edits are located in the
 * texts exactly as they were sent (after regex scripts); the regex-hidden
 * parts are put back when the final text of a message is built.
 */
export class EditApplier {
    /**
     * @param {Object} p
     * @param {{messages: Array<{id:string}>}} p.scene
     * @param {Record<string,string>} p.rawTexts   texts the request was based on
     * @param {Record<string,string>|null} [p.sentTexts] the same texts as sent
     * @param {string[]} p.targetIds
     * @param {Record<string,[number,number]>|null} [p.ranges] per message, the only part (in the sent text) edits may change
     * @param {((messageId: string, text: string) => string)|null} [p.outputRegex] run on the text the AI writes (<after>)
     */
    constructor({ scene, rawTexts, sentTexts = null, targetIds, ranges = null, outputRegex = null }) {
        this.scene = scene;
        this.outputRegex = outputRegex;
        this.ranges = ranges ?? {};
        this.rawTexts = rawTexts;
        this.sentTexts = sentTexts ?? rawTexts;
        this.target = new Set(targetIds);
        /** @type {Map<string, Array<{start:number,end:number,text:string,seq:number}>>} */
        this.spans = new Map();
        this.lastStart = new Map();
        this.seq = 0;
        /** Every edit received, in order (accepted or not). */
        this.received = [];
        /** Accepted edits as change entries ({messageId, before, after, reason}). */
        this.accepted = [];
        this.warnings = [];
        this.completed = new Set(); // numbered passages, including unchanged ones
    }

    /**
     * Applies one edit.
     * @param {ParsedEdit} edit
     * @returns {{ok: boolean, messageId: string|null}}
     */
    /**
     * The message an edit belongs to. The number the AI gave is tried first;
     * when it is missing, unreadable or wrong (the text is not in that message),
     * the one target message whose text holds <before> is used.
     * @returns {{msg: object|null, loc: any, named: object|null}}
     */
    resolve(edit, partial = false) {
        const n = Number(edit.num);
        const named = Number.isInteger(n) && n > 0 ? this.scene.messages[n - 1] ?? null : null;
        const available = (m) => this.target.has(m.id) && !this.completed.has(this.scene.messages.indexOf(m) + 1);
        if (named && this.completed.has(n)) return { msg: null, loc: null, named };
        const at = (m) => this.locate(this.sentTexts[m.id] ?? '', edit, this.spans.get(m.id) ?? [], this.lastStart.get(m.id) ?? 0, partial, this.ranges[m.id] ?? null);
        // A number, when the AI wrote one, is only a hint.
        if (named && available(named)) {
            const loc = at(named);
            if (loc) return { msg: named, loc, named };
        }
        if (!edit.before) {
            // Text for an empty message: only possible when exactly one target is empty.
            const empty = this.scene.messages.filter((m) => available(m) && !(this.sentTexts[m.id] ?? '').trim());
            return empty.length === 1 ? { msg: empty[0], loc: at(empty[0]), named } : { msg: null, loc: null, named };
        }
        const hits = [];
        this.scene.messages.forEach((m, i) => {
            if (m === named || !available(m)) return;
            const loc = at(m);
            if (loc) hits.push({ msg: m, loc, i });
        });
        if (!hits.length) return { msg: null, loc: null, named };
        // Edits come in scene order: the first place at or after the last edited message.
        const real = hits.filter((x) => typeof x.loc !== 'string');
        const pool = real.length ? real : hits;
        const cursor = this.cursor ?? 0;
        const pick = pool.find((x) => x.i >= cursor) ?? pool[0];
        return { msg: pick.msg, loc: pick.loc, named };
    }

    /** Resolve by the requested range, never by content or another message. */
    passage(edit) {
        const msg = Number.isSafeInteger(edit.num) ? this.scene.messages[edit.num - 1] : null;
        if (!msg || !this.target.has(msg.id) || edit.before != null || !edit.after?.trim()) return null;
        const sent = this.sentTexts[msg.id] ?? '';
        const range = this.ranges[msg.id];
        const [a, b] = range ?? [0, sent.length];
        if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a || b > sent.length || (range && a === b)) return null;
        const before = sent.slice(a, b);
        let after = this.outputRegex && !edit.regexed ? this.outputRegex(msg.id, edit.after) : edit.after;
        if (!after.trim() || /<scene\b[^>]*\bboundary="SV-[^"]+"/i.test(after)) return null;
        if (range) {
            // Do not fuse the new passage with outside text at a line/sentence cut.
            after = (before.match(/^\s*/)?.[0] ?? '') + after.trim() + (before.match(/\s*$/)?.[0] ?? '');
        }
        const [prefix, suffix] = commonEdges(before, after);
        const span = { start: a + prefix, end: b - suffix, text: after.slice(prefix, after.length - suffix) };
        return { msg, before, after, loc: { matchStart: a, span } };
    }

    addPassage(edit) {
        const result = this.passage(edit);
        if (!result) {
            this.received.push(edit);
            this.warnings.push('番号・範囲・本文が不正な場面は反映しませんでした。');
            return { ok: false, messageId: null };
        }
        const { msg, before, after, loc } = result;
        const spans = this.spans.get(msg.id) ?? [];
        if (this.completed.has(edit.num)) return { ok: false, messageId: msg.id, repeated: true };
        if (spans.length) {
            this.received.push(edit);
            this.warnings.push(`メッセージ #${edit.num}: 反映済みの内容を保つため、この場面は重ねて反映しませんでした。`);
            return { ok: false, messageId: msg.id };
        }
        this.received.push({ ...edit, after, regexed: true });
        this.completed.add(edit.num);
        return before === after ? { ok: false, messageId: msg.id }
            : this.accept({ ...edit, before, after }, msg, loc);
    }

    add(edit, { replay = false } = {}) {
        // Only local, previously accepted 1.9.25 records may use the old range mode.
        if (edit.range && replay && edit.regexed) return this.addPassage(edit);
        const received = () => this.received.push(edit);
        const reject = (text, id = null) => {
            if (text) this.warnings.push(text);
            return { ok: false, messageId: id };
        };
        if (edit.range || edit.before == null || edit.after == null) {
            received();
            return reject('形式が不完全な修正（<before> か <after> がない）を無視しました。');
        }
        if (edit.before === edit.after) return reject(null);
        const shown = edit.before.length > 40 ? `${edit.before.slice(0, 40)}…` : edit.before;
        const { msg, loc, named } = this.resolve(edit);
        // The text the AI wrote goes through the chat's output regex, as a normal reply would
        // (edits carried over from a saved version already have).
        if (msg && this.outputRegex && !edit.carried && (loc === 'overlap' || (loc && typeof loc !== 'string'))) {
            const after = this.outputRegex(msg.id, edit.after);
            if (after !== edit.after) {
                const index = this.scene.messages.indexOf(msg) + 1;
                const regexed = { ...edit, after, regexed: true };
                const at = after === edit.before ? null : this.locate(this.sentTexts[msg.id] ?? '', regexed, this.spans.get(msg.id) ?? [], this.lastStart.get(msg.id) ?? 0, false, this.ranges[msg.id] ?? null);
                if (at === 'duplicate') return { ok: false, messageId: msg.id, repeated: true };
                received();
                edit.num = index;
                // Nothing left to change once the regex has run.
                if (after === edit.before) return { ok: false, messageId: msg.id };
                if (at === 'outside') return reject(`メッセージ #${index}: 修正箇所「${shown}」が今回推敲する範囲の外にあるため、この修正は反映していません。`, msg.id);
                if (!at || typeof at === 'string') return reject(`メッセージ #${index}: 修正箇所「${shown}」が別の修正と重なっているため、この修正は反映していません。`, msg.id);
                return this.accept(regexed, msg, at);
            }
        }
        // Already applied (a continuation repeating an edit it was sent): not received again.
        if (loc === 'duplicate') return { ok: false, messageId: msg.id, repeated: true };
        received();
        if (!msg) {
            return reject(edit.before
                ? `修正箇所「${shown}」が推敲対象のメッセージの本文に見つからなかったため、この修正は反映していません。`
                : '追加位置が指定されていない修正を反映できませんでした。', named?.id ?? null);
        }
        const index = this.scene.messages.indexOf(msg) + 1;
        edit.num = index;
        if (loc === 'outside') return reject(`メッセージ #${index}: 修正箇所「${shown}」が今回推敲する範囲の外にあるため、この修正は反映していません。`, msg.id);
        if (loc === 'overlap') return reject(`メッセージ #${index}: 修正箇所「${shown}」が別の修正と重なっているため、この修正は反映していません。`, msg.id);
        return this.accept(edit, msg, loc);
    }

    /** Records an edit placed at `loc`. */
    accept(edit, msg, loc) {
        const index = this.scene.messages.indexOf(msg) + 1;
        edit.num = index;
        const spans = this.spans.get(msg.id) ?? [];
        spans.push({ ...loc.span, seq: this.seq++ });
        spans.sort((a, b) => a.start - b.start || a.seq - b.seq);
        this.spans.set(msg.id, spans);
        this.lastStart.set(msg.id, loc.matchStart);
        this.cursor = index - 1;
        this.accepted.push({ messageId: msg.id, before: edit.before.trim(), after: edit.after.trim(), reason: edit.reason ?? '', ...(edit.carried ? { carried: true } : {}) });
        return { ok: true, messageId: msg.id };
    }

    /** Finds where an edit applies; returns the minimal changed span. */
    locate(sent, edit, spans, from, partial = false, range = null) {
        const { before, after } = edit;
        if (!before) {
            if (range) return null;
            // Only an empty message can take an edit without an anchor.
            if (sent.trim()) return null;
            return { span: { start: 0, end: sent.length, text: after }, matchStart: 0 };
        }
        // An <after> still being written only shares a prefix with <before>.
        const [p, s] = partial ? [commonEdges(before, after)[0], 0] : commonEdges(before, after);
        const text = after.slice(p, after.length - s);

        // 1) Exact occurrences.
        const exact = [];
        for (let i = sent.indexOf(before); i >= 0 && exact.length < 200; i = sent.indexOf(before, i + 1)) exact.push(i);
        let candidates = exact.map((i) => ({ matchStart: i, start: i + p, end: i + before.length - s }));

        // 2) Ignoring spaces / line breaks / width.
        if (!candidates.length) {
            const hay = compact(sent);
            const needle = compact(before);
            if (!needle.chars) return null;
            // Index of the k-th non-space character of `before` for a position in it.
            const nonSpaceBefore = (pos) => {
                let k = 0;
                for (let i = 0; i < pos; i++) if (!/\s/.test(before[i])) k++;
                return k;
            };
            const kp = nonSpaceBefore(p);
            const ks = nonSpaceBefore(before.length - s);
            for (let i = hay.chars.indexOf(needle.chars); i >= 0 && candidates.length < 200; i = hay.chars.indexOf(needle.chars, i + 1)) {
                const at = (k) => (k < needle.chars.length ? hay.pos[i + k] : hay.pos[i + needle.chars.length - 1] + 1);
                const start = at(kp);
                const end = ks === 0 ? hay.pos[i] : hay.pos[i + ks - 1] + 1;
                candidates.push({ matchStart: hay.pos[i], start: Math.min(start, end), end });
            }
        }
        if (!candidates.length) return null;
        if (range) {
            const inside = candidates.filter((c) => c.start >= range[0] && c.end <= range[1]);
            if (!inside.length) return 'outside';
            candidates = inside;
        }

        const same = (c) => spans.some((x) => x.start === c.start && x.end === c.end && x.text === text);
        if (candidates.some(same) && candidates.every((c) => same(c) || overlaps(spans, c.start, c.end))) return 'duplicate';
        const free = candidates.filter((c) => !overlaps(spans, c.start, c.end));
        if (!free.length) return 'overlap';
        const pick = free.find((c) => c.matchStart >= from) ?? free[0];
        let { start, end } = pick;
        // Deleting a whole line also removes its line break (the tags cannot carry it).
        if (!text && end > start && (start === 0 || sent[start - 1] === '\n') && sent[end] === '\n'
            && !overlaps(spans, start, end + 1) && (!range || end + 1 <= range[1])) end += 1;
        return { span: { start, end, text }, matchStart: pick.matchStart };
    }

    /**
     * The text of a message with an edit that has not finished arriving,
     * without accepting it. Null when it cannot be placed (yet).
     * @param {{num:number, before:string, after:string, afterComplete?:boolean}} edit
     * @returns {{messageId: string, text: string}|null}
     */
    preview(edit) {
        if (edit.range) return null;
        if (!edit.before) return null;
        const { msg, loc } = this.resolve(edit, !edit.afterComplete);
        if (!msg || !loc || typeof loc === 'string') return null;
        return { messageId: msg.id, text: this.build(msg.id, { ...loc.span, seq: Infinity }).text };
    }

    checkpoint() {
        return {
            received: this.received.slice(), accepted: this.accepted.slice(), warnings: this.warnings.slice(),
            spans: new Map([...this.spans].map(([id, spans]) => [id, spans.slice()])),
            lastStart: new Map(this.lastStart), completed: new Set(this.completed), seq: this.seq, cursor: this.cursor,
        };
    }

    rewind(checkpoint) {
        Object.assign(this, {
            ...checkpoint, received: checkpoint.received.slice(), accepted: checkpoint.accepted.slice(),
            warnings: checkpoint.warnings.slice(), lastStart: new Map(checkpoint.lastStart), completed: new Set(checkpoint.completed),
            spans: new Map([...checkpoint.spans].map(([id, spans]) => [id, spans.slice()])),
        });
    }

    /** Ids of the messages changed so far. */
    changedIds() {
        return [...this.spans.keys()].filter((id) => this.spans.get(id).length);
    }

    /**
     * The current text of one message.
     * @returns {{text: string, lost: string[]}}
     */
    build(messageId, extra = null) {
        const raw = this.rawTexts[messageId] ?? '';
        const sent = this.sentTexts[messageId] ?? raw;
        let spans = this.spans.get(messageId) ?? [];
        if (extra) spans = [...spans, extra].sort((a, b) => a.start - b.start || a.seq - b.seq);
        if (!spans.length) return { text: raw, lost: [] };
        let out = '';
        let pos = 0;
        for (const sp of spans) {
            out += sent.slice(pos, sp.start) + sp.text;
            pos = Math.max(pos, sp.end);
        }
        out += sent.slice(pos);
        if (sent === raw) return { text: out, lost: [] };
        const r = restoreRegexed(raw, sent, out);
        return { text: r.text, lost: r.lost };
    }

    /** Texts of every message with the accepted edits applied. */
    texts() {
        const out = { ...this.rawTexts };
        const warnings = [];
        for (const id of this.changedIds()) {
            const r = this.build(id);
            out[id] = r.text;
            if (r.lost.length) {
                const n = this.scene.messages.findIndex((m) => m.id === id) + 1;
                warnings.push(`メッセージ #${n}: 正規表現で置き換えて送った部分をAIが書き換えたため、${r.lost.length}か所の元の内容（${r.lost.map((x) => `「${x.length > 30 ? `${x.slice(0, 30)}…` : x}」`).join('、')}）を戻せませんでした。必要なら差分から元に戻してください。`);
            }
        }
        // Safety: only target messages may change.
        for (const m of this.scene.messages) {
            if (!this.target.has(m.id) && out[m.id] !== this.rawTexts[m.id]) {
                throw new Error('検証エラー: 推敲対象外のメッセージに変更が検出されたため、結果を破棄しました。');
            }
        }
        return { texts: out, warnings };
    }
}

/**
 * Feeds a growing (streamed) reply into an applier, applying each edit block
 * once it is complete.
 */
export class EditStream {
    /** @param {EditApplier} applier */
    constructor(applier) {
        this.applier = applier;
        this.count = 0;
        this.done = false;
        this.partial = false;
        this.tail = '';
        this.lastText = null;
        this.snapshot = applier.checkpoint();
        this.keys = [];
        this.revision = 0;
    }

    /**
     * @param {string} text the whole reply received so far
     * @returns {string[]} ids of messages changed by the new edits
     */
    feed(text, { final = false } = {}) {
        if (text === this.lastText && !final) return [];
        this.lastText = text;
        const r = parseEdits(text, { final });
        this.done = r.done;
        this.partial = r.partial;
        this.tail = r.tail;
        const keys = r.edits.map(e => JSON.stringify(e));
        const append = this.keys.length <= keys.length && this.keys.every((k, i) => k === keys[i]);
        const changed = new Set();
        if (!append) {
            // A later duplicate superseded an earlier block. Replay this
            // response in its final order, preserving earlier requests.
            for (const id of this.applier.changedIds()) changed.add(id);
            this.applier.rewind(this.snapshot);
            this.count = 0;
        }
        const start = this.count;
        for (let i = start; i < r.edits.length; i++) {
            const res = this.applier.add({ ...r.edits[i] });
            if (res.ok) changed.add(res.messageId);
        }
        if (!append || keys.length > start) this.revision++;
        this.count = keys.length;
        this.keys = keys;
        return [...changed];
    }

    /**
     * The edit currently being written, applied tentatively (for display
     * only; it is accepted once its block is complete).
     * @returns {{messageId: string, text: string}|null}
     */
    tentative() {
        if (this.done) return null;
        const open = parseOpenEdit(this.tail);
        return open ? this.applier.preview(open) : null;
    }
}

/**
 * Says why a reply yielded no edit, for the error message.
 * @param {string} raw
 * @returns {string}
 */
export function explainNoEdits(raw) {
    const text = String(raw ?? '');
    if (!text.trim()) return 'AIの応答が空でした。';
    const len = `${text.length.toLocaleString()}文字`;
    const opens = (text.match(/<edit\b/gi) ?? []).length;
    if (!opens) {
        if (/<(think|thinking|reasoning)>/i.test(text) && !/<\/(think|thinking|reasoning)\s*>/i.test(text)) {
            return `AIの応答（${len}）が推論（<think>）のまま終わり、修正（<edit>）が書かれませんでした。`;
        }
        return `AIの応答（${len}）に修正（<edit>…</edit>）が一つも含まれていませんでした。`;
    }
    if (!/<before\s*>/i.test(text) || !/<after\s*>|<after\s*\/>/i.test(text)) {
        return `AIの応答（${len}）に <edit> が${opens}個ありましたが、<before>…</before> と <after>…</after> の形になっていませんでした。`;
    }
    const sample = (text.match(/<edit\b[^>]*>/i) ?? [''])[0].slice(0, 60);
    return `AIの応答（${len}）に <edit> が${opens}個ありましたが、修正として読み取れませんでした（書き方: ${sample}）。`;
}
