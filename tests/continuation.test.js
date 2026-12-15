import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorView } from '../src/ui/editor.js';
import { callModel, replanRemaining } from '../src/ai.js';
import { EditApplier, EditStream } from '../src/edits.js';

const scene = { messages: [{ id: 'a', name: '秋津', role: 'user' }, { id: 'b', name: '凛', role: 'user' }] };
const raw = { a: '外を見た。', b: '扉が開く。\n「待って」と凛が呼んだ。\n扉が閉じる。' };
const from = raw.b.indexOf('「'), to = raw.b.indexOf('扉が閉じる。');
const part = { id: 'b', start: from, end: to, index: 1, count: 2 };
const block = (num, text) => `<edit id="${num}"><before>「待って」と凛が呼んだ。</before><after>${text}</after></edit>`;

test('editor request and retry reach the Chat Completion transport without an extra source copy', async t => {
    let outgoing;
    const ctx = {
        mainApi: 'openai', onlineStatus: 'online', chatCompletionSettings: { chat_completion_source: 'makersuite' },
        getChatCompletionModel: () => 'test',
        ChatCompletionService: {
            presetToGeneratePayload: async (_p, _o, payload) => ({ ...payload, chat_completion_source: 'makersuite' }),
            sendRequest: async payload => { outgoing = payload.messages; return block(2, '凛が振り返った。') + '<done/>'; },
        },
    };
    globalThis.SillyTavern = { getContext: () => ctx };
    t.after(() => { delete globalThis.SillyTavern; });
    for (const format of ['history', 'single']) {
        const editor = Object.create(EditorView.prototype);
        editor.session = { scene };
        editor.settings = { applyRegex: false, stream: 'off', sceneFormat: format };
        editor.activeProfileId = () => null;
        const req = await editor.buildRequest({ targetIds: ['b'], instruction: '', baseTexts: raw, method: 'auto', part });
        const run = new EditApplier({ scene, rawTexts: raw, sentTexts: req.promptTexts, targetIds: ['b'], ranges: { b: req.part.sent } });
        const rawAnswer = await callModel(req);
        const needle = raw.b.slice(from, to);
        assert.equal(outgoing.map(m => m.content).join('').split(needle).length - 1, 1);
        assert.equal(outgoing.find(m => m.content.includes(needle)).role, 'assistant');
        assert.doesNotMatch(outgoing.at(-1).content, /<part>|推敲|校正|書き直|抜き出/);
        assert.match(outgoing.at(-1).content, /書き上げる/);
        assert.match(outgoing.at(-1).content, /<before>.*一字一句そのまま/);
        assert.match(outgoing.at(-1).content, /1〜2文/);
        new EditStream(run).feed(rawAnswer, { final: true });
        assert.equal(run.build('b').text, '扉が開く。\n凛が振り返った。\n扉が閉じる。');
        await callModel({ ...req, messages: [...req.messages, ...editor.resumePrompt(run)] });
        assert.equal(outgoing.map(m => m.content).join('').split(needle).length - 1, 1);
        assert.match(outgoing.at(-1).content, /反映済みの位置.*#2:/);
        assert.doesNotMatch(outgoing.at(-1).content, /待って|振り返った/);
    }
});

test('changing the batch size does not regenerate completed ranges or drop out-of-order work', () => {
    const settings = { batches: [['a', 'b']], parts: [null], batchIndex: 0, hasEdits: true, head: raw, draft: { a: raw.a, b: '駆け出した。' }, budget: 0 };
    assert.deepEqual(replanRemaining({ ...settings, completedIds: new Set(['b']) }).batches, [['a']]);
    assert.deepEqual(replanRemaining({ ...settings, batches: [['b']], parts: [part], completedIds: new Set(['b']) }).batches, []);
});
