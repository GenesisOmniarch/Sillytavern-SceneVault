import test from 'node:test';
import assert from 'node:assert/strict';
import { createSceneFromChat, SceneSession } from '../src/model.js';
import { SceneStore } from '../src/storage.js';
import { formatScene, buildBackup, readBackup, importBackup } from '../src/exporter.js';

class MemoryBackend {
    constructor() { this.name = 'memory'; this.files = new Map(); this.fail = false; }
    async read(n) { return this.files.has(n) ? JSON.parse(this.files.get(n)) : null; }
    async write(n, v) { if (this.fail) throw new Error('disk full'); this.files.set(n, JSON.stringify(v)); }
    async remove(n) { this.files.delete(n); }
}

const chat = [
    { name: '太郎', is_user: true, mes: 'おはよう' },
    { name: '花子', is_user: false, mes: 'おはようございます。' },
    { name: '太郎', is_user: true, mes: '関係ない' },
    { name: '花子', is_user: false, mes: '今日はいい天気ですね。' },
];

async function setup() {
    const backend = new MemoryBackend();
    const store = new SceneStore(backend);
    await store.init();
    const snapshot = JSON.stringify(chat);
    const { scene, texts } = createSceneFromChat({ chat, indices: [3, 0, 1], title: 'T', tags: ['a'], source: { characterName: '花子' } });
    assert.equal(JSON.stringify(chat), snapshot, 'chat must not be modified');
    await store.putVersionTexts(scene.id, scene.headVersionId, texts);
    await store.saveScene(scene, { immediateIndex: true });
    return { backend, store, scene };
}

test('scene keeps original order and message boundaries', async () => {
    const { scene } = await setup();
    assert.deepEqual(scene.messages.map((m) => m.sourceIndex), [0, 1, 3]);
    assert.deepEqual(scene.messages.map((m) => m.role), ['user', 'assistant', 'assistant']);
    assert.equal(scene.draft.texts.m3, '今日はいい天気ですね。');
});

test('versions: manual, restore and hunk restore keep full history', async () => {
    const { store, scene, backend } = await setup();
    const s = await new SceneSession(store, scene).load();
    s.setDraftText('m2', 'おはよう！');
    assert.ok(s.isDirty());
    const v2 = await s.commitManual();
    assert.equal(v2.type, 'manual');
    assert.equal(v2.number, 2);
    const v3 = await s.restoreVersion(scene.versions[0].id);
    assert.equal(v3.type, 'restore');
    assert.equal(s.draft.m2, 'おはようございます。');
    assert.equal(scene.versions.length, 3);
    const v4 = await s.restoreHunk('m3', '今日は晴れ', { note: 'x' });
    assert.equal(v4.type, 'hunk');
    assert.equal(scene.versions.length, 4);
    assert.equal(await (await store.getVersionTexts(scene.id, v2.id)).m2, 'おはよう！');

    // persisted state survives a "restart"
    await store.idle();
    const store2 = new SceneStore(backend);
    await store2.init();
    assert.equal(store2.listScenes().length, 1);
    const again = await store2.getScene(scene.id);
    assert.equal(again.versions.length, 4);
    assert.equal(again.draft.texts.m3, '今日は晴れ');
});

test('failed save rolls back the in-memory version', async () => {
    const { store, scene, backend } = await setup();
    const s = await new SceneSession(store, scene).load();
    backend.fail = true;
    await assert.rejects(s.addVersion({ ...s.draft, m1: 'x' }, { type: 'ai' }));
    assert.equal(scene.versions.length, 1);
    assert.equal(s.draft.m1, 'おはよう');
});

test('continuing the head version updates it in place, no new version', async () => {
    const { store, scene, backend } = await setup();
    const s = await new SceneSession(store, scene).load();
    const v2 = await s.addVersion({ ...s.draft, m1: 'やあ' }, { type: 'ai', changes: [{ messageId: 'm1' }], stats: { complete: false }, resume: { sourceVersionId: scene.versions[0].id } });
    const updated = await s.updateHeadVersion({ ...s.draft, m2: 'こんにちは' }, { changes: [{ messageId: 'm1' }, { messageId: 'm2' }], stats: { complete: true }, resume: undefined });
    assert.equal(updated.id, v2.id);
    assert.equal(scene.versions.length, 2);
    assert.equal(scene.headVersionId, v2.id);
    assert.equal(v2.stats.complete, true);
    assert.ok(!('resume' in v2));
    assert.equal((await store.getVersionTexts(scene.id, v2.id)).m2, 'こんにちは');
    assert.equal(s.headTexts.m2, 'こんにちは');
    assert.ok(!s.isDirty());

    // A failed save puts everything back.
    backend.fail = true;
    await assert.rejects(s.updateHeadVersion({ ...s.draft, m3: 'x' }, { stats: { complete: false } }));
    assert.equal(v2.stats.complete, true);
    assert.equal(s.headTexts.m3, '今日はいい天気ですね。');
});

test('export formats contain only text', async () => {
    const { scene } = await setup();
    const txt = formatScene(scene, scene.draft.texts, { format: 'txt', includeNames: true, includeTitle: true });
    assert.match(txt, /^T\n\n【太郎】\nおはよう\n\n【花子】\nおはようございます。/);
    const md = formatScene(scene, scene.draft.texts, { format: 'md', includeNames: false, includeTitle: true, separator: 'line' });
    assert.match(md, /^# T\n\nおはよう\n\n---\n\nおはようございます。/);
});

test('backup round-trip with history and copy on conflict', async () => {
    const { store, scene } = await setup();
    const s = await new SceneSession(store, scene).load();
    s.setDraftText('m1', 'やあ');
    await s.commitManual();
    const { backup } = await buildBackup(store, [scene.id]);
    const entries = readBackup(JSON.parse(JSON.stringify(backup)));

    const other = new SceneStore(new MemoryBackend());
    await other.init();
    const r1 = await importBackup(other, entries);
    assert.equal(r1.imported, 1);
    const imported = await other.getScene(scene.id);
    assert.equal(imported.versions.length, 2);
    assert.equal((await other.getVersionTexts(scene.id, imported.versions[0].id)).m1, 'おはよう');

    const r2 = await importBackup(other, entries);
    assert.equal(r2.skipped, 1);
    entries[0].scene.updatedAt += 1;
    const r3 = await importBackup(other, entries);
    assert.equal(r3.copies, 1);
    assert.equal(other.listScenes().length, 2);
    assert.throws(() => readBackup({ foo: 1 }));
});
