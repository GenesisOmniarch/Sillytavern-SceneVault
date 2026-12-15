import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callModel, describeError, GenerationCancelled } from '../src/ai.js';
import { retryCount, httpStatus, retryDecision } from '../src/retry.js';
import { EditorView } from '../src/ui/editor.js';

const timeout = (status = 524) => Object.assign(new Error('Upstream timeout'), { status });
const edit = (num, before, after) => `<edit id="${num}"><before>${before}</before><after>${after}</after></edit>`;

test('524 requires explicit status and has a separately configured per-batch budget', () => {
    const hidden = new Error('API request failed', { cause: new Error('a'.repeat(1000) + ' Error code 524') });
    for (const source of [timeout(), hidden, new Error('Got response status 524'), { error: { code: 524, message: 'upstream' } }]) {
        assert.equal(httpStatus(source), 524);
        assert.match(describeError(source), /^HTTP 524 .*制限時間/);
        assert.doesNotMatch(describeError(source), /100秒/);
        assert.equal(retryDecision(source, {}, {}), null);
        assert.equal(retryDecision(source, { retry524: 2, retryInterrupted: 0 }, { timeout524: 1 })?.n, 2);
        assert.equal(retryDecision(source, { retry524: 2, retryInterrupted: 10 }, { timeout524: 2 }, { chunks: 1 }), null);
    }
    assert.equal(httpStatus(new Error('524文字, 5240, A timeout occurred')), null);
    assert.equal(httpStatus({ status: 400, message: 'HTTP 400: 524 tokens' }), 400);
    const cyclic = new Error('unknown');
    cyclic.cause = cyclic;
    assert.equal(httpStatus(cyclic), null);
    assert.equal(retryDecision(new GenerationCancelled(), { retry524: 2 }, {}, { chunks: 1 }), null);
    assert.equal(retryDecision(timeout(401), { retryInterrupted: 9 }, {}, { chunks: 1 }), null);
    assert.equal(retryDecision(timeout(502), { retryInterrupted: 2 }, { interrupted: 1 })?.n, 2);
    assert.equal(retryDecision({ incomplete: true }, { retryInterrupted: 0 }, {}, { chunks: 1 }), null);
    assert.equal(retryDecision({ incomplete: true }, { autoContinue: false }, {}), null);
    assert.equal(retryCount(0, 3), 0);
    assert.equal(retryCount('bad', 3), 3);
    assert.equal(retryCount(100, 3), 10);
});

function installHarness(t, handler, { onSave = () => {}, onWait = () => {} } = {}) {
    class Element {
        classList = { add() {}, remove() {} };
        addEventListener() {}
        setAttribute() {}
        appendChild() {}
        replaceChildren() {}
    }
    const original = { document: globalThis.document, Node: globalThis.Node, SillyTavern: globalThis.SillyTavern, setTimeout: globalThis.setTimeout };
    globalThis.Node = Element;
    globalThis.document = { createElement: () => new Element(), createTextNode: () => new Element() };
    globalThis.setTimeout = (fn, ms, ...args) => original.setTimeout(() => { onWait(ms); fn(...args); }, 0);
    t.after(() => Object.assign(globalThis, original));
    const texts = { a: '静かな夜。灯が差す。扉が開く。', b: '空が青い。花が白い。' };
    const scene = { messages: [{ id: 'a', role: 'user' }, { id: 'b', role: 'assistant' }], headVersionId: 'base' };
    const sent = [];
    const ctx = {
        mainApi: 'openai', onlineStatus: 'online', chatCompletionSettings: { chat_completion_source: 'makersuite' },
        getChatCompletionModel: () => 'mock',
        ChatCompletionService: {
            presetToGeneratePayload: async (_preset, _settings, payload) => ({ ...payload, chat_completion_source: 'makersuite' }),
            sendRequest: async payload => { sent.push(payload); return handler(payload, sent.length); },
        },
    };
    globalThis.SillyTavern = { getContext: () => ctx };
    const editor = Object.create(EditorView.prototype);
    const run = { targetIds: ['a', 'b'], batches: [['a'], ['b']], parts: [null, null], batchIndex: 0,
        received: [], changes: [], warnings: [], batchChanges: [], batchWarnings: [], baseVersionId: 'base', method: 'auto', instruction: '', budget: 0 };
    const draft = { ...texts };
    const calls = [];
    Object.assign(editor, {
        settings: { applyRegex: false, retry524: 2, retryInterrupted: 1, stream: 'on', responseLength: 111 },
        session: { scene, draft, headTexts: texts, ids: ['a', 'b'], persist: async () => {},
            setDraftText: (id, text) => { draft[id] = text; }, setPendingRun: async r => { calls.push(structuredClone(r)); await onSave(editor); } },
        state: {}, el: new Element(), progressEl: new Element(), resultEl: new Element(), liveDirty: new Set(),
        batchBudget: () => 0, activeProfileId: () => null, render: async () => {}, stallMs: () => 0, scheduleLiveRender() {}, explainStreaming() {},
        finishRun: () => { editor.finished = true; }, onRunFailed: (_r, err) => { editor.failed = err; },
    });
    return { editor, run, draft, calls, sent };
}

