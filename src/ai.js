/**
 * SceneVault — AI refinement: prompt building, generation through
 * SillyTavern's current connection, response parsing, safety validation and
 * association of AI-written reasons with programmatically detected changes.
 */

import { normalizeForMatch } from './util.js';
import { restoreRegexed, mapRawRange } from './regex.js';

export const DEFAULT_SYSTEM_PROMPT = `あなたは熟練した小説・ロールプレイ文章の編集者です。ユーザーとAIキャラクターのやり取りから切り出された「シーン」を推敲します。

推敲の原則:
- 各メッセージの話者・視点・人称・口調・キャラクター性・出来事の事実関係を保つ。
- 原文の言語で書く。改行、*アクション*、「台詞」、Markdown、HTML などの書式は原文の流儀を保つ。
- 冗長さを削り、描写の具体性・リズム・自然さを高める。ただし原文の良さや意図は損なわない。
- 変更が不要な箇所は無理に変えない。`;

export const DEFAULT_AUTO_GUIDE = '文章表現、描写、構成、テンポ、自然さを総合的に見直し、シーン全体の完成度を高めてください。誤字脱字・不自然な言い回し・重複表現の修正、情景や感情の描写の補強、文のリズムの調整を含みます。';

const FORMAT_RULES = `## 出力形式（厳守）
メッセージ全文を書き直して出力しないでください。変更する箇所だけを、修正1件ごとに次のブロックで出力してください。変更しない部分は一切出力しません。

<edit>
<before>変更前の文字列（本文から一字一句そのまま抜き出す）</before>
<after>変更後の文字列</after>
<reason>具体的な変更理由（日本語で簡潔に）</reason>
</edit>

- <edit> はシーンの中で出てくる順（前のメッセージから順に、同じメッセージ内では本文の順）に出力してください。
- 修正箇所は <before> の文字列で本文から探します。<before> はシーン全体で位置が1か所に決まる長さにしてください（短い語句や、ほかのメッセージにも出てくる文なら前後の語句も含める）。ただし必要以上に長くせず、目安は1〜2文までです。
- 文章を追加するときは、追加する位置の直前（または直後）にある既存の文章を <before> に入れ、<after> にはその文章に追加分を加えたものを書いてください。
- 削除するときは <after></after> を空にしてください。
- 離れた複数の箇所を1つの <edit> にまとめないでください。<edit> 同士の <before> が重ならないようにしてください。
- メッセージ番号の見出し（[#番号]）は <before>/<after> に含めないでください。推敲対象外のメッセージの <edit> は出力しないでください。メッセージの統合・分割・追加・削除はしないでください。
- すべての修正を出力し終えたら、最後に <done/> と書いてください。修正が不要なら <done/> だけを出力してください。
上記以外の前置き・説明・コードブロックは出力しないでください。`;

export const SCENE_FORMAT_HISTORY = 'history';
export const SCENE_FORMAT_SINGLE = 'single';

/** Chat role of a scene message when sent as chat history. */
function historyRole(m) {
    if (m.role === 'user') return 'user';
    if (m.role === 'system') return 'system';
    return 'assistant';
}

/** Heading put in front of each history message so the AI can refer to it. */
export function historyHeading(index, m) {
    return `[#${index + 1}${m.name ? ` ${m.name}` : ''}]`;
}

/**
 * Builds the refinement request.
 *
 * Target excerpts are assistant messages. Non-target context keeps its
 * history role (history format) or is grouped into consecutive user blocks
 * (compact format). The separate editing task stays a user message. Original
 * roles and message numbers are kept as source metadata.
 * @param {object} p
 * @param {any} p.scene
 * @param {Record<string,string>} p.texts     texts to send (the base of the refinement)
 * @param {string[]} p.targetIds
 * @param {'auto'|'instruction'} p.method
 * @param {string} p.instruction
 * @param {{systemPrompt?: string, autoGuide?: string}} p.settings
 * @param {'history'|'single'} [p.format]
 * @returns {{systemPrompt: string, prompt: string, taskText: string, history: Array<{role:string,content:string}>}}
 */
export function buildPrompt({ scene, texts, targetIds, method, instruction, settings = {}, format = SCENE_FORMAT_SINGLE, part = null, mapBody = text => text }) {
    const target = new Set(targetIds);
    const total = scene.messages.length;
    const isAll = targetIds.length === total;
    const speakers = [...new Set(scene.messages.map((m) => m.name).filter(Boolean))];
    const asHistory = format === SCENE_FORMAT_HISTORY;

    const systemPrompt = `${(settings.systemPrompt || DEFAULT_SYSTEM_PROMPT).trim()}\n\n${FORMAT_RULES}`;

    const lines = [];
    lines.push('# シーン');
    if (asHistory) {
        lines.push(`ここまでのチャット履歴のうち、見出し [#1]〜[#${total}] の付いた全${total}件のメッセージが推敲するシーンです（見出しはメッセージ番号と話者を示すもので、本文には含まれません）。`);
    }
    if (!asHistory) lines.push('前にある <scene> の <msg id> は、送信メッセージが分かれていても同じシーン内の番号です。');
    lines.push('送信上の assistant ロールは推敲用の形式です。見出しや属性に示した元の話者・役割は変えないでください。');
    if (speakers.length) lines.push(`登場する話者: ${speakers.join('、')}`);
    lines.push('');
    lines.push('# 推敲方針');
    if (method === 'instruction') {
        lines.push('ユーザーから次の指示がありました。この指示に沿って推敲してください。');
        lines.push('"""');
        lines.push(instruction.trim());
        lines.push('"""');
    } else {
        lines.push((settings.autoGuide || DEFAULT_AUTO_GUIDE).trim());
    }
    lines.push('');
    lines.push('# 推敲対象');
    const nums = scene.messages.map((m, i) => (target.has(m.id) ? i + 1 : null)).filter(Boolean);
    const partNum = part ? scene.messages.findIndex((m) => m.id === part.id) + 1 : 0;
    if (part) {
        lines.push(`メッセージ #${partNum} は長いため${part.count}回に分けて推敲します。今回は ${part.index + 1}/${part.count} 番目の部分として、先に渡した #${partNum} の <part> 内だけを推敲してください。`);
        lines.push(`この範囲の外（メッセージ #${partNum} の他の部分、ほかのメッセージ）は前後の文脈として参照するだけで、変更も出力もしないでください。`);
    } else if (isAll) {
        lines.push(`シーン全体（全${total}件のメッセージ）を推敲してください。`);
    } else {
        lines.push(`メッセージ番号 ${nums.join(', ')} のみを推敲してください（${nums.length}/${total}件）。`);
        lines.push('それ以外のメッセージは前後の文脈として参照するだけで、変更も出力もしないでください。');
    }

    const rows = [];
    scene.messages.forEach((m, i) => {
        const text = texts[m.id] ?? '';
        const add = (content, selected, excerpt = false) => rows.push({ m, i, content, selected, excerpt });
        if (!part || m.id !== part.id) {
            add(text, !part && target.has(m.id));
            return;
        }
        // sent uses the post-regex UTF-16 coordinates used for edit matching.
        // Only a known range may separate nearby context from a repeated quote.
        const [start, end] = part.sent ?? [];
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end)
            && start >= 0 && end >= start && end <= text.length && text.slice(start, end) === part.text) {
            if (start > 0) add(text.slice(0, start), false);
            add(part.text, true, true);
            if (end < text.length) add(text.slice(end), false);
        } else {
            add(part.text, true, true);
        }
    });

    const history = [];
    if (asHistory) {
        for (const { m, i, content, selected, excerpt } of rows) {
            const originalRole = historyRole(m);
            let heading = historyHeading(i, m);
            if (selected && originalRole !== 'assistant') {
                heading = heading.slice(0, -1) + ` / 元の役割: ${originalRole}]`;
            }
            const body = mapBody(content);
            history.push({
                role: selected ? 'assistant' : originalRole,
                content: `${heading}\n${excerpt ? `<part>\n${body}\n</part>` : body}`,
            });
        }
    } else {
        // Group consecutive rows of the same outgoing role, retaining the
        // original order, XML IDs and speaker roles within each group.
        let group = [];
        let groupRole;
        const flush = () => {
            if (group.length) history.push({ role: groupRole, content: `<scene>\n${group.join('\n')}\n</scene>` });
            group = [];
        };
        for (const { m, i, content, selected, excerpt } of rows) {
            const outgoing = selected ? 'assistant' : 'user';
            if (groupRole !== outgoing) {
                flush();
                groupRole = outgoing;
            }
            const role = m.role === 'user' ? 'user' : m.role === 'system' ? 'narrator' : 'character';
            const name = (m.name || role).replace(/"/g, "'");
            const body = mapBody(content);
            group.push(`<msg id="${i + 1}" speaker="${name}" role="${role}" target="${selected ? 'yes' : 'no'}">\n${excerpt ? `<part>\n${body}\n</part>` : body}\n</msg>`);
        }
        flush();
    }
    lines.push('');
    lines.push(part
        ? `指定の出力形式（修正箇所ごとの <edit>…</edit>、最後に <done/>）で、メッセージ #${partNum} の <part> の範囲の修正箇所だけを出力してください。`
        : `指定の出力形式（修正箇所ごとの <edit>…</edit>、最後に <done/>）で、メッセージ番号 ${nums.join(', ')} の修正箇所だけを出力してください。`);

    const prompt = lines.join('\n');
    const taskText = `${systemPrompt}\n\n---\n\n${prompt}`;
    return { systemPrompt, prompt, taskText, history };
}

