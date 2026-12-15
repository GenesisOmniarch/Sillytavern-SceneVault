import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callModel, makeRefinementBridge } from '../src/ai.js';

const message = content => ({ role: 'user', content });
function bridge(messages) {
    return makeRefinementBridge({
        bodies: ['春の朝'], messages, compose: map => [message(map('春の朝'))],
    });
}
const plug = {
    prepareSceneVault: ({ bodies }) => ({
        bodies: bodies.map(text => text.replace('春の', '春#の')),
        restoreText: text => text.replaceAll('#', ''),
    }),
};

test('refinement bridge does not overwrite an in-place edit by another extension', t => {
    globalThis.GeminiInputObfuscatorJA = { prepareSceneVault: () => assert.fail('changed message must be skipped') };
    t.after(() => { delete globalThis.GeminiInputObfuscatorJA; });
    const messages = [message('春の朝')];
    const prepare = bridge(messages);
    messages[0].content = '別の拡張が差し替えた文';
    assert.equal(prepare('makersuite', messages), null);
});

test('refinement restores each streamed update and keeps the caller messages unchanged', async t => {
    globalThis.GeminiInputObfuscatorJA = plug;
    globalThis.SillyTavern = { getContext: () => ({
        mainApi: 'openai', onlineStatus: 'online', chatCompletionSettings: {},
        getChatCompletionModel: () => 'test',
        ChatCompletionService: {
            presetToGeneratePayload: async (_preset, _options, payload) => ({ ...payload, chat_completion_source: 'makersuite' }),
            sendRequest: async payload => {
                assert.equal(payload.messages[0].content, '春#の朝');
                return async function* () {
                    yield { text: '<before>春#の' };
                    yield { text: '<before>春#の朝</before>', state: { reasoning: '補#足' } };
                };
            },
        },
    }) };
    t.after(() => { delete globalThis.GeminiInputObfuscatorJA; delete globalThis.SillyTavern; });
    const messages = [message('春の朝')];
    const seen = [];
    const answer = await callModel({
        messages, stream: true, prepareRefinement: bridge(messages),
        onProgress: (text, info) => seen.push([text, info.reasoningText]),
    });
    assert.deepEqual(seen, [['<before>春の', ''], ['<before>春の朝</before>', '補足']]);
    assert.equal(answer, '<before>春の朝</before>');
    assert.deepEqual(messages, [message('春の朝')]);
});

test('resumed send reports applied and never rewrites already accepted edits', async t => {
    const original = [message('春の朝')];
    const prior = { role: 'assistant', content: '<edit>確定済みの編集</edit>' };
    const continuation = message('同じ形式で続きを出力');
    const messages = [...original, prior, continuation];
    globalThis.GeminiInputObfuscatorJA = {
        prepareSceneVault({ bodies, onStatus }) {
            onStatus({ code: 'applied', inserted: 1 });
            return { bodies: bodies.map(s => s.replace('春の', '春#の')), restoreText: s => s.replaceAll('#', '') };
        },
    };
    let sent;
    globalThis.SillyTavern = { getContext: () => ({
        mainApi: 'openai', onlineStatus: 'online', chatCompletionSettings: {},
        getChatCompletionModel: () => 'test',
        ChatCompletionService: {
            presetToGeneratePayload: async (_p, _o, payload) => ({ ...payload, chat_completion_source: 'makersuite' }),
            sendRequest: async payload => { sent = payload; return '<before>春#の朝</before>'; },
        },
    }) };
    t.after(() => { delete globalThis.GeminiInputObfuscatorJA; delete globalThis.SillyTavern; });
    const seen = [];
    const result = await callModel({ messages, prepareRefinement: bridge(original), onRefinementStatus: x => seen.push(x) });
    assert.deepEqual(seen, [{ code: 'applied', inserted: 1 }]);
    assert.equal(result, '<before>春の朝</before>');
    assert.deepEqual(sent.messages, [message('春#の朝'), prior, continuation]);
    assert.equal(sent.gio, undefined);
});

test('diagnostics distinguish an unloaded bridge, a changed payload, and a provider excluded by GIO', t => {
    const messages = [message('春の朝')];
    const status = [];
    const report = detail => status.push(detail);
    const prepare = bridge(messages);
    delete globalThis.GeminiInputObfuscatorJA;
    t.after(() => { delete globalThis.GeminiInputObfuscatorJA; });
    assert.equal(prepare('makersuite', messages, report), null);
    globalThis.GeminiInputObfuscatorJA = { prepareSceneVault: ({ onStatus }) => { onStatus({ code: 'source_excluded' }); return null; } };
    assert.equal(prepare('makersuite', [message('変更された内容')], report), null);
    assert.equal(prepare('openrouter', messages, report), null);
    assert.deepEqual(status, [{ code: 'not_loaded' }, { code: 'payload_changed' }, { code: 'source_excluded' }]);
});

test('full-message bridge adopts preset/card/persona changes while preserving metadata and resumed tail', t => {
    const body = [
        { role: 'system', content: '文体の設定', name: 'preset' },
        { role: 'system', content: 'カード本文', name: 'card' },
        { role: 'system', content: 'ペルソナ本文', name: 'persona' },
        message('<part>春の朝</part>'),
    ];
    const tail = [{ role: 'assistant', content: '<edit>受理済み</edit>' }, message('続けてください。')];
    const messages = [...body, ...tail];
    let call;
    globalThis.GeminiInputObfuscatorJA = {
        prepareSceneVaultMessages(args) {
            call = args;
            args.onStatus({ code: 'applied', inserted: 4 });
            return {
                messages: [...args.messages.slice(0, args.baseLength).map(x => ({ role: x.role, content: x.content + '#' })), ...args.messages.slice(args.baseLength)],
                restoreText: text => text.replace(/#$/, ''),
            };
        },
        prepareSceneVault() { assert.fail('legacy bridge should not be used'); },
    };
    t.after(() => { delete globalThis.GeminiInputObfuscatorJA; });
    const prepare = makeRefinementBridge({ bodies: ['春の朝'], messages: body, compose: () => assert.fail('legacy compose should not run') });
    const states = [];
    const result = prepare('makersuite', messages, status => states.push(status), true);
    assert.equal(call.baseLength, 4);
    assert.equal(call.hasTools, true);
    assert.deepEqual(result.messages.slice(0, 4), body.map(m => ({ ...m, content: m.content + '#' })));
    assert.deepEqual(result.messages.slice(4), tail);
    assert.deepEqual(states, [{ code: 'applied', inserted: 4 }]);
});

test('full-message bridge discards results that do not restore to original message text', t => {
    const messages = [message('春の朝')];
    globalThis.GeminiInputObfuscatorJA = {
        prepareSceneVaultMessages() {
            return { messages: [message('別の内容')], restoreText: s => s };
        },
    };
    t.after(() => { delete globalThis.GeminiInputObfuscatorJA; });
    const states = [];
    const got = bridge(messages)('makersuite', messages, status => states.push(status));
    assert.equal(got, null);
    assert.deepEqual(states, [{ code: 'format' }]);
});
