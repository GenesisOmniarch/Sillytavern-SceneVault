/**
 * SceneVault — text diff engine.
 *
 * Dependency-free, language-aware diff:
 *  - Text is tokenized so that Latin words / numbers stay whole while CJK text
 *    (Japanese, Chinese…) is compared character by character.
 *  - Tokens are compared with Myers' O(ND) algorithm (linear-space bisection,
 *    after the approach popularised by diff-match-patch).
 *  - The raw result is post-processed with a semantic cleanup so that the
 *    highlighted ranges read naturally instead of being a confetti of
 *    one-character changes.
 *
 * The output is a list of operations which is then grouped into "hunks"
 * (replace / insert / delete) that the UI can highlight, explain and revert.
 */

export const OP_EQUAL = 0;
export const OP_INSERT = 1;
export const OP_DELETE = -1;

const TOKEN_RE = /\r\n|[\n\r]|[ \t ]+|[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}_'’]+|./gsu;

/**
 * Splits text into diff tokens.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
    if (!text) return [];
    return text.match(TOKEN_RE) ?? [];
}

/* ------------------------------------------------------------------------ */
/* Myers diff over integer token arrays                                      */
/* ------------------------------------------------------------------------ */

function commonPrefixArr(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a[i] === b[i]) i++;
    return i;
}

function commonSuffixArr(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
    return i;
}

/**
 * @param {number[]} a
 * @param {number[]} b
 * @param {number} deadline
 * @returns {Array<[number, number[]]>}
 */
function diffArrays(a, b, deadline) {
    if (a.length === b.length && commonPrefixArr(a, b) === a.length) {
        return a.length ? [[OP_EQUAL, a]] : [];
    }
    const pre = commonPrefixArr(a, b);
    const prefix = a.slice(0, pre);
    a = a.slice(pre);
    b = b.slice(pre);
    const suf = commonSuffixArr(a, b);
    const suffix = a.slice(a.length - suf);
    a = a.slice(0, a.length - suf);
    b = b.slice(0, b.length - suf);

    const diffs = computeDiff(a, b, deadline);
    if (prefix.length) diffs.unshift([OP_EQUAL, prefix]);
    if (suffix.length) diffs.push([OP_EQUAL, suffix]);
    return diffs;
}

function computeDiff(a, b, deadline) {
    if (!a.length) return b.length ? [[OP_INSERT, b]] : [];
    if (!b.length) return [[OP_DELETE, a]];
    if (a.length === 1 && b.length === 1) return [[OP_DELETE, a], [OP_INSERT, b]];
    return bisect(a, b, deadline);
}

function bisect(a, b, deadline) {
    const n = a.length;
    const m = b.length;
    const maxD = Math.ceil((n + m) / 2);
    const vOffset = maxD;
    const vLength = 2 * maxD + 2;
    const v1 = new Int32Array(vLength).fill(-1);
    const v2 = new Int32Array(vLength).fill(-1);
    v1[vOffset + 1] = 0;
    v2[vOffset + 1] = 0;
    const delta = n - m;
    const front = delta % 2 !== 0;
    let k1start = 0;
    let k1end = 0;
    let k2start = 0;
    let k2end = 0;

    for (let d = 0; d < maxD; d++) {
        if (Date.now() > deadline) break;

        for (let k1 = -d + k1start; k1 <= d - k1end; k1 += 2) {
            const k1Offset = vOffset + k1;
            let x1;
            if (k1 === -d || (k1 !== d && v1[k1Offset - 1] < v1[k1Offset + 1])) {
                x1 = v1[k1Offset + 1];
            } else {
                x1 = v1[k1Offset - 1] + 1;
            }
            let y1 = x1 - k1;
            while (x1 < n && y1 < m && a[x1] === b[y1]) {
                x1++;
                y1++;
            }
            v1[k1Offset] = x1;
            if (x1 > n) {
                k1end += 2;
            } else if (y1 > m) {
                k1start += 2;
            } else if (front) {
                const k2Offset = vOffset + delta - k1;
                if (k2Offset >= 0 && k2Offset < vLength && v2[k2Offset] !== -1) {
                    const x2 = n - v2[k2Offset];
                    if (x1 >= x2) return bisectSplit(a, b, x1, y1, deadline);
                }
            }
        }

        for (let k2 = -d + k2start; k2 <= d - k2end; k2 += 2) {
            const k2Offset = vOffset + k2;
            let x2;
            if (k2 === -d || (k2 !== d && v2[k2Offset - 1] < v2[k2Offset + 1])) {
                x2 = v2[k2Offset + 1];
            } else {
                x2 = v2[k2Offset - 1] + 1;
            }
            let y2 = x2 - k2;
            while (x2 < n && y2 < m && a[n - x2 - 1] === b[m - y2 - 1]) {
                x2++;
                y2++;
            }
            v2[k2Offset] = x2;
            if (x2 > n) {
                k2end += 2;
            } else if (y2 > m) {
                k2start += 2;
            } else if (!front) {
                const k1Offset = vOffset + delta - k2;
                if (k1Offset >= 0 && k1Offset < vLength && v1[k1Offset] !== -1) {
                    const x1 = v1[k1Offset];
                    const y1 = vOffset + x1 - k1Offset;
                    x2 = n - x2;
                    if (x1 >= x2) return bisectSplit(a, b, x1, y1, deadline);
                }
            }
        }
    }
    // Timed out or no commonality.
    return [[OP_DELETE, a], [OP_INSERT, b]];
}

