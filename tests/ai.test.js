import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, parseResponse, applyResult, findReason, reasonCoverage } from '../src/ai.js';
import { computeHunks } from '../src/diff.js';

const scene = {
    title: 'テスト',
    messages: [
        { id: 'm1', role: 'user', name: '太郎' },
        { id: 'm2', role: 'assistant', name: '花子' },
        { id: 'm3', role: 'assistant', name: '花子' },
    ],
};
const base = { m1: 'こんにちは。', m2: '花子は笑った。とても嬉しかった。', m3: '雨が降っている。' };

test('prompt marks targets and includes instruction', () => {
    const p = buildPrompt({ scene, texts: base, targetIds: ['m2'], method: 'instruction', instruction: 'もっと詩的に' });
    assert.match(p.history.find(m => m.role === 'assistant').content, /<msg id="2" speaker="花子" role="character" target="yes">/);
    assert.match(p.history.find(m => m.role === 'user').content, /<msg id="1" speaker="太郎" role="user" target="no">/);
    assert.doesNotMatch(p.taskText, /花子は笑った/);
    assert.match(p.prompt, /もっと詩的に/);
    assert.match(p.prompt, /メッセージ番号 2 のみ/);
    assert.match(p.systemPrompt, /<edit id="メッセージ番号">/);
    assert.doesNotMatch(p.systemPrompt, /<revised/);
});

test('parses revised messages and changes, ignoring reasoning', () => {
    const raw = `<think>考え中 <revised id="9">x</revised></think>
<revised id="2">
花子はふわりと微笑んだ。胸が温かくなった。
</revised>
<changes>
<change id="2">
<before>笑った</before>
<after>ふわりと微笑んだ</after>
<reason>動作を具体化</reason>
</change>
<change id="2"><before>とても嬉しかった</before><after>胸が温かくなった</after><reason>感情を身体感覚で表現</reason></change>
</changes>`;
    const p = parseResponse(raw);
    assert.equal(p.revised.size, 1);
    assert.equal(p.revised.get(2), '花子はふわりと微笑んだ。胸が温かくなった。');
    assert.equal(p.changes.length, 2);
    assert.equal(p.changes[1].reason, '感情を身体感覚で表現');
});

test('partial refinement never changes non-target messages', () => {
    const parsed = parseResponse('<revised id="1">改変</revised><revised id="2">花子は微笑んだ。</revised><revised id="3">晴れ</revised>');
    const r = applyResult({ scene, baseTexts: base, targetIds: ['m2'], parsed });
    assert.equal(r.texts.m1, base.m1);
    assert.equal(r.texts.m3, base.m3);
    assert.equal(r.texts.m2, '花子は微笑んだ。');
    assert.deepEqual(r.changedIds, ['m2']);
    assert.equal(r.warnings.length, 2);
});

test('truncated / missing / empty output keeps the original text', () => {
    const parsed = parseResponse('<revised id="1"></revised><revised id="2">途中まで');
    const r = applyResult({ scene, baseTexts: base, targetIds: ['m1', 'm2', 'm3'], parsed });
    assert.deepEqual(r.texts, base);
    assert.equal(r.changedIds.length, 0);
    assert.ok(r.warnings.some((w) => w.includes('途切れ')));
    assert.ok(r.warnings.some((w) => w.includes('空')));
    assert.ok(r.warnings.some((w) => w.includes('#3')));
});

test('JSON fallback is accepted', () => {
    const p = parseResponse('```json\n{"messages":[{"id":2,"text":"新しい"}],"changes":[{"id":2,"before":"a","after":"b","reason":"r"}]}\n```');
    assert.equal(p.revised.get(2), '新しい');
    assert.equal(p.changes[0].reason, 'r');
});

test('reasons are associated with detected hunks by position', () => {
    const oldText = base.m2;
    const newText = '花子はふわりと微笑んだ。胸が温かくなった。';
    const { hunks } = computeHunks(oldText, newText);
    const changes = [
        { messageId: 'm2', before: '笑った', after: 'ふわりと微笑んだ', reason: 'R1' },
        { messageId: 'm2', before: 'とても嬉しかった', after: '胸が温かくなった', reason: 'R2' },
    ];
    const reasons = hunks.map((h) => findReason(h, oldText, newText, changes)?.change.reason);
    assert.ok(reasons.every(Boolean), JSON.stringify(reasons));
    assert.equal(reasons[0], 'R1');
    assert.equal(reasons[reasons.length - 1], 'R2');
    const cov = reasonCoverage([{ messageId: 'm2', oldText, newText, hunks }], changes);
    assert.equal(cov.matched, cov.total);
});

test('missing reasons are reported as unmatched', () => {
    const { hunks } = computeHunks('AAA', 'BBB');
    assert.equal(findReason(hunks[0], 'AAA', 'BBB', []), null);
    const cov = reasonCoverage([{ messageId: 'm1', oldText: 'AAA', newText: 'BBB', hunks }], []);
    assert.deepEqual(cov, { total: 1, matched: 0 });
});