/**
 * Splits the target messages into consecutive batches of about `budget`
 * characters each (a batch always holds at least one message), so that every
 * request is about as long as a normal chat reply. budget <= 0: one batch.
 * @param {string[]} targetIds  in scene order
 * @param {Record<string,string>} texts
 * @param {number} budget
 * @returns {string[][]}
 */
export function splitBatches(targetIds, texts, budget) {
    if (!(budget > 0)) return targetIds.length ? [[...targetIds]] : [];
    const batches = [];
    let cur = [];
    let size = 0;
    for (const id of targetIds) {
        const len = (texts[id] ?? '').length;
        if (cur.length && size + len > budget) {
            batches.push(cur);
            cur = [];
            size = 0;
        }
        cur.push(id);
        size += len;
    }
    if (cur.length) batches.push(cur);
    return batches;
}

/**
 * End offsets of the pieces of a long text, cut at line breaks (or, inside a
 * line longer than the budget, after a sentence end) so that each piece is at
 * most about `budget` characters.
 * @returns {number[]} cut positions, the last one being text.length
 */
export function cutPoints(text, budget) {
    const units = [];
    // Line ends first; then sentence ends inside long lines.
    const re = /\n+/g;
    let pos = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
        units.push(m.index + m[0].length);
    }
    units.push(text.length);
    const ends = [];
    for (const end of units) {
        if (end - pos <= budget) {
            ends.push(end);
        } else {
            const line = text.slice(pos, end);
            const sre = /[。！？!?…]+[」』）)】"'”’]*/g;
            for (let m = sre.exec(line); m; m = sre.exec(line)) ends.push(pos + m.index + m[0].length);
            ends.push(end);
        }
        pos = end;
    }
    const cuts = [];
    let start = 0;
    let last = 0;
    for (const end of [...new Set(ends)].sort((a, b) => a - b)) {
        if (end <= last) continue;
        if (end - start > budget && last > start) {
            cuts.push(last);
            start = last;
        }
        last = end;
    }
    if (last > start || !cuts.length) cuts.push(text.length);
    return cuts.filter((c, i, a) => c > 0 && a.indexOf(c) === i);
}

/** A position in the text as sent, in the raw text. */
function toRawPoint(raw, sent, p) {
    if (raw === sent || p === 0) return p;
    if (p >= sent.length) return raw.length;
    return mapRawRange(sent, raw, p, p)[0];
}

/** Length of a raw range in the text as sent. */
function sentLength(raw, sent, start, end) {
    if (raw === sent) return end - start;
    const [a, b] = mapRawRange(raw, sent, start, end);
    return b - a;
}

/**
 * Like splitBatches, but a message longer than the budget is refined in
 * several requests, one piece (cut at line breaks) at a time.
 * @returns {{batches: string[][], parts: Array<{id:string,start:number,end:number,index:number,count:number}|null>}}
 */
export function planBatches(targetIds, texts, budget, sent = null) {
    const batches = [];
    const parts = [];
    if (!(budget > 0)) {
        if (targetIds.length) {
            batches.push([...targetIds]);
            parts.push(null);
        }
        return { batches, parts };
    }
    let cur = [];
    let size = 0;
    const flush = () => {
        if (!cur.length) return;
        batches.push(cur);
        parts.push(null);
        cur = [];
        size = 0;
    };
    for (const id of targetIds) {
        // Sizes are those of the text as sent (after regex); pieces are kept in the raw text.
        const raw = texts[id] ?? '';
        const text = sent?.[id] ?? raw;
        const len = text.length;
        if (len > budget) {
            const cuts = cutPoints(text, budget).map((c) => toRawPoint(raw, text, c));
            if (cuts.length > 1) {
                flush();
                let start = 0;
                const ends = cuts.filter((c, i) => c > 0 && (i === 0 || c > cuts[i - 1]));
                ends.forEach((end, index) => {
                    batches.push([id]);
                    parts.push({ id, start, end, index, count: ends.length });
                    start = end;
                });
                continue;
            }
        }
        if (cur.length && size + len > budget) flush();
        cur.push(id);
        size += len;
    }
    flush();
    return { batches, parts };
}

function commonSuffixLength(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
}

/**
 * Splits what is left of an interrupted refinement again, for a new batch size.
 * The batches already done stay as they are. In the batch that was running,
 * the edits received are kept; the text after the last of them (and the
 * messages after it) is what remains. A message refined only in part goes on
 * as pieces, so its earlier edits are not refined again.
 * @param {object} p
 * @param {string[][]} p.batches
 * @param {Array<object|null>|null} p.parts
 * @param {number} p.batchIndex  the batch that was running
 * @param {boolean} p.hasEdits   whether that batch has received edits
 * @param {Record<string,string>} p.head   texts before the run
 * @param {Record<string,string>} p.draft  texts now (with the edits received)
 * @param {number} p.budget
 * @returns {{batches: string[][], parts: Array<object|null>, chars: number}} the batches from batchIndex on
 */
