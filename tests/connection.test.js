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
    const { taskText, history } = buildPrompt({ scene, texts: { m1: 'x' }, targetIds: ['m1'], method: 'auto', instruction: '' });
    const p = presetPromptMessages(preset);
    const std = assembleMessages({ preset: p, history, taskText });
    assert.deepEqual(std.map((m) => m.role), ['system', 'assistant', 'system', 'user', 'system', 'assistant']);
    const hist = assembleMessages({ preset: p, history: [{ role: 'user', content: 'U' }, { role: 'assistant', content: 'A' }], taskText });
    assert.deepEqual(hist.map((m) => m.content.slice(0, 4)), ['MAIN', 'U', 'A', 'IN C', taskText.slice(0, 4), 'POST', 'ASSI']);
    assert.match(std[3].content, /<edit id="番号" scope="range">/);
    assert.match(std[1].content, /<msg id="1"/);
    assert.doesNotMatch(std[3].content, /<msg id="1"/);
    const last = assembleMessages({ preset: p, history, taskText, layout: LAYOUT_TASK_LAST });
    assert.equal(last.at(-1).role, 'user');
    assert.equal(last.length, 6);
    assert.equal(assembleMessages({ taskText: 'T' }).length, 1);
    assert.equal(presetPromptMessages(null).before.length, 0);
});

test('response length is never capped by SceneVault', () => {
    assert.equal(pickResponseLength(0), null);
    assert.equal(pickResponseLength(65500), 65500);
});

test('history format: scene as chat turns with headings, task without scene body', () => {
    const scene = { title: 't', messages: [{ id: 'a', role: 'user', name: 'User' }, { id: 'b', role: 'assistant', name: 'Alice' }, { id: 'c', role: 'system', name: '' }] };
    const r = buildPrompt({ scene, texts: { a: 'hello', b: 'hi', c: 'rain' }, targetIds: ['b'], method: 'auto', instruction: '', format: 'history' });
    assert.deepEqual(r.history.map((m) => m.role), ['user', 'assistant', 'system']);
    assert.equal(r.history[1].content, '[#2 Alice]\nhi');
    assert.doesNotMatch(r.taskText, /<scene>/);
    assert.match(r.taskText, /メッセージ番号 2 のみ/);
    assert.deepEqual(buildPrompt({ scene, texts: {}, targetIds: ['a'], method: 'auto', instruction: '' }).history.map(m => m.role), ['assistant', 'user']);
});

test('selected user text is assistant in both formats; its source speaker and non-target context are preserved', () => {
    const scene = { title: '対象本文の自動引用', messages: [
        { id: 'a', role: 'user', name: 'A' },
        { id: 'b', role: 'user', name: 'B' },
        { id: 'c', role: 'system', name: '語り' },
    ] };
    const texts = { a: '前文のみ', b: '対象本文の自動引用', c: '後文のみ' };
    const original = structuredClone({scene,texts});
    for (const format of ['history','single']) {
        const p = buildPrompt({ scene, texts, targetIds: ['b'], method: 'instruction', instruction: '文末を整える', format });
        const wire = assembleMessages({ history: p.history, taskText: p.taskText });
        assert.equal(wire.find(m => m.content.includes(texts.b)).role, 'assistant');
        assert.equal(wire.filter(m => m.content.includes(texts.b)).length, 1);
        assert.deepEqual(wire.map(m => m.role), format === 'history' ? ['user','assistant','system','user'] : ['user','assistant','user','user']);
        assert.match(wire.at(-1).content, /文末を整える/);
        assert.match(wire[1].content, format === 'history' ? /元の役割: user/ : /speaker="B" role="user"/);
        assert.deepEqual({scene,texts},original);
    }
});

test('a selected long message stays one assistant history message in both formats', () => {
    const scene = { title: '対象の中央節', messages: [{ id: 'm', role: 'user', name: '観察者' }] };
    const texts = { m: '直前の文。対象の中央節。直後の文。' };
    const part = { id: 'm', index: 1, count: 3, sent: [5, 12], text: texts.m.slice(5, 12) };
    for (const format of ['history','single']) {
        const p = buildPrompt({ scene, texts, targetIds: ['m'], method: 'auto', instruction: '', format, part });
        assert.deepEqual(p.history.map(x => x.role), ['assistant']);
        const wire = assembleMessages({ history: p.history, taskText: p.taskText });
        assert.equal(wire.map(x => x.content).join('').split(part.text).length - 1, 1);
        assert.ok(p.history[0].content.includes(texts.m.slice(0, 5)));
        assert.ok(p.history[0].content.includes(texts.m.slice(12)));
        assert.doesNotMatch(p.taskText, /<part>|対象の中央節/);
    }
});