test('a heading echoed by the AI is not kept in the revised text', async () => {
    const { parseResponse } = await import('../src/ai.js');
    const p = parseResponse('<revised id="2">\n[#2 Alice]\n本文です。\n</revised>');
    assert.equal(p.revised.get(2), '本文です。');
});

test('empty upstream errors and Cloudflare timeouts are explained', async () => {
    const { describeError } = await import('../src/ai.js');
    assert.match(describeError(new Error('<none>')), /内容がありませんでした/);
    assert.match(describeError(new Error('Got response status 524')), /HTTP 524 — .*制限時間は接続先や設定によって異なります/);
    assert.match(describeError(new Error('<html>… A timeout occurred … Error code 524')), /タイムアウト/);
});

test('targets are split into batches of about the given size, in order', async () => {
    const { splitBatches } = await import('../src/ai.js');
    const texts = { a: 'x'.repeat(3000), b: 'x'.repeat(3000), c: 'x'.repeat(500), d: 'x'.repeat(9000), e: 'x'.repeat(100) };
    assert.deepEqual(splitBatches(['a', 'b', 'c', 'd', 'e'], texts, 4000), [['a'], ['b', 'c'], ['d'], ['e']]);
    assert.deepEqual(splitBatches(['a', 'b'], texts, 0), [['a', 'b']]);
    assert.deepEqual(splitBatches([], texts, 4000), []);
});

test('a message longer than the budget is refined piece by piece, cut at line breaks', async () => {
    const { planBatches } = await import('../src/ai.js');
    const long = `${'あ'.repeat(1000)}\n\n${'い'.repeat(1500)}\n${'う。'.repeat(1500)}\n${'え'.repeat(300)}`;
    const texts = { a: 'x'.repeat(100), b: long, c: 'y'.repeat(200), d: 'z'.repeat(200) };
    const { batches, parts } = planBatches(['a', 'b', 'c', 'd'], texts, 2500);
    assert.deepEqual(batches, [['a'], ['b'], ['b'], ['b'], ['c', 'd']]);
    assert.equal(parts[0], null);
    assert.equal(parts[4], null);
    const pieces = parts.slice(1, 4);
    assert.deepEqual(pieces.map((p) => p.index), [0, 1, 2]);
    assert.ok(pieces.every((p) => p.count === 3 && p.id === 'b'));
    // Pieces cover the message without gaps, end on a line break or a sentence end, and keep to the budget.
    assert.equal(pieces[0].start, 0);
    assert.equal(pieces[2].end, long.length);
    for (let i = 1; i < 3; i++) assert.equal(pieces[i].start, pieces[i - 1].end);
    for (const p of pieces) {
        assert.ok(p.end - p.start <= 2500);
        if (p.end < long.length) assert.match(long.slice(p.end - 1, p.end), /[\n。]/);
    }
    // Budget 0: no splitting at all.
    assert.deepEqual(planBatches(['a', 'b'], texts, 0), { batches: [['a', 'b']], parts: [null] });
});

test('after a stop, what is left is split again for a new size, keeping the edits received', async () => {
    const { planBatches, replanRemaining } = await import('../src/ai.js');
    const line = (k, i) => `${k}${i}行目です。\n`;
    const head = {
        a: Array.from({ length: 40 }, (_, i) => line('a', i)).join(''),
        b: 'b'.repeat(300),
        c: Array.from({ length: 60 }, (_, i) => line('c', i)).join(''),
    };
    const plan = planBatches(['a', 'b', 'c'], head, 5000);
    assert.deepEqual(plan.batches, [['a', 'b', 'c']]);
    // Stopped in the only batch after an edit in the middle of a: the rest of a, then b and c.
    const cut = head.a.indexOf('a20');
    const draft = { ...head, a: `${head.a.slice(0, cut)}A20行目でした。\n${head.a.slice(cut + 'a20行目です。\n'.length)}` };
    const r = replanRemaining({ ...plan, batchIndex: 0, hasEdits: true, head, draft, budget: 300 });
    const pieces = r.parts.filter(Boolean);
    const aPieces = pieces.filter((p) => p.id === 'a');
    assert.ok(aPieces[0].start > cut && head.a.slice(aPieces[0].start).startsWith(draft.a.slice(draft.a.length - (head.a.length - aPieces[0].start))));
    assert.equal(aPieces.at(-1).end, head.a.length);
    assert.ok(r.batches.some((b, i) => !r.parts[i] && b.includes('b')));
    assert.ok(pieces.filter((p) => p.id === 'c').length >= 2);
    for (const p of pieces) assert.ok(p.end - p.start <= 300);
    assert.equal(r.chars, head.a.length - aPieces[0].start + head.b.length + head.c.length);

    // Stopped between batches (nothing received yet), size set to 0: the rest of a as one piece, then b and c whole.
    const plan2 = planBatches(['a', 'b', 'c'], head, 250);
    assert.equal(plan2.parts[1].id, 'a');
    const left = replanRemaining({ ...plan2, batchIndex: 1, hasEdits: false, head, draft: head, budget: 0 });
    assert.deepEqual(left.batches, [['a'], ['b', 'c']]);
    assert.deepEqual([left.parts[0].start, left.parts[0].end], [plan2.parts[1].start, head.a.length]);
    assert.equal(left.parts[1], null);
});

