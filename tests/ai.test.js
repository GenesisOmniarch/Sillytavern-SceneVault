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
    assert.match(p.prompt, /<msg id="2" speaker="花子" role="character" target="yes">/);
    assert.match(p.prompt, /<msg id="1" speaker="太郎" role="user" target="no">/);
    assert.match(p.prompt, /もっと詩的に/);
    assert.match(p.prompt, /メッセージ番号 2 のみ/);
    assert.match(p.systemPrompt, /<edit>/);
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
    assert.match(describeError(new Error('Got response status 524')), /HTTP 524 — .*打ち切り/);
    assert.match(describeError(new Error('<html>… A timeout occurred … Error code 524')), /タイムアウト/);
});

test('targets are split into batches of about the given size, in order', async () => {
    const { splitBatches } = await import('../src/ai.js');
    const texts = { a: 'x'.repeat(3000), b: 'x'.repeat(3000), c: 'x'.repeat(500), d: 'x'.repeat(9000), e: 'x'.repeat(100) };
    assert.deepEqual(splitBatches(['a', 'b', 'c', 'd', 'e'], texts, 4000), [['a'], ['b', 'c'], ['d'], ['e']]);
    assert.deepEqual(splitBatches(['a', 'b'], texts, 0), [['a', 'b']]);
    assert.deepEqual(splitBatches([], texts, 4000), []);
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

test('request timing: log and suggested amount per request', async () => {
    const { addRequestLog, suggestBatchChars } = await import('../src/timing.js');
    let log = [];
    for (let i = 0; i < 35; i++) log = addRequestLog(log, { at: i, chars: 1, seconds: 1, ok: true });
    assert.equal(log.length, 30);
    assert.equal(log[0].at, 34);
    // 20,000 characters failed after 600 s: about 250 s per request at 8,000.
    assert.equal(suggestBatchChars({ chars: 20000, seconds: 600, ok: false }), 8000);
    // Fast enough, too short to tell, or nothing to split: no suggestion.
    assert.equal(suggestBatchChars({ chars: 20000, seconds: 240, ok: true }), null);
    assert.equal(suggestBatchChars({ chars: 20000, seconds: 10, ok: false }), null);
    assert.equal(suggestBatchChars({ chars: 400, seconds: 600, ok: false }), null);
    assert.equal(suggestBatchChars({ chars: 3000, seconds: 3000, ok: false }), 500);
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

test('request timing: characters per request at the speed of a successful one', async () => {
    const { capacityChars } = await import('../src/timing.js');
    assert.equal(capacityChars({ ok: true, chars: 8000, seconds: 120 }), 16500);
    assert.equal(capacityChars({ ok: true, chars: 20000, seconds: 400 }), 12500);
    assert.equal(capacityChars({ ok: true, chars: 8000, seconds: 5 }), null);
    assert.equal(capacityChars({ ok: false, chars: 8000, seconds: 300 }), null);
});
