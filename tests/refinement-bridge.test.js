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