function bisectSplit(a, b, x, y, deadline) {
    const d1 = diffArrays(a.slice(0, x), b.slice(0, y), deadline);
    const d2 = diffArrays(a.slice(x), b.slice(y), deadline);
    return d1.concat(d2);
}

/* ------------------------------------------------------------------------ */
/* String-level cleanup                                                      */
/* ------------------------------------------------------------------------ */

/** Number of leading tokens shared by two strings, expressed in characters. */
function commonPrefixTokenLen(x, y) {
    const tx = tokenize(x);
    const ty = tokenize(y);
    let len = 0;
    for (let i = 0; i < Math.min(tx.length, ty.length); i++) {
        if (tx[i] !== ty[i]) break;
        len += tx[i].length;
    }
    return len;
}

function commonSuffixTokenLen(x, y) {
    const tx = tokenize(x);
    const ty = tokenize(y);
    let len = 0;
    for (let i = 1; i <= Math.min(tx.length, ty.length); i++) {
        if (tx[tx.length - i] !== ty[ty.length - i]) break;
        len += tx[tx.length - i].length;
    }
    return len;
}

/**
 * Merges adjacent operations of the same kind and normalises every run of
 * edits between two equalities to "delete then insert", factoring out any
 * shared prefix / suffix.
 * @param {Array<[number,string]>} diffs
 */
function cleanupMerge(diffs) {
    diffs.push([OP_EQUAL, '']);
    let pointer = 0;
    let countDel = 0;
    let countIns = 0;
    let textDel = '';
    let textIns = '';
    while (pointer < diffs.length) {
        const op = diffs[pointer][0];
        if (op === OP_INSERT) {
            countIns++;
            textIns += diffs[pointer][1];
            pointer++;
        } else if (op === OP_DELETE) {
            countDel++;
            textDel += diffs[pointer][1];
            pointer++;
        } else {
            if (countDel + countIns > 1) {
                if (countDel !== 0 && countIns !== 0) {
                    let cl = commonPrefixTokenLen(textIns, textDel);
                    if (cl !== 0) {
                        const idx = pointer - countDel - countIns - 1;
                        if (idx >= 0 && diffs[idx][0] === OP_EQUAL) {
                            diffs[idx][1] += textIns.substring(0, cl);
                        } else {
                            diffs.splice(0, 0, [OP_EQUAL, textIns.substring(0, cl)]);
                            pointer++;
                        }
                        textIns = textIns.substring(cl);
                        textDel = textDel.substring(cl);
                    }
                    cl = commonSuffixTokenLen(textIns, textDel);
                    if (cl !== 0) {
                        diffs[pointer][1] = textIns.substring(textIns.length - cl) + diffs[pointer][1];
                        textIns = textIns.substring(0, textIns.length - cl);
                        textDel = textDel.substring(0, textDel.length - cl);
                    }
                }
                pointer -= countDel + countIns;
                diffs.splice(pointer, countDel + countIns);
                if (textDel.length) {
                    diffs.splice(pointer, 0, [OP_DELETE, textDel]);
                    pointer++;
                }
                if (textIns.length) {
                    diffs.splice(pointer, 0, [OP_INSERT, textIns]);
                    pointer++;
                }
                pointer++;
            } else if (pointer !== 0 && diffs[pointer - 1][0] === OP_EQUAL) {
                diffs[pointer - 1][1] += diffs[pointer][1];
                diffs.splice(pointer, 1);
            } else {
                pointer++;
            }
            countIns = 0;
            countDel = 0;
            textDel = '';
            textIns = '';
        }
    }
    while (diffs.length && diffs[diffs.length - 1][0] === OP_EQUAL && diffs[diffs.length - 1][1] === '') diffs.pop();
    for (let i = diffs.length - 1; i >= 0; i--) {
        if (diffs[i][1] === '') diffs.splice(i, 1);
    }
}