export function replanRemaining({ batches, parts, batchIndex, hasEdits, head, draft, budget, sent = null }) {
    const segs = [];
    const len = (id) => (head[id] ?? '').length;
    const done = (id, start, end) => {
        // Where the text left to refine starts: after the last change, at the next line or sentence start.
        const text = head[id] ?? '';
        const tail = commonSuffixLength(draft[id] ?? '', text);
        let p = Math.min(end, Math.max(start, len(id) - tail));
        const closer = /[。！？!?…」』）)】"'”’]/;
        while (p < end && !(p === 0 || text[p - 1] === '\n' || (closer.test(text[p - 1]) && !closer.test(text[p])))) p++;
        return p;
    };
    const cur = batches[batchIndex] ?? [];
    const piece = parts?.[batchIndex] ?? null;
    if (piece) {
        const start = hasEdits ? done(piece.id, piece.start, piece.end) : piece.start;
        if (start < piece.end) segs.push({ id: piece.id, start, end: piece.end });
    } else {
        let last = -1;
        if (hasEdits) cur.forEach((id, i) => { if ((draft[id] ?? '') !== (head[id] ?? '')) last = i; });
        cur.forEach((id, i) => {
            if (i < last) return;
            if (i === last) {
                const start = done(id, 0, len(id));
                if (start < len(id)) segs.push({ id, start, end: len(id) });
                return;
            }
            segs.push({ id, start: 0, end: len(id) });
        });
    }
    for (let b = batchIndex + 1; b < batches.length; b++) {
        const p = parts?.[b] ?? null;
        if (p) segs.push({ id: p.id, start: p.start, end: p.end });
        else for (const id of batches[b]) segs.push({ id, start: 0, end: len(id) });
    }
    // Pieces of one message that follow each other become one stretch again.
    const merged = [];
    for (const s of segs) {
        const prev = merged.at(-1);
        if (prev && prev.id === s.id && prev.end === s.start) prev.end = s.end;
        else merged.push({ ...s });
    }

    const out = { batches: [], parts: [], chars: 0 };
    let group = [];
    let size = 0;
    const flush = () => {
        if (!group.length) return;
        out.batches.push(group);
        out.parts.push(null);
        group = [];
        size = 0;
    };
    for (const s of merged) {
        const raw = head[s.id] ?? '';
        const shown = sent?.[s.id] ?? raw;
        // Sizes are those of the text as sent (after regex).
        const size1 = sentLength(raw, shown, s.start, s.end);
        out.chars += size1;
        const whole = s.start === 0 && s.end === len(s.id);
        if (whole && !(budget > 0 && size1 > budget)) {
            if (budget > 0 && group.length && size + size1 > budget) flush();
            group.push(s.id);
            size += size1;
            continue;
        }
        flush();
        let ends;
        if (budget > 0) {
            const [a, b] = raw === shown ? [s.start, s.end] : mapRawRange(raw, shown, s.start, s.end);
            ends = cutPoints(shown.slice(a, b), budget).map((c) => (a + c >= b ? s.end : Math.max(s.start, Math.min(s.end, toRawPoint(raw, shown, a + c)))));
        } else {
            ends = [s.end];
        }
        ends = ends.filter((e, i) => e > s.start && (i === 0 || e > ends[i - 1]));
        let from = s.start;
        ends.forEach((end, index) => {
            out.batches.push([s.id]);
            out.parts.push({ id: s.id, start: from, end, index, count: ends.length });
            from = end;
        });
    }
    flush();
    return out;
}

/**
 * Messages appended to a request to resume an interrupted reply: the edits
 * already received (as the AI's own turn) and a short request to go on. The
 * last message stays a user message, as some backends require.
 * @param {string} doneText edit blocks already received (canonical format)
 */
export function continuationMessages(doneText) {
    return [
        { role: 'assistant', content: doneText },
        { role: 'user', content: '出力が途中で途切れました。上の続きから、同じ形式で残りの修正だけを出力してください。すでに出力した <edit> は繰り返さないでください。すべて出力し終えたら最後に <done/> と書いてください。' },
    ];
}

/** Rough token estimate good enough for warnings (CJK ≈ 1 token / char). */
export function estimateTokens(text) {
    const cjk = (text.match(/[　-鿿豈-﫿＀-￯]/g) ?? []).length;
    const rest = text.length - cjk;
    return Math.ceil(cjk * 1.1 + rest / 3.6);
}

/**
 * Response length for a request: a positive setting is used as-is; 0 means
 * "follow SillyTavern / the preset" (no limit imposed by SceneVault).
 * @param {number} setting
 * @returns {number|null}
 */
export function pickResponseLength(setting) {
    return setting > 0 ? setting : null;
}

export class GenerationCancelled extends Error {
    constructor() {
        super('推敲を中断しました');
        this.name = 'GenerationCancelled';
    }
}

/**
 * The preset's "Reasoning Effort" as the value an OpenAI-compatible endpoint
 * takes ('' for Auto: nothing is sent).
 * @param {string|undefined} value  SillyTavern's setting (auto, min, low, medium, high, max)
 */
