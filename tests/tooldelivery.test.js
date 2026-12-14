import test from 'node:test';
import assert from 'node:assert/strict';
import { callModel, withContinuation, toolDeliveryMark, profileUsesChatCompletion, toolDeliveryEmptyReason, EmptyResponseError, StreamStalledError } from '../src/ai.js';
import { createSceneFromChat, isToolCallRecord } from '../src/model.js';

const MESSAGES = [{ role: 'user', content: 'task' }];

function withTd(enabled) {
    globalThis.ToolDelivery = { apiVersion: 1, requestFlag: 'tool_delivery', version: '0.4.0', acceptsRequests: () => enabled };
}

/** A SillyTavern context whose services record what they were sent. */
function fakeSillyTavern({ profileApi = 'openai', reply = null } = {}) {
    const sent = { payload: null, profile: null };
    const ctx = {
        mainApi: 'openai',
        onlineStatus: 'Valid',
        chatCompletionSettings: { chat_completion_source: 'openai' },
        getChatCompletionModel: () => 'gpt-test',
        CONNECT_API_MAP: { openai: { selected: 'openai', source: 'openai' }, koboldcpp: { selected: 'textgenerationwebui', type: 'koboldcpp' } },
        ChatCompletionService: {
            async presetToGeneratePayload(_preset, _overridePreset, overridePayload) {
                return { chat_completion_source: 'openai', temperature: 1, ...overridePayload };
            },
            async sendRequest(payload) {
                sent.payload = payload;
                return reply ? reply() : { choices: [{ index: 0, message: { content: 'reply' } }] };
            },
        },
        ConnectionManagerRequestService: {
            getSupportedProfiles: () => [{ id: 'p1', name: 'P', api: profileApi }],
            async sendRequest(profileId, messages, maxTokens, custom, overridePayload) {
                sent.profile = overridePayload;
                return { choices: [{ index: 0, message: { content: 'reply' } }] };
            },
        },
    };
    globalThis.SillyTavern = { getContext: () => ctx };
    return sent;
}

test('tool-delivery mark: only when the extension accepts requests', () => {
    delete globalThis.ToolDelivery;
    assert.equal(toolDeliveryMark(), null);
    withTd(false);
    assert.equal(toolDeliveryMark(), null);
    withTd(true);
    assert.deepEqual(toolDeliveryMark(), { tool_delivery: { caller: 'SceneVault' } });
    delete globalThis.ToolDelivery;
});

test('tool-delivery mark is sent on the current Chat Completion connection', async () => {
    const sent = fakeSillyTavern();
    withTd(true);
    const text = await callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal });
    assert.equal(text, 'reply');
    assert.deepEqual(sent.payload.tool_delivery, { caller: 'SceneVault' });
    assert.deepEqual(sent.payload.messages, MESSAGES);
    withTd(false);
    await callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal });
    assert.ok(!('tool_delivery' in sent.payload), 'no mark when tool-delivery is off');
    delete globalThis.ToolDelivery;
});

test('tool-delivery mark is sent through a Chat Completion profile, not a Text Completion one', async () => {
    withTd(true);
    let sent = fakeSillyTavern({ profileApi: 'openai' });
    await callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal, profileId: 'p1' });
    assert.deepEqual(sent.profile.tool_delivery, { caller: 'SceneVault' });
    sent = fakeSillyTavern({ profileApi: 'koboldcpp' });
    await callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal, profileId: 'p1' });
    assert.ok(!('tool_delivery' in sent.profile));
    delete globalThis.ToolDelivery;
});

test('profile API type follows SillyTavern\'s connection map', () => {
    fakeSillyTavern({ profileApi: 'koboldcpp' });
    assert.equal(profileUsesChatCompletion('p1'), false);
    fakeSillyTavern({ profileApi: 'openai' });
    assert.equal(profileUsesChatCompletion('p1'), true);
});

test('tool call records are never saved into a scene', () => {
    const chat = [
        { is_user: true, name: 'U', mes: 'hello' },
        { is_user: false, is_system: true, name: 'System', mes: '<details><summary>Tool calls: roll_dice</summary></details>', extra: { isSmallSys: true, tool_invocations: [{ name: 'roll_dice' }] } },
        { is_user: false, name: 'C', mes: 'reply' },
    ];
    assert.equal(isToolCallRecord(chat[1]), true);
    assert.equal(isToolCallRecord(chat[2]), false);
    const { scene, texts } = createSceneFromChat({ chat, indices: [0, 1, 2], title: 'T', tags: [], source: {} });
    assert.deepEqual(scene.messages.map((m) => m.sourceIndex), [0, 2]);
    assert.deepEqual(Object.values(texts), ['hello', 'reply']);
    assert.throws(() => createSceneFromChat({ chat, indices: [1], title: 'T', tags: [], source: {} }));
});

const delay = (ms) => new Promise((res) => setTimeout(res, ms));

/** A streamed result as ChatCompletionService.sendRequest returns it. */
function streamOf(steps) {
    return () => async function* () {
        for (const step of steps) {
            if (step.wait) await delay(step.wait);
            yield step.chunk;
        }
    };
}

test('no stall check on a stream read by tool-delivery', async () => {
    const status = { delivered: false, kind: null, seen: false, forced: true };
    const done = { delivered: true, kind: 'complete', seen: true, forced: true };
    fakeSillyTavern({ reply: streamOf([
        { chunk: { text: '', state: { reasoning: 'thinking' }, toolDelivery: status } },
        { wait: 80, chunk: { text: 'whole reply', state: { reasoning: 'thinking' }, toolDelivery: done } },
    ]) });
    const text = await callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal, stream: true, stallMs: 20 });
    assert.equal(text, 'whole reply');
});