/**
 * Eliminates short equalities sandwiched between larger edits, so that
 * "confetti" diffs are folded into readable phrase-level replacements.
 * @param {Array<[number,string]>} diffs
 */
function cleanupSemantic(diffs) {
    let changes = false;
    const equalities = [];
    let lastEquality = null;
    let pointer = 0;
    let lengthIns1 = 0;
    let lengthDel1 = 0;
    let lengthIns2 = 0;
    let lengthDel2 = 0;
    while (pointer < diffs.length) {
        if (diffs[pointer][0] === OP_EQUAL) {
            equalities.push(pointer);
            lengthIns1 = lengthIns2;
            lengthDel1 = lengthDel2;
            lengthIns2 = 0;
            lengthDel2 = 0;
            lastEquality = diffs[pointer][1];
        } else {
            if (diffs[pointer][0] === OP_INSERT) lengthIns2 += diffs[pointer][1].length;
            else lengthDel2 += diffs[pointer][1].length;

            const eqLen = lastEquality === null ? Infinity : semanticLength(lastEquality);
            if (lastEquality !== null
                && !SENTENCE_BOUNDARY.test(lastEquality)
                && eqLen <= Math.max(lengthIns1, lengthDel1)
                && eqLen <= Math.max(lengthIns2, lengthDel2)) {
                const eqIndex = equalities[equalities.length - 1];
                diffs.splice(eqIndex, 0, [OP_DELETE, lastEquality]);
                diffs[eqIndex + 1][0] = OP_INSERT;
                equalities.pop();
                if (equalities.length) equalities.pop();
                pointer = equalities.length ? equalities[equalities.length - 1] : -1;
                lengthIns1 = 0;
                lengthDel1 = 0;
                lengthIns2 = 0;
                lengthDel2 = 0;
                lastEquality = null;
                changes = true;
            }
        }
        pointer++;
    }
    if (changes) cleanupMerge(diffs);
}

/**
 * Scores how natural a boundary between two strings is (higher is better).
 * Adapted from diff-match-patch's semantic score with CJK punctuation.
 */
