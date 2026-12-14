import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreRegexed, mapRawRange } from '../src/regex.js';

const strip = (s) => s.replace(/<status>[\s\S]*?<\/status>\n?/g, '');

test('unchanged AI output gives back the raw text exactly', () => {
    const raw = '彼女は笑った。\n<status>HP 10</status>\n「行こう」と言った。';
    const r = restoreRegexed(raw, strip(raw), strip(raw));
    assert.equal(r.text, raw);
    assert.deepEqual(r.lost, []);
});

test('removed blocks are put back around the refined text', () => {
    const raw = '<status>day 1</status>\n彼女は笑った。\n<status>HP 10</status>\n「行こう」と言った。\n<status>end</status>\n';
    const sent = strip(raw);
    const out = sent.replace('笑った', 'ふわりと微笑んだ').replace('言った', '静かに告げた');
    const r = restoreRegexed(raw, sent, out);
    assert.equal(r.text, '<status>day 1</status>\n彼女はふわりと微笑んだ。\n<status>HP 10</status>\n「行こう」と静かに告げた。\n<status>end</status>\n');
    assert.equal(r.restored, 3);
});

test('replaced placeholders are swapped back when the AI kept them', () => {
    const raw = '雨が降る。<img src="a.png">彼は傘を差した。';
    const sent = raw.replace(/<img[^>]*>/g, '[画像]');
    const out = sent.replace('雨が降る', '冷たい雨が降る');
    assert.equal(restoreRegexed(raw, sent, out).text, '冷たい雨が降る。<img src="a.png">彼は傘を差した。');
    const changed = sent.replace('[画像]', '');
    const r = restoreRegexed(raw, sent, changed);
    assert.deepEqual(r.lost, ['<img src="a.png">']);
});

test('no regex change: output is used as is', () => {
    assert.equal(restoreRegexed('abc', 'abc', 'xyz').text, 'xyz');
});

test('a block at the end stays at the end when the AI appends text', () => {
    const raw = '森へ行こう。\n<status>HP</status>';
    const sent = strip(raw);
    const r = restoreRegexed(raw, sent, `${sent}風が吹いた。\n`);
    assert.equal(r.text, '森へ行こう。\n風が吹いた。\n<status>HP</status>');
    const head = '<status>day</status>\n本文。';
    assert.equal(restoreRegexed(head, strip(head), `前置き。${strip(head)}`).text, '<status>day</status>\n前置き。本文。');
});

test('a range of the raw text maps onto the text as sent', () => {
    const raw = '一段落目。\n<status>HP 10</status>\n二段落目。\n三段落目。';
    const sent = strip(raw);
    const start = raw.indexOf('二');
    const end = raw.indexOf('三');
    const [a, b] = mapRawRange(raw, sent, start, end);
    assert.equal(sent.slice(a, b), '二段落目。\n');
    assert.deepEqual(mapRawRange(raw, raw, 3, 7), [3, 7]);
    assert.deepEqual(mapRawRange(raw, sent, end, raw.length), [sent.indexOf('三'), sent.length]);
});