export function presetReasoningEffort(value) {
    const map = { min: 'minimal', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', max: 'high' };
    return map[String(value ?? '').toLowerCase()] ?? '';
}

/**
 * Request fields that carry the preset's reasoning effort.
 *
 * SillyTavern forwards the preset's `reasoning_effort` itself for most sources,
 * but not to a "Custom (OpenAI-compatible)" endpoint; there it is sent through
 * the endpoint's additional body parameters, kept together with the user's own.
 * @param {string} effort  '' = send nothing (the endpoint's default)
 * @param {{source: string, includeBody?: string}} p
 * @returns {Promise<object>} fields to merge into the request payload
 */
export async function reasoningPayload(effort, { source, includeBody = '' }) {
    // Other sources: SillyTavern sends the preset's reasoning effort itself.
    if (!effort || source !== 'custom') return {};
    let base = {};
    if (includeBody.trim()) {
        try {
            const lib = await import(/* webpackIgnore: true */ new URL('../../../../../lib.js', import.meta.url).href);
            const parsed = lib.yaml.parse(includeBody);
            if (Array.isArray(parsed)) parsed.forEach((x) => x && typeof x === 'object' && !Array.isArray(x) && Object.assign(base, x));
            else if (parsed && typeof parsed === 'object') base = parsed;
        } catch {
            // Unreadable: keep the user's text and add one line (YAML mapping).
            return { custom_include_body: `${includeBody.trimEnd()}\nreasoning_effort: ${effort}` };
        }
    }
    // JSON is valid YAML.
    return { custom_include_body: JSON.stringify({ ...base, reasoning_effort: effort }) };
}

/** The stream stopped delivering data (the connection hangs). */
export class StreamStalledError extends Error {
    constructor(seconds) {
        super(`ストリーミングが途中で止まりました（${seconds}秒間データが届きませんでした）。`);
        this.name = 'StreamStalledError';
    }
}

const STALLED = Symbol('stalled');

/**
 * Why a reply that went through tool-delivery's write_reply has no text, or
 * null when tool-delivery has no explanation (it was not used, or nothing
 * points at the call).
 * @param {{delivered?: boolean, seen?: boolean, forced?: boolean}|null|undefined} status
 */
export function toolDeliveryEmptyReason(status) {
    if (!status || typeof status !== 'object' || status.delivered) return null;
    if (status.seen) {
        return 'AIの応答（Tool Delivery 拡張の write_reply）が途中で途切れたため、本文を取り出せませんでした。Tool Delivery 拡張の「途中で切れた返答を救済する」をオンにすると、途切れる前までの部分を受け取れます。';
    }
    if (status.forced) {
        const retry = toolDeliveryRetryNote(status.retry);
        return `AIが write_reply（Tool Delivery 拡張）を呼ばずに、空の応答を返しました。${retry || '送り直しの経過は Tool Delivery のデバッグログ（request from SceneVault の行）に記録されています。'}`;
    }
    return null;
}

/**
 * What Tool Delivery's verify & retry got back on each attempt before it
 * gave up (Tool Delivery 0.5.5+), as the provider reported it; '' without it.
 * @param {{attempts: number, history: Array<{finish: string[], block: string[], errors: string[], outputTokens: number|null, reasoningTokens: number|null}>}|null|undefined} retry
 */
export function toolDeliveryRetryNote(retry) {
    if (!retry || !Array.isArray(retry.history) || !retry.history.length) return '';
    const one = (h) => {
        const reasons = [...(h.finish ?? []), ...(h.block ?? [])].filter(Boolean);
        let text = h.errors?.length ? `エラー（${h.errors[0]}）` : reasons.length ? `終了理由 ${reasons.join('/')}` : '終了理由なし';
        const tokens = [];
        if (h.outputTokens != null) tokens.push(`出力 ${h.outputTokens}`);
        if (h.reasoningTokens != null) tokens.push(`推論 ${h.reasoningTokens}`);
        if (tokens.length) text += `・${tokens.join('・')}トークン`;
        return text;
    };
    const list = retry.history.map((h, i) => `${i + 1}回目: ${one(h)}`).join('、');
    const last = retry.history.at(-1);
    const lastReasons = [...(last.finish ?? []), ...(last.block ?? [])].join(' / ');
    const hint = lastReasons ? BLOCK_HINTS.find(([re]) => re.test(lastReasons))?.[1] ?? '' : '';
    return `Tool Delivery が${retry.attempts ?? retry.history.length}回送りましたが、どの回も write_reply の呼び出しは返りませんでした（${list}）。${hint ? `最後の回の終了理由（${lastReasons}）: ${hint}` : ''}`;
}

/**
 * Reads a streamed response (ST's generator function) to the end.
 * stallMs: once data has started to arrive, give up when nothing more comes
 * for this long (SillyTavern keeps a dropped upstream connection open).
 * Not used for a stream read by tool-delivery: write_reply's text can come
 * in one piece at the end (Gemini), after a long silence.
 */
async function readStream(result, signal, onProgress, stallMs = 0, marked = false, restore = text => text) {
    if (typeof result !== 'function') return readJson(result, marked, restore);
    let text = '';
    let chunks = 0;
    let reasoning = '';
    let started = false;
    let delivery = null;
    const gen = result();
    const it = typeof gen?.[Symbol.asyncIterator] === 'function' ? gen[Symbol.asyncIterator]() : gen;
    for (;;) {
        const next = it.next();
        let timer;
        const r = started && stallMs > 0 && !delivery
            ? await Promise.race([next, new Promise((res) => (timer = setTimeout(() => res(STALLED), stallMs)))])
            : await next;
        clearTimeout(timer);
        if (r === STALLED) {
            next.catch(() => { });
            throw new StreamStalledError(Math.round(stallMs / 1000));
        }
        if (r.done) break;
        if (signal?.aborted) throw new GenerationCancelled();
        started = true;
        chunks++;
        const chunk = r.value;
        if (chunk?.toolDelivery && typeof chunk.toolDelivery === 'object') delivery = chunk.toolDelivery;
        text = typeof chunk === 'string' ? chunk : chunk?.text ?? text;
        if (typeof chunk?.state?.reasoning === 'string') reasoning = chunk.state.reasoning;
        onProgress?.(restore(text, { partial: true }), {
            reasoning: reasoning.length, reasoningText: restore(reasoning, { partial: true }),
        });
    }
    text = restore(text);
    // Some proxies stream the whole answer in the reasoning field.
    if (!text.trim() && /<(edit|revised)\b|<done\s*\/?>/i.test(reasoning)) return restore(reasoning);
    if (!text.trim()) {
        const why = toolDeliveryEmptyReason(delivery);
        if (why) throw new EmptyResponseError(why, '');
        const facts = `データ受信 ${chunks}回、推論 ${reasoning.length.toLocaleString()}文字、本文 0文字`;
        const skipped = marked ? toolDeliverySkipNote() : '';
        throw new EmptyResponseError(`AIの応答が空でした（ストリーミング：${facts}）。${skipped || 'ストリーミングでは SillyTavern から終了理由（finish reason）が渡されないため、理由は表示できません。ストリーミングをオフにすると、接続先が終了理由を返していればそれを表示します。'}`, '');
    }
    return text;
}

const BLOCK_HINTS = [
    [/content_filter|safety|prohibited|blocklist|spii|block/i, '接続先の安全フィルターが出力を止めました。'],
    [/recitation/i, '既存の文章の「復唱」と判定されてブロックされました（Gemini の RECITATION）。'],
    [/length|max_tokens/i, '応答トークン数の上限に達しました。'],
];

/** Error for a reply without usable text; `raw` holds the response for display. */
export class EmptyResponseError extends Error {
    constructor(message, raw) {
        super(message);
        this.name = 'EmptyResponseError';
        this.raw = raw;
    }
}

/**
 * Extracts the text of a raw (non-streamed) Chat Completion response, and
 * explains empty replies (finish reason, block reason) instead of failing
 * silently.
 */
function readJson(data, marked = false, restore = text => text) {
    if (typeof data === 'string') return restore(data);
    if (data && typeof data === 'object' && !('choices' in data) && typeof data.content === 'string' && !data.candidates) return restore(data.content); // already extracted
    const ctx = globalThis.SillyTavern?.getContext?.();
    let text = '';
    try {
        text = ctx?.extractMessageFromData ? ctx.extractMessageFromData(data, 'openai') : data?.choices?.[0]?.message?.content ?? '';
    } catch {
        text = '';
    }
    text = typeof text === 'string' ? restore(text) : '';
    const choice = data?.choices?.[0] ?? {};
    const reasoning = String(choice.message?.reasoning_content ?? choice.message?.reasoning ?? '');
    if (text.trim()) return text;
    // Some proxies put everything into the reasoning field.
    if (/<(revised|edit)\b/i.test(reasoning)) return restore(reasoning);
    const delivered = toolDeliveryEmptyReason(data?.tool_delivery);
    if (delivered) throw new EmptyResponseError(delivered, (() => {
        try {
            return JSON.stringify(data, null, 2).slice(0, 20000);
        } catch {
            return '';
        }
    })());

    const reasons = [
        choice.finish_reason, choice.native_finish_reason,
        data?.promptFeedback?.blockReason, data?.prompt_feedback?.block_reason,
        data?.candidates?.[0]?.finishReason,
        data?.error?.message ?? (typeof data?.error === 'string' ? data.error : null),
    ].filter((x) => x && x !== 'stop' && x !== 'STOP');
    const why = reasons.join(' / ');
    const hint = BLOCK_HINTS.find(([re]) => re.test(why))?.[1] ?? '';
    const used = data?.usage?.completion_tokens;
    const parts = ['AIの応答が空でした。'];
    if (why) parts.push(`理由: ${why}。`);
    if (hint) parts.push(hint);
    if (reasoning.trim()) parts.push('（推論だけが返され、本文がありませんでした）');
    if (used != null) parts.push(`出力トークン: ${used}。`);
    if (!why) parts.push('接続先は終了理由もエラーも返していません。');
    if (marked) parts.push(toolDeliverySkipNote());
    let raw = '';
    try {
        raw = JSON.stringify(data, null, 2).slice(0, 20000);
    } catch { /* ignore */ }
    throw new EmptyResponseError(parts.join(''), raw);
}

const HTTP_HINTS = {
    400: 'リクエストが拒否されました（形式・内容・長さのいずれかが受け付けられていません）',
    401: '認証に失敗しました（APIキー／パスワードを確認してください）',
    403: 'アクセスが拒否されました',
    404: '接続先が見つかりません（URL・モデル名を確認してください）',
    408: 'タイムアウトしました',
    413: 'リクエストが大きすぎます（部分修正で対象を絞ってください）',
    429: '利用制限に達しました（しばらく待ってから再実行してください）',
    500: '接続先でエラーが発生しました',
    502: 'SillyTavern のサーバーが接続先から正常な応答を得られませんでした',
    503: '接続先が利用できません（混雑・メンテナンス中）',
    504: '接続先がタイムアウトしました',
    522: '接続先に接続できませんでした（Cloudflare 522）',
    524: '接続先が約100秒以内に応答を始めなかったため、中継サーバー（Cloudflare）が接続を打ち切りました（524）',
};
const STATUS_TEXT = { 'Bad Request': 400, Unauthorized: 401, Forbidden: 403, 'Not Found': 404, 'Request Timeout': 408, 'Payload Too Large': 413, 'Too Many Requests': 429, 'Internal Server Error': 500, 'Bad Gateway': 502, 'Service Unavailable': 503, 'Gateway Timeout': 504 };

export function describeError(err) {
    const parts = [];
    for (let e = err; e && parts.length < 4; e = e.cause) {
        const m = e instanceof Error ? e.message : typeof e === 'object' ? JSON.stringify(e) : String(e);
        if (m && !parts.includes(m) && m !== 'API request failed') parts.push(m);
    }
    let text = parts.join(': ') || 'AIへのリクエストに失敗しました';
    if (/^(<none>|unknown|Unknown error occurred|Response not OK)$/i.test(text.trim()) || /A timeout occurred|Error code 524/i.test(text)) {
        return /524|timeout/i.test(text)
            ? `接続先がタイムアウトしました（${text.slice(0, 60)}）。`
            : `接続先がエラーを返しましたが、内容がありませんでした（${text}）。接続先からの詳しいエラー内容は SillyTavern のサーバー画面（ターミナル）に表示されています。`;
    }
    const status = Number((text.match(/status (\d{3})/) || [])[1]) || STATUS_TEXT[text.trim()];
    if (status) {
        text = `HTTP ${status}${HTTP_HINTS[status] ? ` — ${HTTP_HINTS[status]}` : ''}（${text}）。接続先からの詳しいエラー内容は SillyTavern のサーバー画面（ターミナル）に表示されています。`;
    }
    return text;
}

const SAMPLING_KEYS = ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k', 'top_a', 'min_p', 'repetition_penalty', 'openai_max_tokens', 'seed', 'reasoning_effort', 'verbosity'];

/** Keeps only the sampling settings of a preset (never its source / model / proxy). */
function samplingOnly(preset) {
    const out = {};
    if (!preset || typeof preset !== 'object') return out;
    for (const k of SAMPLING_KEYS) if (preset[k] !== undefined) out[k] = preset[k];
    return out;
}

/** Request fields built from SillyTavern's current (live) settings that a profile's saved preset would otherwise set. */
const LIVE_PAYLOAD_KEYS = ['temperature', 'frequency_penalty', 'presence_penalty', 'top_p', 'top_k', 'top_a', 'min_p', 'repetition_penalty', 'seed', 'reasoning_effort', 'include_reasoning', 'verbosity', 'custom_include_body', 'custom_exclude_body', 'custom_include_headers'];

/**
 * The sampling part of the payload a normal chat would send now, from the
 * live settings (unsaved preset edits included).
 */
async function livePresetPayload(ctx) {
    const ccs = ctx.ChatCompletionService;
    if (typeof ccs?.presetToGeneratePayload !== 'function') return {};
    try {
        const model = typeof ctx.getChatCompletionModel === 'function' ? ctx.getChatCompletionModel(ctx.chatCompletionSettings) : undefined;
        const p = await ccs.presetToGeneratePayload({}, {}, { messages: [], model });
        const out = {};
        for (const k of LIVE_PAYLOAD_KEYS) if (p?.[k] !== undefined) out[k] = p[k];
        return out;
    } catch (err) {
        console.warn('[SceneVault] could not read the live preset settings', err);
        return {};
    }
}

/**
 * Asks the Tool Delivery extension (Sillytavern-Tool-Delivery) (if installed and enabled) to
 * deliver the reply through its write_reply function, like a chat reply.
 * It adds the tool and tool_choice by its own settings, takes the reply out
 * of the call and hands it back as plain text; it sends the request as it is
 * when function calling is off for the connection.
 * @returns {Record<string, {caller: string}>|null} the mark to put into Chat Completion request data
 */
export function toolDeliveryMark() {
    try {
        const td = globalThis.ToolDelivery;
        if (Number(td?.apiVersion) >= 1 && typeof td.acceptsRequests === 'function' && td.acceptsRequests()) {
            return { [td.requestFlag || 'tool_delivery']: { caller: 'SceneVault' } };
        }
    } catch (err) {
        console.warn('[SceneVault] tool-delivery check failed', err);
    }
    return null;
}

/**
 * What Tool Delivery did with SceneVault's last request, when it did not add
 * write_reply (its own record, Tool Delivery 0.5.4+); '' otherwise.
 */
export function toolDeliverySkipNote() {
    try {
        const last = globalThis.ToolDelivery?.lastRequest?.('SceneVault');
        if (last && last.writeReply === false) return `Tool Delivery はこのリクエストに write_reply を付けずに送りました（${last.reason ?? '理由の記録なし'}）。`;
    } catch { /* ignore */ }
    return '';
}

/** Whether a Connection Manager profile uses Chat Completion. */
export function profileUsesChatCompletion(profileId) {
    try {
        const ctx = globalThis.SillyTavern?.getContext?.();
        const profile = ctx?.ConnectionManagerRequestService?.getSupportedProfiles?.().find((p) => p.id === profileId);
        const selected = ctx?.CONNECT_API_MAP?.[profile?.api]?.selected;
        return selected ? selected === 'openai' : profile?.api !== 'textgenerationwebui';
    } catch {
        return false;
    }
}

/** Whether ST's own streaming setting is on for Chat Completion. */
export function streamingDefault() {
    try {
        return Boolean(globalThis.SillyTavern?.getContext?.()?.chatCompletionSettings?.stream_openai);
    } catch {
        return false;
    }
}

// Rebuild only known scene-body positions on a wire copy, preserving
// preset messages, extension-added metadata and appended continuation edits.
export function makeRefinementBridge({ bodies, messages, compose }) {
    // SETTINGS_READY listeners can mutate a request array in place.
    const original = messages.map(({ role, content }) => ({ role, content }));
    return (source, wire, onStatus = () => {}, hasTools = false) => {
        const api = globalThis.GeminiInputObfuscatorJA;
        const skip = code => { onStatus({ code }); return null; };
        const full = typeof api?.prepareSceneVaultMessages === 'function';
        if (!full && typeof api?.prepareSceneVault !== 'function') return skip('not_loaded');
        if (!Array.isArray(wire) || wire.length < original.length
            || original.some((m, i) => m.role !== wire[i]?.role || m.content !== wire[i]?.content)) return skip('payload_changed');
        let status;
        if (full) {
            const prep = api.prepareSceneVaultMessages({
                source, messages: wire, baseLength: original.length, hasTools,
                onStatus: detail => { status = detail; },
            });
            if (!prep) return skip(status?.code ?? 'skipped');
            if (!Array.isArray(prep.messages) || prep.messages.length !== wire.length
                || typeof prep.restoreText !== 'function'
                || prep.messages.some((m, i) => m?.role !== wire[i]?.role || typeof m?.content !== 'string'
                    || prep.restoreText(m.content) !== wire[i]?.content)) return skip('format');
            onStatus({ code: 'applied', ...(Number.isSafeInteger(status?.inserted) ? { inserted: status.inserted } : {}) });
            return { restoreText: prep.restoreText, messages: wire.map((m, i) =>
                m.content === prep.messages[i].content ? m : { ...m, content: prep.messages[i].content }) };
        }
        const prep = api.prepareSceneVault({ source, bodies, messages: wire, onStatus: detail => { status = detail; } });
        if (!prep) return skip(status?.code ?? 'skipped');
        let i = 0;
        const next = compose(text => prep.bodies[i++] ?? text);
        if (next.length !== original.length || original.every((m, j) => m.content === next[j].content)) return skip('no_insertions');
        onStatus({ code: 'applied', ...(Number.isSafeInteger(status?.inserted) ? { inserted: status.inserted } : {}) });
        return { restoreText: prep.restoreText, messages: wire.map((m, j) =>
            j < next.length && next[j].content !== m.content ? { ...m, content: next[j].content } : m) };
    };
}

function refinementProfileSource(ctx, service, profileId, overrides) {
    try {
        const profile = service.getSupportedProfiles?.()?.find(p => p.id === profileId);
        const api = ctx.CONNECT_API_MAP?.[profile?.api];
        if (api?.selected !== 'openai') return null;
        return Object.hasOwn(overrides, 'chat_completion_source') ? overrides.chat_completion_source : api.source;
    } catch {
        // Optional integration must not stop a refinement if the profile API
        // cannot tell us the final provider.
        return null;
    }
}

/**
 * Sends the refinement request.
 * - With a Connection Manager profile: through ConnectionManagerRequestService
 *   (the profile's API, model and preset).
 * - Chat Completion on the current connection: the payload is built by
 *   SillyTavern exactly as for a normal chat (same source, model, proxy,
 *   prompt post-processing and sampling settings), optionally streamed.
 * - Other APIs: generateRaw.
 * @param {object} p
 * @param {Array<{role:string,content:string}>} p.messages
 * @param {number|null} p.responseLength
 * @param {AbortSignal} p.signal
 * @param {string|null} [p.profileId]
 * @param {boolean} [p.stream]
 * @param {object|null} [p.presetData]   sampling settings of a named preset (null = current)
 * @param {(text: string, info: {reasoning: number}) => void} [p.onProgress]
 * @param {number} [p.stallMs]  stream: fail when no data arrives for this long
 */
export async function callModel({ messages, responseLength, signal, profileId = null, stream = false, presetData = null, livePreset = false, notifyExtensions = false, onProgress, stallMs = 0, extraPayload = {}, prepareRefinement, onRefinementStatus }) {
    const ctx = globalThis.SillyTavern?.getContext?.();
    if (!ctx) throw new Error('SillyTavern のコンテキストが取得できません');
    const length = responseLength && responseLength > 0 ? responseLength : null;
    const wrap = (err) => {
        if (signal?.aborted || err?.name === 'AbortError') return new GenerationCancelled();
        if (err instanceof GenerationCancelled || err instanceof EmptyResponseError || err instanceof StreamStalledError) return err;
        return new Error(describeError(err), { cause: err });
    };

    const prepare = (source, wire, compatible, hasTools) => {
        if (!prepareRefinement) return null;
        if (!compatible || !source) {
            onRefinementStatus?.({ code: compatible ? 'route' : 'format' });
            return null;
        }
        return prepareRefinement(source, wire, onRefinementStatus, hasTools);
    };
    // 1) Connection Manager profile
    if (profileId) {
        const svc = ctx.ConnectionManagerRequestService;
        if (!svc?.sendRequest) throw new Error('接続プロファイルを使うには Connection Manager 拡張機能が必要です。');
        try {
            // The profile's preset is open in SillyTavern: its current settings win over the saved file.
            const live = livePreset ? await livePresetPayload(ctx) : {};
            const delivery = profileUsesChatCompletion(profileId) ? toolDeliveryMark() : null;
            const extra = { ...live, ...extraPayload, ...delivery };
            const compatible = !Object.hasOwn(extra, 'messages') && extra.json_schema == null
                && (!extra.response_format?.type || extra.response_format.type === 'text');
            const source = compatible && prepareRefinement ? refinementProfileSource(ctx, svc, profileId, extra) : null;
            const prep = prepare(source, messages, compatible, Boolean(delivery || extra.tools?.length));
            const result = await svc.sendRequest(profileId, prep?.messages ?? messages, length ?? undefined, { stream, signal, extractData: stream, includePreset: true }, extra);
            return await readStream(result, signal, onProgress, stallMs, Boolean(delivery), prep?.restoreText);
        } catch (err) {
            throw wrap(err);
        }
    }

    if (ctx.onlineStatus === 'no_connection') {
        throw new Error('AIに接続されていません。SillyTavernでAPI接続を確認してください。');
    }

    // 2) Chat Completion on the current connection: same payload as a normal chat.
    const ccs = ctx.ChatCompletionService;
    if (ctx.mainApi === 'openai' && typeof ccs?.presetToGeneratePayload === 'function' && typeof ccs?.sendRequest === 'function' && typeof ctx.getChatCompletionModel === 'function') {
        try {
            const delivery = toolDeliveryMark();
            const override = { ...extraPayload, ...delivery, messages: messages.map(m => ({ ...m })), model: ctx.getChatCompletionModel(ctx.chatCompletionSettings), stream };
            if (length) override.max_tokens = length;
            const payload = await ccs.presetToGeneratePayload(samplingOnly(presetData), {}, override);
            const types = ctx.eventTypes ?? ctx.event_types;
            // Optional: let other extensions adjust the payload like for a normal chat.
            // Off by default, since some extensions assume a chat generation is running.
            if (notifyExtensions && types?.CHAT_COMPLETION_SETTINGS_READY) await ctx.eventSource?.emit?.(types.CHAT_COMPLETION_SETTINGS_READY, payload);
            if (signal?.aborted) throw new GenerationCancelled();
            const compatible = payload.json_schema == null && (!payload.response_format?.type || payload.response_format.type === 'text');
            const prep = prepare(payload.chat_completion_source, payload.messages, compatible, Boolean(delivery || payload.tools?.length));
            const result = await ccs.sendRequest(prep ? { ...payload, messages: prep.messages } : payload, false, signal);
            return await readStream(result, signal, onProgress, stallMs, Boolean(delivery), prep?.restoreText);
        } catch (err) {
            throw wrap(err);
        }
    }

    // 3) Anything else: generateRaw.
    if (typeof ctx.generateRaw !== 'function') throw new Error('SillyTavern の生成APIが見つかりません');
    if (prepareRefinement) onRefinementStatus?.({ code: 'route' });
    const fn = ctx.generateRaw;
    const request = fn.length < 2
        ? fn({ prompt: messages, systemPrompt: '', responseLength: length, trimNames: false })
        // Old SillyTavern: positional signature, string prompt only.
        : fn(messages.map((m) => m.content).join('\n\n'), null, false, false, '', length);
    let onAbort;
    const aborted = new Promise((_, reject) => {
        onAbort = () => reject(new GenerationCancelled());
        if (signal?.aborted) onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
        const result = await Promise.race([request, aborted]);
        if (signal?.aborted) throw new GenerationCancelled();
        const text = typeof result === 'string' ? result : String(result ?? '');
        if (!text.trim()) throw new EmptyResponseError('AIの応答が空でした（この接続方法では、接続先の終了理由は受け取れません）。', '');
        return text;
    } catch (err) {
        throw wrap(err);
    } finally {
        signal?.removeEventListener('abort', onAbort);
        request.catch(() => { });
    }
}

/** Whether a request on this route can be aborted directly (no ST stop event needed). */
export function routeIsAbortable(profileId) {
    if (profileId) return true;
    const ctx = globalThis.SillyTavern?.getContext?.();
    return Boolean(ctx?.mainApi === 'openai' && typeof ctx?.ChatCompletionService?.presetToGeneratePayload === 'function' && typeof ctx?.getChatCompletionModel === 'function');
}

/**
 * Asks SillyTavern to abort the in-flight raw generation.
 *
 * SillyTavern only exposes this through the GENERATION_STOPPED event, which
 * other features also listen to (group auto-mode, chat streaming). To avoid
 * side effects the event is only sent while the chat itself is idle and not a
 * group chat; otherwise the pending result is simply discarded by callModel.
 * @returns {boolean} whether a stop request was sent
 */
export function requestStop() {
    try {
        const ctx = globalThis.SillyTavern?.getContext?.();
        const types = ctx?.eventTypes ?? ctx?.event_types;
        if (!ctx?.eventSource || !types?.GENERATION_STOPPED) return false;
        const stopBtn = document.getElementById('mes_stop');
        const chatBusy = Boolean(ctx.streamingProcessor) || (stopBtn && getComputedStyle(stopBtn).display !== 'none');
        if (chatBusy || ctx.groupId) return false;
        ctx.eventSource.emit(types.GENERATION_STOPPED);
        return true;
    } catch (e) {
        console.warn('[SceneVault] stop request failed', e);
        return false;
    }
}

/* ------------------------------------------------------------------------ */
/* Response parsing                                                          */
/* ------------------------------------------------------------------------ */

const decodeEntities = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

function stripReasoning(text) {
    return String(text ?? '')
        .replace(/<(think|thinking|reasoning)>[\s\S]*?<\/\1>/gi, '')
        .replace(/^[\s\S]*?<\/(think|thinking)>/i, (m) => (/<revised/i.test(m) ? m : ''));
}

function cleanBody(body) {
    return body.replace(/^[ \t]*\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
}

function innerTag(block, tag) {
    const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    return m ? cleanBody(m[1]).trim() : '';
}

/**
 * @typedef {Object} ParsedChange
 * @property {number|null} num
 * @property {string} before
 * @property {string} after
 * @property {string} reason
 */

/**
 * Parses the model output.
 * @param {string} raw
 * @returns {{revised: Map<number,string>, truncated: number[], changes: ParsedChange[], hasChangesBlock: boolean}}
 */
export function parseResponse(raw) {
    const text = stripReasoning(raw);
    const revised = new Map();
    const closed = new Set();

    const re = /<revised\s+id\s*=\s*["'“”]?\s*(\d+)\s*["'“”]?\s*>([\s\S]*?)<\/revised\s*>/gi;
    let m;
    while ((m = re.exec(text))) {
        const num = Number(m[1]);
        revised.set(num, cleanBody(m[2]).replace(/^\s*\[#\d+[^\]\n]*\]\s*\n/, ''));
        closed.add(num);
    }

    const truncated = [];
    const openRe = /<revised\s+id\s*=\s*["'“”]?\s*(\d+)/gi;
    while ((m = openRe.exec(text))) {
        const num = Number(m[1]);
        if (!closed.has(num)) truncated.push(num);
    }

    const changes = [];
    const changesMatch = text.match(/<changes>([\s\S]*?)(?:<\/changes>|$)/i);
    const changeArea = changesMatch ? changesMatch[1] : text;
    const changeRe = /<change(?:\s+id\s*=\s*["'“”]?\s*(\d+)\s*["'“”]?)?\s*>([\s\S]*?)<\/change\s*>/gi;
    while ((m = changeRe.exec(changeArea))) {
        const block = m[2];
        const change = {
            num: m[1] ? Number(m[1]) : null,
            before: innerTag(block, 'before'),
            after: innerTag(block, 'after'),
            reason: innerTag(block, 'reason'),
        };
        if (change.reason || change.before || change.after) changes.push(change);
    }

    if (!revised.size) {
        const json = tryParseJson(text);
        if (json) return json;
    }

    return { revised, truncated, changes, hasChangesBlock: Boolean(changesMatch) };
}

/** Fallback for models that insist on answering in JSON. */
function tryParseJson(text) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        const data = JSON.parse(text.slice(start, end + 1));
        const list = data.messages ?? data.revised ?? [];
        if (!Array.isArray(list) || !list.length) return null;
        const revised = new Map();
        for (const item of list) {
            const num = Number(item.id ?? item.number);
            if (Number.isFinite(num) && typeof (item.text ?? item.content) === 'string') {
                revised.set(num, item.text ?? item.content);
            }
        }
        const changes = (Array.isArray(data.changes) ? data.changes : []).map((c) => ({
            num: c.id != null ? Number(c.id) : null,
            before: String(c.before ?? ''),
            after: String(c.after ?? ''),
            reason: String(c.reason ?? ''),
        }));
        return revised.size ? { revised, truncated: [], changes, hasChangesBlock: changes.length > 0 } : null;
    } catch {
        return null;
    }
}

/** Keeps the original's leading/trailing whitespace convention. */
function alignEdges(original, revised) {
    const lead = original.match(/^\s*/)[0];
    const trail = original.match(/\s*$/)[0];
    return lead + revised.trim() + trail;
}

/**
 * Applies a parsed result to the base texts. Only target messages can change;
 * the result is verified before being returned.
 * @returns {{texts: Record<string,string>, changedIds: string[], warnings: string[], changes: any[]}}
 */
export function applyResult({ scene, baseTexts, promptTexts = null, targetIds, parsed }) {
    const target = new Set(targetIds);
    const texts = { ...baseTexts };
    const warnings = [];
    const seen = new Set();

    for (const [num, body] of parsed.revised) {
        const msg = scene.messages[num - 1];
        if (!msg) {
            warnings.push(`存在しないメッセージ番号 ${num} の出力を無視しました。`);
            continue;
        }
        if (!target.has(msg.id)) {
            warnings.push(`対象外のメッセージ #${num} の出力を無視しました（変更していません）。`);
            continue;
        }
        const original = baseTexts[msg.id] ?? '';
        // The text as it was sent (after SillyTavern's regex scripts).
        const sent = promptTexts?.[msg.id] ?? original;
        if (!body.trim() && sent.trim()) {
            warnings.push(`メッセージ #${num} の出力が空だったため、元の文章を維持しました。`);
            continue;
        }
        const aligned = sent.trim() ? alignEdges(sent, body) : body;
        if (sent !== original) {
            const r = restoreRegexed(original, sent, aligned);
            if (r.lost.length) {
                warnings.push(`メッセージ #${num}: 正規表現で置き換えて送った部分をAIが書き換えたため、${r.lost.length}か所の元の内容（${r.lost.map((x) => `「${x.length > 30 ? `${x.slice(0, 30)}…` : x}」`).join('、')}）を戻せませんでした。必要なら差分から元に戻してください。`);
            }
            texts[msg.id] = r.text;
        } else {
            texts[msg.id] = aligned;
        }
        seen.add(msg.id);
    }

    scene.messages.forEach((msg, i) => {
        if (!target.has(msg.id) || seen.has(msg.id)) return;
        if (parsed.truncated.includes(i + 1)) {
            warnings.push(`メッセージ #${i + 1} の出力が途中で途切れたため、元の文章を維持しました。応答トークン上限を増やしてください。`);
        } else {
            warnings.push(`メッセージ #${i + 1} の推敲結果が出力されなかったため、元の文章を維持しました。`);
        }
    });

    // Safety: verify that nothing outside the target set changed.
    for (const msg of scene.messages) {
        if (!target.has(msg.id) && texts[msg.id] !== baseTexts[msg.id]) {
            throw new Error('検証エラー: 推敲対象外のメッセージに変更が検出されたため、結果を破棄しました。');
        }
    }

    const changedIds = scene.messages.map((m) => m.id).filter((id) => texts[id] !== baseTexts[id]);
    const changes = parsed.changes.map((c) => ({
        messageId: c.num != null ? scene.messages[c.num - 1]?.id ?? null : null,
        before: c.before,
        after: c.after,
        reason: c.reason,
    })).filter((c) => !c.messageId || target.has(c.messageId));

    return { texts, changedIds, warnings, changes };
}

/* ------------------------------------------------------------------------ */
/* Reason association                                                        */
/* ------------------------------------------------------------------------ */

function occurrences(haystack, needle) {
    const out = [];
    if (!needle) return out;
    let i = haystack.indexOf(needle);
    while (i >= 0 && out.length < 50) {
        out.push(i);
        i = haystack.indexOf(needle, i + 1);
    }
    return out;
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
    if (aStart === aEnd) return aStart >= bStart && aStart <= bEnd;
    return aStart < bEnd && bStart < aEnd;
}

function bigrams(s) {
    const set = new Set();
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    if (s.length === 1) set.add(s);
    return set;
}

function similarity(a, b) {
    if (!a || !b) return 0;
    const A = bigrams(a);
    const B = bigrams(b);
    let inter = 0;
    for (const x of A) if (B.has(x)) inter++;
    return (2 * inter) / (A.size + B.size || 1);
}

/**
 * Finds the AI change entry that best explains a detected hunk.
 * @param {import('./diff.js').Hunk} hunk
 * @param {string} oldText
 * @param {string} newText
 * @param {Array<{messageId:string|null,before:string,after:string,reason:string}>} candidates
 * @returns {{change: any, score: number}|null}
 */
export function findReason(hunk, oldText, newText, candidates) {
    let best = null;
    const nIns = normalizeForMatch(hunk.ins);
    const nDel = normalizeForMatch(hunk.del);
    for (const c of candidates) {
        let score = 0;
        const after = c.after?.trim();
        const before = c.before?.trim();
        if (after) {
            for (const p of occurrences(newText, after)) {
                if (rangesOverlap(hunk.newStart, hunk.newEnd, p, p + after.length)) {
                    score = Math.max(score, 10);
                    break;
                }
            }
        }
        if (before) {
            for (const p of occurrences(oldText, before)) {
                if (rangesOverlap(hunk.oldStart, hunk.oldEnd, p, p + before.length)) {
                    score = Math.max(score, score >= 10 ? 14 : 10);
                    break;
                }
            }
        }
        if (score === 0) {
            const nA = normalizeForMatch(after);
            const nB = normalizeForMatch(before);
            if (nIns && nA && (nA.includes(nIns) || nIns.includes(nA))) score += 5;
            if (nDel && nB && (nB.includes(nDel) || nDel.includes(nB))) score += 5;
            if (score === 0) {
                const sim = Math.max(similarity(nIns, nA), similarity(nDel, nB));
                if (sim >= 0.5) score = 2 + sim;
            }
        }
        if (score <= 0) continue;
        const specificity = (after?.length ?? 0) + (before?.length ?? 0);
        if (!best || score > best.score || (score === best.score && specificity < best.specificity)) {
            best = { change: c, score, specificity };
        }
    }
    return best;
}

/**
 * Returns every AI change entry that explains a hunk. A hunk can span several
 * AI edits (e.g. two adjacent phrases), so all positional matches are kept;
 * if none matches by position the best fuzzy match is used.
 * @returns {any[]}
 */
export function findReasons(hunk, oldText, newText, candidates) {
    const positional = [];
    for (const c of candidates) {
        const r = findReason(hunk, oldText, newText, [c]);
        if (r && r.score >= 10) positional.push(r);
    }
    if (positional.length) {
        return positional
            .map((r) => r.change)
            .sort((a, b) => positionOf(newText, a.after, oldText, a.before) - positionOf(newText, b.after, oldText, b.before));
    }
    const best = findReason(hunk, oldText, newText, candidates);
    return best ? [best.change] : [];
}

function positionOf(newText, after, oldText, before) {
    const p = after ? newText.indexOf(after) : -1;
    if (p >= 0) return p;
    const q = before ? oldText.indexOf(before) : -1;
    return q >= 0 ? q : Number.MAX_SAFE_INTEGER;
}

/**
 * Counts how many hunks of a refinement could be explained by AI reasons.
 * @param {Array<{messageId:string, hunks: any[], oldText:string, newText:string}>} perMessage
 * @param {any[]} changes
 */
export function reasonCoverage(perMessage, changes) {
    let total = 0;
    let matched = 0;
    for (const pm of perMessage) {
        const cands = changes.filter((c) => !c.messageId || c.messageId === pm.messageId);
        for (const h of pm.hunks) {
            total++;
            if (findReason(h, pm.oldText, pm.newText, cands)) matched++;
        }
    }
    return { total, matched };
}
