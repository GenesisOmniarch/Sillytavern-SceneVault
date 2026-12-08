import test from 'node:test';
import assert from 'node:assert/strict';
import { presetPromptMessages, assembleMessages, LAYOUT_TASK_LAST } from '../src/connection.js';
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

test('preset prompts follow the global order like a normal chat', () => {
    const p = presetPromptMessages(preset);
    assert.deepEqual(p.before.map((m) => m.content), ['MAIN PROMPT']);
    assert.deepEqual(p.inChat.map((m) => m.content), ['IN CHAT']);
    assert.deepEqual(p.after.map((m) => m.content), ['POST HISTORY', 'ASSISTANT PREFILL']);
    assert.equal(p.after[1].role, 'assistant');
});

test('markers are filled from the character, card overrides apply', () => {
    const markers = {
        substitute: (s) => s.replace('{{char}}', 'Alice'),
        fields: { charDescription: 'DESC', scenario: 'SCEN' },
        cardSystem: 'CARD {{original}}',
    };
    const p = presetPromptMessages(preset, markers);
    assert.deepEqual(p.before.map((m) => m.content), ['CARD MAIN PROMPT', 'DESC']);
});

test('the task takes the chat history slot; taskLast puts it last', () => {
    const scene = { title: 't', messages: [{ id: 'm1', role: 'user', name: 'a' }] };
    const { taskText } = buildPrompt({ scene, texts: { m1: 'x' }, targetIds: ['m1'], method: 'auto', instruction: '' });
    const p = presetPromptMessages(preset);
    const std = assembleMessages({ preset: p, taskText });
    assert.deepEqual(std.map((m) => m.role), ['system', 'system', 'user', 'system', 'assistant']);
    assert.match(std[2].content, /<revised id=/);
    assert.match(std[2].content, /<msg id="1"/);
    const last = assembleMessages({ preset: p, taskText, layout: LAYOUT_TASK_LAST });
    assert.equal(last.at(-1).role, 'user');
    assert.equal(last.length, 5);
    assert.equal(assembleMessages({ taskText: 'T' }).length, 1);
    assert.equal(presetPromptMessages(null).before.length, 0);
});

test('response length is never capped by SceneVault', () => {
    assert.equal(pickResponseLength(0), null);
    assert.equal(pickResponseLength(65500), 65500);
});
