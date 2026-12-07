import test from 'node:test';
import assert from 'node:assert/strict';
import { computeHunks, reconstruct, revertHunk, tokenize } from '../src/diff.js';

test('tokenize keeps latin words and splits CJK per character', () => {
    assert.deepEqual(tokenize('Hello 世界'), ['Hello', ' ', '世', '界']);
});

test('detects replace / insert / delete hunks', () => {
    const r = computeHunks('The cat sat on the mat.', 'The dog sat on the red mat.');
    assert.deepEqual(r.hunks.map((h) => [h.kind, h.del.trim(), h.ins.trim()]), [['replace', 'cat', 'dog'], ['insert', '', 'red']]);
    const d = computeHunks('こんにちは。\n今日はいい天気ですね。\nさようなら。', 'こんにちは。\nさようなら。');
    assert.equal(d.hunks.length, 1);
    assert.equal(d.hunks[0].kind, 'delete');
});

test('edits are aligned to sentence boundaries', () => {
    const r = computeHunks('歩き出した。とても穏やかな午後だった。', '歩き出した。胸の奥から穏やかな午後だった。 風が窓を揺らした。');
    assert.deepEqual(r.hunks.map((h) => [h.kind, h.del, h.ins]), [['replace', 'とても', '胸の奥から'], ['insert', '', ' 風が窓を揺らした。']]);
});

test('identical texts have no hunks', () => {
    assert.equal(computeHunks('同じ文章', '同じ文章').hunks.length, 0);
    assert.equal(computeHunks('', '').hunks.length, 0);
});

test('hunk models always reconstruct both sides (fuzz)', () => {
    const alpha = 'あいうえおかきくけこ漢字 abc.\n「」';
    const rnd = () => Array.from({ length: (Math.random() * 60) | 0 }, () => alpha[(Math.random() * alpha.length) | 0]).join('');
    for (let i = 0; i < 1500; i++) {
        const a = rnd();
        const b = rnd();
        const m = computeHunks(a, b);
        assert.equal(reconstruct(m, 'old'), a);
        assert.equal(reconstruct(m, 'new'), b);
        // reverting every hunk one by one ends at the old text
        let model = m;
        let text = b;
        while (model.hunks.length) {
            text = revertHunk(model, 0);
            model = computeHunks(a, text);
        }
        assert.equal(text, a);
    }
});

test('revertHunk only touches the chosen range', () => {
    const a = '彼女は静かに窓の外を見つめていた。雨が降っている。';
    const b = '彼女はぼんやりと窓の外を眺めていた。冷たい雨が降り続いている。';
    const m = computeHunks(a, b);
    assert.ok(m.hunks.length >= 2);
    const r = revertHunk(m, 0);
    assert.ok(r.startsWith('彼女は静かに'));
    assert.ok(r.endsWith(b.slice(m.hunks[0].newEnd)));
});