test('sizes are those of the text as sent: what the regex removes does not count', async () => {
    const { planBatches, replanRemaining } = await import('../src/ai.js');
    const status = `<status>${'x'.repeat(3000)}</status>\n`;
    const body = Array.from({ length: 30 }, (_, i) => `${i}行目の本文です。\n`).join('');
    const raw = { a: status + body, b: 'b'.repeat(100) };
    const sent = { a: body, b: raw.b };
    // Without regex the status block alone is over the size; as sent, a and b fit in one request.
    assert.equal(planBatches(['a', 'b'], raw, 1000).batches.length > 1, true);
    assert.deepEqual(planBatches(['a', 'b'], raw, 1000, sent), { batches: [['a', 'b']], parts: [null] });
    // Pieces are cut by the text as sent and kept as ranges of the raw text.
    const { parts } = planBatches(['a'], raw, 200, sent);
    assert.ok(parts.length > 1);
    assert.equal(parts.at(-1).end, raw.a.length);
    for (let i = 1; i < parts.length; i++) assert.equal(parts[i].start, parts[i - 1].end);
    for (const p of parts.slice(1)) assert.ok(raw.a.slice(p.start, p.end).replace(/<status>[\s\S]*?<\/status>\n/, '').length <= 200);
    const left = replanRemaining({ batches: [['a', 'b']], parts: [null], batchIndex: 0, hasEdits: false, head: raw, draft: raw, budget: 0, sent });
    assert.equal(left.chars, body.length + 100);
});

test('a split prompt points into history from its start boundary without quoting any scene text', () => {
    const scene = { messages: [{ id: 'a', name: 'A', role: 'user' }, { id: 'b', name: 'B', role: 'assistant' }] };
    const texts = { a: 'こんにちは。', b: '一行目。\n二行目。\n三行目。' };
    const part = { id: 'b', index: 1, count: 3, sent: [5, 10], text: '二行目。\n' };
    const options = { scene, texts, targetIds: ['b'], method: 'auto', instruction: '', part };
    const { taskText, history } = buildPrompt(options);
    assert.match(taskText, /メッセージ #2.*2\/3/);
    assert.match(taskText, /指定範囲の先頭にあたるところから/);
    assert.doesNotMatch(taskText, /一行目|二行目|三行目|<part>|推敲|校正|書き直|抜き出/);
    const marks = taskText.match(/<scene boundary="SV-[^"]+"\/>/g);
    assert.equal(marks.length, 2);
    assert.ok(history[1].content.includes('一行目。\n' + marks[0] + part.text + marks[1] + '三行目。'));
    assert.throws(() => buildPrompt({ ...options, part: { ...part, sent: [0, 5] } }), /検証エラー/);
    const colliding = buildPrompt({ ...options, texts: { ...texts, a: marks[0] } });
    assert.ok(!colliding.taskText.includes(marks[0]));
    assert.deepEqual(buildPrompt(options), { ...buildPrompt(options), taskText, history });
});

test('preset reasoning effort: SillyTavern values → endpoint values; only Custom gets it from SceneVault', async () => {
    const { presetReasoningEffort, reasoningPayload } = await import('../src/ai.js');
    assert.equal(presetReasoningEffort('min'), 'minimal');
    assert.equal(presetReasoningEffort('auto'), '');
    assert.equal(presetReasoningEffort(undefined), '');
    assert.equal(presetReasoningEffort('max'), 'high');
    assert.deepEqual(await reasoningPayload('minimal', { source: 'openrouter' }), {});
    assert.deepEqual(await reasoningPayload('', { source: 'custom' }), {});
});


test('request timing: only the attempt that succeeded counts', async () => {
    const { successSeconds, longestAttemptSeconds } = await import('../src/timing.js');
    const retry = { history: [{ seconds: 120 }, { seconds: 10, waitSeconds: 2 }] };
    assert.equal(successSeconds(400, retry), 268);
    assert.equal(successSeconds(400, null), 400);
    assert.equal(successSeconds(5, retry), 0);
    assert.equal(longestAttemptSeconds(900, { history: [{ seconds: 300 }, { seconds: 250 }] }), 300);
    assert.equal(longestAttemptSeconds(310.4, null), 310);
});