test('the stall check still works without tool-delivery', async () => {
    fakeSillyTavern({ reply: streamOf([
        { chunk: { text: 'a', state: {} } },
        { wait: 80, chunk: { text: 'ab', state: {} } },
    ]) });
    await assert.rejects(
        callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal, stream: true, stallMs: 20 }),
        (err) => err instanceof StreamStalledError,
    );
});

test('empty reply through tool-delivery: the real reason is shown', async () => {
    const cutOff = { delivered: false, kind: null, seen: true, forced: true };
    fakeSillyTavern({ reply: streamOf([{ chunk: { text: '', state: {}, toolDelivery: cutOff } }]) });
    await assert.rejects(
        callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal, stream: true }),
        (err) => err instanceof EmptyResponseError && /途中で途切れた/.test(err.message) && !/安全フィルター/.test(err.message),
    );
    // Non-streaming: the status comes on the response.
    fakeSillyTavern({ reply: () => ({ choices: [{ index: 0, message: { content: '' } }], tool_delivery: cutOff }) });
    await assert.rejects(
        callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal }),
        (err) => err instanceof EmptyResponseError && /途中で途切れた/.test(err.message),
    );
});

test('tool-delivery empty reasons', () => {
    assert.equal(toolDeliveryEmptyReason(null), null);
    assert.equal(toolDeliveryEmptyReason({ delivered: true, kind: 'complete', seen: true, forced: true }), null);
    assert.equal(toolDeliveryEmptyReason({ delivered: false, kind: null, seen: false, forced: false }), null);
    assert.match(toolDeliveryEmptyReason({ delivered: false, kind: null, seen: false, forced: true }), /write_reply（Tool Delivery 拡張）を呼ばずに/);
    // tool-delivery 0.4.0 sent only { delivered, kind }: no explanation, the usual message is used.
    assert.equal(toolDeliveryEmptyReason({ delivered: false, kind: null }), null);
});

test('resume through Tool Delivery: earlier edits go into the user turn, not a plain-text AI turn', () => {
    const prompt = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'task' }];
    const done = '<edit>\n<before>a</before>\n<after>b</after>\n</edit>';
    const plain = withContinuation(prompt, done);
    assert.deepEqual(plain.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
    assert.equal(plain[2].content, done);

    const td = withContinuation(prompt, done, { toolDelivery: true });
    assert.deepEqual(td.map((m) => m.role), ['system', 'user']);
    assert.ok(td[1].content.startsWith('task\n\n'));
    assert.ok(td[1].content.includes(done));
    assert.match(td[1].content, /<done\/>/);
    assert.equal(prompt[1].content, 'task', 'the prompt itself is not changed');

    // A prompt that does not end with a user message gets one.
    const td2 = withContinuation([{ role: 'system', content: 'sys' }], done, { toolDelivery: true });
    assert.deepEqual(td2.map((m) => m.role), ['system', 'user']);
});

test('an empty stream says what is known, and Tool Delivery\'s reason when it sent no write_reply', async () => {
    const emptyStream = () => async function* () { yield { text: '', state: { reasoning: 'thinking' } }; };
    fakeSillyTavern({ reply: emptyStream });
    withTd(true);
    globalThis.ToolDelivery.lastRequest = () => ({ id: 3, writeReply: false, reason: 'Prompt Post-Processing "strict" removes tool calls' });
    await assert.rejects(
        callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal, stream: true }),
        (err) => {
            assert.match(err.message, /データ受信 1回、推論 8文字、本文 0文字/);
            assert.match(err.message, /write_reply を付けずに送りました（Prompt Post-Processing "strict"/);
            assert.doesNotMatch(err.message, /可能性/);
            return true;
        },
    );
    globalThis.ToolDelivery.lastRequest = () => ({ id: 4, writeReply: true, reason: null });
    await assert.rejects(
        callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal, stream: true }),
        (err) => /終了理由（finish reason）が渡されない/.test(err.message) && !/可能性/.test(err.message),
    );
    delete globalThis.ToolDelivery;
});

test('Tool Delivery gave up: each attempt\'s real result is shown', async () => {
    const retry = {
        attempts: 3,
        history: [
            { finish: ['content_filter'], block: [], errors: [], outputTokens: 0, reasoningTokens: 4745 },
            { finish: [], block: [], errors: ['code 500: Network error, please try again later.'], outputTokens: null, reasoningTokens: null },
            { finish: ['content_filter'], block: [], errors: [], outputTokens: 0, reasoningTokens: 10203 },
        ],
    };
    const status = { delivered: false, kind: null, seen: false, forced: true, retry };
    fakeSillyTavern({ reply: streamOf([{ chunk: { text: '', state: {}, toolDelivery: status } }]) });
    await assert.rejects(
        callModel({ messages: MESSAGES, responseLength: null, signal: new AbortController().signal, stream: true }),
        (err) => {
            assert.match(err.message, /Tool Delivery が3回送りましたが/);
            assert.match(err.message, /1回目: 終了理由 content_filter・出力 0・推論 4745トークン/);
            assert.match(err.message, /2回目: エラー（code 500: Network error/);
            assert.match(err.message, /最後の回の終了理由（content_filter）: 接続先の安全フィルターが出力を止めました。/);
            assert.doesNotMatch(err.message, /可能性/);
            return true;
        },
    );
});