test('524 in the next split retries exactly twice and keeps all three earlier edits', async t => {
    const f = installHarness(t, (_p, n) => {
        if (n === 1) return edit(1, '静か', '穏やか') + edit(1, '灯', '光') + edit(1, '開く', '閉まる') + '<done/>';
        if (n <= 3) throw timeout();
        return edit(2, '青い', '澄んでいる') + '<done/>';
    });
    await f.editor.executeRun(f.run);
    assert.equal(f.editor.failed, undefined);
    assert.equal(f.editor.finished, true);
    assert.equal(f.sent.length, 4);
    assert.equal(f.run.changes.length, 4);
    assert.equal(f.calls.length, 2);
    for (const pending of f.calls) {
        assert.equal(pending.batchIndex, 1);
        assert.equal(pending.changes.length, 3);
        assert.deepEqual(pending.received, []);
    }
    assert.equal(f.draft.b, '空が澄んでいる。花が白い。');
    assert.ok(f.sent.every(p => !Object.hasOwn(p, 'max_tokens') && !Object.hasOwn(p, 'responseLength')));
});

test('after a streamed 524, resume by position without losing changes; a 502 uses its own budget', async t => {
    const f = installHarness(t, (_p, n) => {
        if (n === 1) return '<done/>';
        if (n === 2) return async function* () { yield { text: edit(2, '青い', '澄んでいる') }; throw timeout(); };
        if (n === 3) throw timeout(502);
        return edit(2, '白い', '黄色い') + '<done/>';
    });
    f.editor.settings.retry524 = 1;
    await f.editor.executeRun(f.run);
    assert.equal(f.editor.failed, undefined);
    assert.equal(f.sent.length, 4);
    assert.match(f.sent[2].messages.at(-1).content, /反映済みの位置.*#2:/);
    assert.equal(f.run.changes.length, 2);
    assert.equal(f.draft.b, '空が澄んでいる。花が黄色い。');
});

test('cancellation while saving or waiting prevents the next HTTP request', async t => {
    const phases = ['save', 'wait'];
    let phase = phases[0];
    let f = installHarness(t, () => { throw timeout(); }, { onSave: editor => {
        if (phase === 'save') editor.abort.abort();
    }, onWait: () => { if (phase === 'wait') f.editor.abort.abort(); } });
    for (phase of phases) {
        await f.editor.executeRun(f.run);
        assert.ok(f.editor.failed instanceof GenerationCancelled);
    }
    assert.equal(f.sent.length, 2);
});

test('connection profile, current preset, and both generateRaw APIs own the token limit', async t => {
    const initial = globalThis.SillyTavern;
    t.after(() => { globalThis.SillyTavern = initial; });
    const lengths = [], overrides = [];
    const profile = {
        getProfile: () => ({ model: 'profile-model' }),
        sendRequest: async (_id, _messages, len, opts, extra) => { lengths.push([len, extra]); assert.equal(opts.includePreset, true); return '<done/>'; },
    };
    const ctx = { mainApi: 'openai', onlineStatus: 'online', chatCompletionSettings: {}, getChatCompletionModel: () => 'current-model',
        ConnectionManagerRequestService: profile,
        ChatCompletionService: {
            presetToGeneratePayload: async (preset, _opts, p) => {
                overrides.push([preset, p]);
                return { ...p, ...(p.model === 'profile-model' ? { max_completion_tokens: 456 } : { max_tokens: preset.openai_max_tokens ?? 123 }) };
            },
            sendRequest: async p => { assert.equal(p.max_tokens, 777); return '<done/>'; },
        },
    };
    globalThis.SillyTavern = { getContext: () => ctx };
    const req = { messages: [{ role: 'user', content: '場面' }], responseLength: 911 };
    await callModel({ ...req, presetData: { openai_max_tokens: 777 } });
    assert.equal(overrides[0][1].max_tokens, undefined);
    await callModel({ ...req, profileId: 'p' });
    await callModel({ ...req, profileId: 'p', livePreset: true });
    assert.deepEqual(lengths, [[undefined, {}], [undefined, { max_completion_tokens: 456 }]]);
    ctx.mainApi = 'other';
    ctx.generateRaw = async p => { assert.ok(!Object.hasOwn(p, 'responseLength')); return '<done/>'; };
    await callModel(req);
    ctx.generateRaw = async (prompt, profile, ...args) => { assert.equal(prompt, '場面'); assert.equal(args.length, 3); return '<done/>'; };
    await callModel(req);
});

test('structured 524 survives a successful transport with an upstream error payload', async t => {
    const initial = globalThis.SillyTavern;
    t.after(() => { globalThis.SillyTavern = initial; });
    globalThis.SillyTavern = { getContext: () => ({
        mainApi: 'openai', onlineStatus: 'online', getChatCompletionModel: () => 'mock',
        ChatCompletionService: {
            presetToGeneratePayload: async (_a, _b, p) => p,
            sendRequest: async () => ({ error: { code: 524, message: 'A timeout occurred' } }),
        },
    }) };
    await assert.rejects(callModel({ messages: [] }), e => httpStatus(e) === 524 && /^HTTP 524/.test(e.message));
});

test('a disabled 524 policy does not fall through to interruption retries, and elapsed time is measured', async t => {
    let now = 10000;
    t.mock.method(Date, 'now', () => now);
    const f = installHarness(t, () => { now += 300000; throw timeout(); });
    f.editor.settings.retry524 = 0;
    f.editor.settings.retryInterrupted = 10;
    await f.editor.executeRun(f.run);
    assert.equal(f.sent.length, 1);
    assert.equal(f.editor.lastMeasure.seconds, 300);
    assert.equal(f.editor.lastMeasure.ok, false);
    assert.match(f.editor.failed.message, /制限時間は接続先や設定によって異なります/);
    assert.equal(f.draft.a, f.editor.session.headTexts.a);
});

test('other interruption retries stop at the configured count, without nesting 502 retries', async t => {
    const f = installHarness(t, () => { throw timeout(502); });
    f.editor.settings.retryInterrupted = 2;
    await f.editor.executeRun(f.run);
    assert.equal(f.sent.length, 3);
    assert.equal(httpStatus(f.editor.failed), 502);
});