function boundaryScore(one, two) {
    if (!one || !two) return 6;
    const a = one.charAt(one.length - 1);
    const b = two.charAt(0);
    if (a === '\n' || b === '\n') return 5;
    if (/[。！？!?．」』）)\]]/.test(a) && !/[」』）)]/.test(b)) return 4;
    if (/[.](?=$)/.test(a) && /\s/.test(b)) return 4;
    if (/\s/.test(a) || /\s/.test(b)) return 3;
    if (/[、，,：:；;「『（(…―—]/.test(a) || /[「『（(]/.test(b)) return 2;
    if (!/[\p{L}\p{N}]/u.test(a) || !/[\p{L}\p{N}]/u.test(b)) return 1;
    return 0;
}

/**
 * Slides single edits sandwiched between equalities sideways so that they
 * start and end on the most natural boundaries, e.g.
 * "だった。<ins>た。 風が窓を揺らし</ins>た。" → "だった。<ins> 風が窓を揺らした。</ins>".
 * @param {Array<[number,string]>} diffs
 */
function cleanupSemanticLossless(diffs) {
    let pointer = 1;
    while (pointer < diffs.length - 1) {
        if (diffs[pointer - 1][0] === OP_EQUAL && diffs[pointer + 1][0] === OP_EQUAL) {
            let eq1 = diffs[pointer - 1][1];
            let edit = diffs[pointer][1];
            let eq2 = diffs[pointer + 1][1];
            // shift the edit as far left as possible
            const common = commonSuffixChars(eq1, edit);
            if (common) {
                const c = edit.substring(edit.length - common);
                eq1 = eq1.substring(0, eq1.length - common);
                edit = c + edit.substring(0, edit.length - common);
                eq2 = c + eq2;
            }
            let bestEq1 = eq1;
            let bestEdit = edit;
            let bestEq2 = eq2;
            let bestScore = boundaryScore(eq1, edit) + boundaryScore(edit, eq2);
            // then step right one character at a time looking for the best fit
            while (edit && eq2 && edit.charAt(0) === eq2.charAt(0)) {
                const ch = edit.charAt(0);
                eq1 += ch;
                edit = edit.substring(1) + ch;
                eq2 = eq2.substring(1);
                const score = boundaryScore(eq1, edit) + boundaryScore(edit, eq2);
                if (score >= bestScore) {
                    bestScore = score;
                    bestEq1 = eq1;
                    bestEdit = edit;
                    bestEq2 = eq2;
                }
            }
            if (diffs[pointer - 1][1] !== bestEq1) {
                if (bestEq1) diffs[pointer - 1][1] = bestEq1;
                else {
                    diffs.splice(pointer - 1, 1);
                    pointer--;
                }
                diffs[pointer][1] = bestEdit;
                if (bestEq2) diffs[pointer + 1][1] = bestEq2;
                else {
                    diffs.splice(pointer + 1, 1);
                    pointer--;
                }
            }
        }
        pointer++;
    }
}

function commonSuffixChars(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a.charAt(a.length - 1 - i) === b.charAt(b.length - 1 - i)) i++;
    // never split a surrogate pair
    if (i > 0 && i < a.length && /[\uDC00-\uDFFF]/.test(a.charAt(a.length - i))) i--;
    return i;
}

/** Equalities containing these characters are kept as natural boundaries. */
const SENTENCE_BOUNDARY = /[\n。！？!?．」』]|[.](?:\s|$)/;

/** Length used for the semantic heuristic (whitespace weighs nothing). */
function semanticLength(text) {
    return text.replace(/\s+/g, '').length || 0.5;
}

/* ------------------------------------------------------------------------ */
/* Public API                                                                */
/* ------------------------------------------------------------------------ */

/**
 * Computes a cleaned-up diff between two strings.
 * @param {string} oldText
 * @param {string} newText
 * @param {{timeoutMs?: number, semantic?: boolean}} [options]
 * @returns {Array<{op: number, text: string}>}
 */
export function diffText(oldText, newText, options = {}) {
    oldText = oldText ?? '';
    newText = newText ?? '';
    if (oldText === newText) return oldText ? [{ op: OP_EQUAL, text: oldText }] : [];

    const timeoutMs = options.timeoutMs ?? 1000;
    const deadline = Date.now() + timeoutMs;

    const diffs = oldText.length + newText.length > SENTENCE_MODE_THRESHOLD && options.sentenceMode !== false
        ? sentenceModeDiff(oldText, newText, deadline)
        : tokenDiff(oldText, newText, deadline);
    cleanupMerge(diffs);
    if (options.semantic !== false) {
        cleanupSemantic(diffs);
        cleanupSemanticLossless(diffs);
    }
    return diffs.map(([op, text]) => ({ op, text }));
}

/** Above this combined length, texts are first compared sentence by sentence. */
const SENTENCE_MODE_THRESHOLD = 2000;

