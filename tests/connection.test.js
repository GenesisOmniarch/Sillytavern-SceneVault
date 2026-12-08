import test from 'node:test';
import assert from 'node:assert/strict';
import { presetPromptMessages, assembleMessages } from '../src/connection.js';
import { buildPrompt, pickResponseLength } from '../src/ai.js';

const preset = {
    prompts: [
        { identifier: 'main', role: 'system', content: 'MAIN PROMPT' },
        { identifier: 'nsfw', role: 'system', content: '' },
        { identifier: 'charDescription', marker: true },
        { identifier: 'chatHistory', marker: true },
        { identifier: 'jailbreak', role: 'system', content: 'POST HISTORY' },
        { identifier: 'prefill', role: 'assistant', content: 'ASSISTANT PREFILL' },
        { identifier: 'depth', role: 'system', content: 'IN CHAT', injection_position: 1 },
        { identifier: 'off', role: 'system', content: 'DISABLED' },
    ],
    prompt_order: [
        { character_id: 100000, order: [{ identifier: 'off', enabled: true }] },
        { character_id: 100001, order: [
            { identifier: 'depth', enabled: true },
            { identifier: 'main', enabled: true },
            { identifier: 'nsfw', enabled: true },
            { identifier: 'charDescription', enabled: true },
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'jailbreak', enabled: true },
            { identifier: 'prefill', enabled: true },
            { identifier: 'off', enabled: false },
        ] },
    ],
};

test('preset prompts follow the global order, skip markers/empty/disabled', () => {
    const msgs = presetPromptMessages(preset);
    assert.deepEqual(msgs.map((m) => m.content), ['MAIN PROMPT', 'IN CHAT', 'POST HISTORY', 'ASSISTANT PREFILL']);
    assert.equal(msgs[3].role, 'assistant');
});

test('the task is always the last message and has the user role', () => {
    const scene = { title: 't', messages: [{ id: 'm1', role: 'user', name: 'a' }] };
    const { taskText } = buildPrompt({ scene, texts: { m1: 'x' }, targetIds: ['m1'], method: 'auto', instruction: '' });
    const msgs = assembleMessages({ presetMessages: presetPromptMessages(preset), taskText });
    assert.equal(msgs.at(-1).role, 'user');
    assert.match(msgs.at(-1).content, /<revised id=/);
    assert.match(msgs.at(-1).content, /<msg id="1"/);
    assert.equal(assembleMessages({ taskText: 'T' }).length, 1);
    assert.equal(presetPromptMessages(null).length, 0);
});

test('response length is never capped by SceneVault', () => {
    assert.equal(pickResponseLength(0), null);
    assert.equal(pickResponseLength(65500), 65500);
});