const SENTENCE_RE = /[^\n。！？!?．.]*(?:\n+|[。！？!?．.]+[」』）)"”]*|$)|[^]+/gu;

/** Splits text into sentence-ish units (each keeps its terminator). */
export function splitSentences(text) {
    if (!text) return [];
    const out = [];
    for (const m of text.match(SENTENCE_RE) ?? []) if (m) out.push(m);
    return out;
}

/** Diffs two arrays of string units through integer encoding. */
function unitDiff(unitsA, unitsB, deadline) {
    const dict = new Map();
    const lookup = [];
    const encode = (units) => units.map((t) => {
        let id = dict.get(t);
        if (id === undefined) {
            id = lookup.length;
            dict.set(t, id);
            lookup.push(t);
        }
        return id;
    });
    const a = encode(unitsA);
    const b = encode(unitsB);
    return diffArrays(a, b, deadline).map(([op, arr]) => [op, arr.map((i) => lookup[i]).join('')]);
}

function tokenDiff(oldText, newText, deadline) {
    return unitDiff(tokenize(oldText), tokenize(newText), deadline);
}

/**
 * Sentence-level diff first, then a token-level diff inside every changed
 * block. Keeps long scenes fast (cf. diff-match-patch's line mode).
 */
function sentenceModeDiff(oldText, newText, deadline) {
    const coarse = unitDiff(splitSentences(oldText), splitSentences(newText), deadline);
    const out = [];
    let del = '';
    let ins = '';
    const flush = () => {
        if (del && ins) out.push(...tokenDiff(del, ins, deadline));
        else if (del) out.push([OP_DELETE, del]);
        else if (ins) out.push([OP_INSERT, ins]);
        del = '';
        ins = '';
    };
    for (const [op, text] of coarse) {
        if (op === OP_DELETE) del += text;
        else if (op === OP_INSERT) ins += text;
        else {
            flush();
            out.push([OP_EQUAL, text]);
        }
    }
    flush();
    return out;
}

/**
 * @typedef {Object} Hunk
 * @property {number} index        Index of the hunk within the message.
 * @property {'replace'|'insert'|'delete'} kind
 * @property {string} del          Text present in the old version.
 * @property {string} ins          Text present in the new version.
 * @property {number} oldStart
 * @property {number} oldEnd
 * @property {number} newStart
 * @property {number} newEnd
 */

/**
 * Groups diff operations into equal segments and change hunks.
 * @param {Array<{op:number,text:string}>} ops
 * @returns {{segments: Array<{type:'equal', text:string}|{type:'hunk', hunk:number}>, hunks: Hunk[]}}
 */
export function buildHunks(ops) {
    const segments = [];
    const hunks = [];
    let oldPos = 0;
    let newPos = 0;
    let i = 0;
    while (i < ops.length) {
        const op = ops[i];
        if (op.op === OP_EQUAL) {
            segments.push({ type: 'equal', text: op.text });
            oldPos += op.text.length;
            newPos += op.text.length;
            i++;
            continue;
        }
        let del = '';
        let ins = '';
        while (i < ops.length && ops[i].op !== OP_EQUAL) {
            if (ops[i].op === OP_DELETE) del += ops[i].text;
            else ins += ops[i].text;
            i++;
        }
        const hunk = {
            index: hunks.length,
            kind: del && ins ? 'replace' : ins ? 'insert' : 'delete',
            del,
            ins,
            oldStart: oldPos,
            oldEnd: oldPos + del.length,
            newStart: newPos,
            newEnd: newPos + ins.length,
        };
        oldPos += del.length;
        newPos += ins.length;
        hunks.push(hunk);
        segments.push({ type: 'hunk', hunk: hunk.index });
    }
    return { segments, hunks };
}

/**
 * Convenience: diff + hunks.
 * @param {string} oldText
 * @param {string} newText
 */
export function computeHunks(oldText, newText, options) {
    return buildHunks(diffText(oldText, newText, options));
}

/**
 * Rebuilds the new text with one hunk reverted to its old content.
 * @param {{segments: any[], hunks: Hunk[]}} model
 * @param {number} hunkIndex
 * @returns {string}
 */
export function revertHunk(model, hunkIndex) {
    let out = '';
    for (const seg of model.segments) {
        if (seg.type === 'equal') out += seg.text;
        else {
            const h = model.hunks[seg.hunk];
            out += h.index === hunkIndex ? h.del : h.ins;
        }
    }
    return out;
}

/** Reconstructs the old / new text from a hunk model (used by tests). */
export function reconstruct(model, side) {
    let out = '';
    for (const seg of model.segments) {
        if (seg.type === 'equal') out += seg.text;
        else out += side === 'old' ? model.hunks[seg.hunk].del : model.hunks[seg.hunk].ins;
    }
    return out;
}
