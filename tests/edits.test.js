import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEdits, parseOpenEdit, serializeEdits, EditApplier, EditStream, visibleText, explainNoEdits } from '../src/edits.js';

const scene = { messages: [{ id: 'a', role: 'user', name: 'U' }, { id: 'b', role: 'assistant', name: 'C' }, { id: 'c', role: 'assistant', name: 'C' }] };
const texts = { a: 'こんにちは。元気？', b: '彼女は笑った。\n「行こう」と言った。\n彼女は笑った。', c: 'The cat sat on the mat.' };
const edit = (num, before, after, reason = 'r') => `<edit id="${num}">\n<before>${before}</before>\n<after>${after}</after>\n<reason>${reason}</reason>\n</edit>\n`;

test('parses complete blocks, done and partial state', () => {
    const raw = `${edit(2, '笑った', '微笑んだ', '柔らかく')}${edit(3, 'sat', 'lay')}<edit id="2">\n<before>言っ`;
    const r = parseEdits(raw);
    assert.equal(r.edits.length, 2);
    assert.deepEqual(r.edits[0], { num: 2, before: '笑った', after: '微笑んだ', reason: '柔らかく' });
    assert.equal(r.partial, true);
    assert.equal(r.done, false);
    const r2 = parseEdits(`${edit(2, 'a', 'b')}<done/>`);
    assert.equal(r2.done, true);
    assert.equal(r2.partial, false);
});

test('reasoning blocks are ignored, an unclosed one hides the rest', () => {
    assert.equal(parseEdits(`<think>${edit(2, 'x', 'y')}</think>${edit(3, 'sat', 'lay')}`).edits.length, 1);
    assert.equal(visibleText(`${edit(3, 'sat', 'lay')}<think>still ${edit(2, 'x', 'y')}`).includes('<edit id="2"'), false);
});

test('empty after / self-closing after means delete; heading lines are stripped', () => {
    const r = parseEdits('<edit id="2"><before>[#2 C]\n「行こう」と言った。\n</before><after/><reason>冗長</reason></edit>');
    assert.equal(r.edits[0].before, '「行こう」と言った。');
    assert.equal(r.edits[0].after, '');
});

test('applies replacements, insertions and deletions in order', () => {
    const ap = new EditApplier({ scene, rawTexts: texts, targetIds: ['a', 'b', 'c'] });
    for (const e of parseEdits(edit(2, '彼女は笑った。', '彼女はふわりと笑った。') + edit(2, '「行こう」と言った。\n', '') + edit(2, '彼女は笑った。', '彼女はまた笑った。') + edit(3, 'sat on', 'lay on')).edits) ap.add(e);
    const { texts: out } = ap.texts();
    assert.equal(out.b, '彼女はふわりと笑った。\n彼女はまた笑った。');
    assert.equal(out.c, 'The cat lay on the mat.');
    assert.equal(out.a, texts.a);
    assert.equal(ap.accepted.length, 4);
});

test('repeated before text picks the next occurrence after the previous edit', () => {
    const ap = new EditApplier({ scene, rawTexts: texts, targetIds: ['b'] });
    ap.add({ num: 2, before: '「行こう」と言った。', after: '「行こう」と告げた。', reason: '' });
    ap.add({ num: 2, before: '彼女は笑った。', after: '彼女は泣いた。', reason: '' });
    assert.equal(ap.texts().texts.b, '彼女は笑った。\n「行こう」と告げた。\n彼女は泣いた。');
});

test('insertion: the anchor is kept and only the added text is inserted', () => {
    const ap = new EditApplier({ scene, rawTexts: texts, targetIds: ['a'] });
    assert.equal(ap.add({ num: 1, before: 'こんにちは。', after: 'こんにちは。久しぶり。', reason: '' }).ok, true);
    assert.equal(ap.texts().texts.a, 'こんにちは。久しぶり。元気？');
});

test('tolerates differences in spaces, line breaks and width', () => {
    const ap = new EditApplier({ scene, rawTexts: texts, targetIds: ['b', 'c'] });
    assert.equal(ap.add({ num: 2, before: '笑った。「行こう」', after: '笑った。「行こうよ」', reason: '' }).ok, true);
    assert.equal(ap.add({ num: 3, before: 'ＴＨＥ  CAT', after: 'A cat', reason: '' }).ok, true);
    const out = ap.texts().texts;
    assert.equal(out.b, '彼女は笑った。\n「行こうよ」と言った。\n彼女は笑った。');
    assert.equal(out.c, 'A cat sat on the mat.');
});

test('rejects edits outside the targets, unknown text and overlaps, with warnings', () => {
    const ap = new EditApplier({ scene, rawTexts: texts, targetIds: ['b'] });
    assert.equal(ap.add({ num: 1, before: 'こんにちは', after: 'やあ', reason: '' }).ok, false);
    assert.equal(ap.add({ num: 2, before: '存在しない文', after: 'x', reason: '' }).ok, false);
    assert.equal(ap.add({ num: 9, before: 'a', after: 'b', reason: '' }).ok, false);
    assert.equal(ap.add({ num: 2, before: '「行こう」と言った。', after: '「行くぞ」と言った。', reason: '' }).ok, true);
    assert.equal(ap.add({ num: 2, before: '「行こう」', after: '「来い」', reason: '' }).ok, false);
    assert.equal(ap.warnings.length, 4);
    const out = ap.texts().texts;
    assert.equal(out.a, texts.a);
    assert.equal(out.b, '彼女は笑った。\n「行くぞ」と言った。\n彼女は笑った。');
});

test('an edit repeated after a resume is ignored silently', () => {
    const ap = new EditApplier({ scene, rawTexts: texts, targetIds: ['c'] });
    ap.add({ num: 3, before: 'sat', after: 'lay', reason: '' });
    assert.equal(ap.add({ num: 3, before: 'sat', after: 'lay', reason: '' }).ok, false);
    assert.equal(ap.warnings.length, 0);
    assert.equal(ap.texts().texts.c, 'The cat lay on the mat.');
});

test('regex-hidden parts are restored around the edited text', () => {
    const raw = { ...texts, b: '<st>HP</st>\n彼女は笑った。\n<st>MP</st>\n「行こう」と言った。' };
    const sent = { ...raw, b: '彼女は笑った。\n「行こう」と言った。' };
    const ap = new EditApplier({ scene, rawTexts: raw, sentTexts: sent, targetIds: ['b'] });
    ap.add({ num: 2, before: '笑った', after: '微笑んだ', reason: '' });
    ap.add({ num: 2, before: '言った', after: '告げた', reason: '' });
    assert.equal(ap.texts().texts.b, '<st>HP</st>\n彼女は微笑んだ。\n<st>MP</st>\n「行こう」と告げた。');
});

test('streamed text applies each block once, when it is complete', () => {
    const ap = new EditApplier({ scene, rawTexts: texts, targetIds: ['b', 'c'] });
    const es = new EditStream(ap);
    const full = `${edit(2, '言った', '告げた')}${edit(3, 'mat', 'rug')}<done/>`;
    const seen = [];
    for (let i = 1; i <= full.length; i += 7) seen.push(...es.feed(full.slice(0, i)));
    seen.push(...es.feed(full));
    assert.deepEqual(seen, ['b', 'c']);
    assert.equal(es.done, true);
    assert.equal(ap.accepted.length, 2);
});

test('serialized edits parse back to the same edits (resume)', () => {
    const edits = parseEdits(edit(2, '言った', '告げた', '強調') + edit(3, 'mat', '', '削除')).edits;
    // Numbers are not written back: <before> locates an edit.
    const strip = (list) => list.map(({ before, after, reason }) => ({ before, after, reason }));
    assert.deepEqual(strip(parseEdits(serializeEdits(edits)).edits), strip(edits));
});

test('the edit being written is previewed without being accepted', () => {
    const ap = new EditApplier({ scene, rawTexts: texts, targetIds: ['b', 'c'] });
    const es = new EditStream(ap);
    es.feed('<edit id="2">\n<before>「行こう」と言った。</before>\n<after>「行こう」と静か');
    assert.deepEqual(es.tentative(), { messageId: 'b', text: '彼女は笑った。\n「行こう」と静か\n彼女は笑った。' });
    assert.equal(ap.accepted.length, 0);
    es.feed('<edit id="2">\n<before>「行こう」と言った。</before>\n<after>「行こう」と静かに告げた。</after>\n<reas');
    assert.equal(es.tentative().text, '彼女は笑った。\n「行こう」と静かに告げた。\n彼女は笑った。');
    es.feed('<edit id="2">\n<before>「行こう」と言った。</before>\n<after>「行こう」と静かに告げた。</after>\n<reason>r</reason>\n</edit>\n<edit id="3"><before>mat</bef');
    assert.equal(es.tentative(), null);
    assert.equal(ap.accepted.length, 1);
    assert.equal(parseOpenEdit('<edit id="3"><before>x</before><after>y</aft').after, 'y');
});

test('lenient: blocks without </edit> are accepted when the next block starts or the reason closes', () => {
    const raw = '<edit id="1">\n<before>a</before>\n<after>b</after>\n<reason>r1</reason>\n'
        + '<edit id="2">\n<before>c</before>\n<after>d</after>\n<reason>r2</reason>\n<done/>';
    const r = parseEdits(raw);
    assert.equal(r.edits.length, 2);
    assert.deepEqual(r.edits.map((e) => [e.num, e.before, e.after, e.reason]), [[1, 'a', 'b', 'r1'], [2, 'c', 'd', 'r2']]);
    assert.equal(r.done, true);
});

test('lenient: closing tag with attributes, and after-only block at the end of a final reply', () => {
    const r = parseEdits('<edit id="3"><before>x</before><after>y</after></edit id="3">\n<edit id="4"><before>p</before><after>q</after>', { final: true });
    assert.equal(r.edits.length, 2);
    assert.equal(r.edits[1].after, 'q');
    // Not final: the last block may still get a reason.
    assert.equal(parseEdits('<edit id="4"><before>p</before><after>q</after>').edits.length, 0);
});

test('lenient: an unclosed <think> hiding the edits is unwrapped on the final parse', () => {
    const raw = '<think>plan\n<edit id="1"><before>a</before><after>b</after></edit><done/>';
    assert.equal(parseEdits(raw).edits.length, 0);
    assert.equal(parseEdits(raw, { final: true }).edits.length, 1);
});

test('explainNoEdits describes the reply', () => {
    assert.match(explainNoEdits(''), /空/);
    assert.match(explainNoEdits('普通の文章です'), /含まれていません/);
    assert.match(explainNoEdits('<edit id="1">foo</edit>'), /<before>/);
});

test('message numbers in any form: id="3-1", id="[#2 名前]", full-width, extra attributes, message=', () => {
    const raw = [
        '<edit id="2-1"><before>x</before><after>y</after></edit>',
        '<edit id="[#2 C]" note="a"><before>xx</before><after>y</after></edit>',
        '<edit id="２"><before>xxx</before><after>y</after></edit>',
        '<edit message="3" kind="replace"><before>x</before><after>y</after></edit>',
        '<edit id=#1><before>x</before><after>y</after></edit>',
    ].join('\n');
    assert.deepEqual(parseEdits(raw).edits.map((e) => e.num), [2, 2, 2, 3, 1]);
});

test('an edit without a usable number goes to the one target message holding <before>', () => {
    const rawTexts = { a: 'hello', b: '彼女は笑った。', c: '雨が降る。' };
    const ap = new EditApplier({ scene, rawTexts, targetIds: ['a', 'b', 'c'] });
    const es = new EditStream(ap);
    es.feed('<edit><before>雨が</before><after>冷たい雨が</after><reason>r</reason></edit>\n<edit id="1"><before>笑った</before><after>微笑んだ</after></edit><done/>');
    assert.equal(ap.accepted.length, 2);
    assert.deepEqual(ap.accepted.map((c) => c.messageId), ['c', 'b']);
    // The numbers are corrected for a resumed request.
    assert.deepEqual(ap.received.map((e) => e.num), [3, 2]);
    assert.equal(ap.build('c').text, '冷たい雨が降る。');
});

test('edits without numbers: located by <before>, in scene order when the text repeats', () => {
    const sc = { messages: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
    const rawTexts = { a: '彼女は笑った。', b: '雨だった。彼女は笑った。', c: '彼女は笑った。' };
    const ap = new EditApplier({ scene: sc, rawTexts, targetIds: ['a', 'b', 'c'] });
    const es = new EditStream(ap);
    es.feed('<edit><before>雨だった。</before><after>冷たい雨だった。</after></edit>'
        + '<edit><before>笑った</before><after>微笑んだ</after></edit>'
        + '<edit><before>笑った</before><after>笑みを浮かべた</after></edit><done/>');
    assert.deepEqual(ap.accepted.map((c) => c.messageId), ['b', 'b', 'c']);
    assert.equal(ap.build('a').text, '彼女は笑った。');
});

test('a continuation that repeats the edits it was sent does not count them again', () => {
    const sc = { messages: [{ id: 'a' }, { id: 'b' }] };
    const rawTexts = { a: 'AAA BBB', b: 'CCC' };
    const ap = new EditApplier({ scene: sc, rawTexts, targetIds: ['a', 'b'] });
    new EditStream(ap).feed('<edit><before>AAA</before><after>aaa</after></edit>');
    new EditStream(ap).feed('<edit><before>AAA</before><after>aaa</after></edit><edit><before>CCC</before><after>ccc</after></edit><done/>');
    assert.equal(ap.received.length, 2);
    assert.equal(ap.accepted.length, 2);
});

test('with a range, only edits inside it are applied', () => {
    const scene = { messages: [{ id: 'a' }] };
    const text = '一行目です。\n二行目です。\n三行目です。';
    const start = text.indexOf('二');
    const end = text.indexOf('三');
    const ap = new EditApplier({ scene, rawTexts: { a: text }, targetIds: ['a'], ranges: { a: [start, end] } });
    assert.equal(ap.add({ num: 1, before: '一行目です。', after: '一行目でした。', reason: '' }).ok, false);
    assert.match(ap.warnings.at(-1), /範囲の外/);
    assert.equal(ap.add({ num: 1, before: '二行目です。', after: '二行目でした。', reason: '' }).ok, true);
    assert.equal(ap.add({ num: 1, before: '三行目です。', after: '三行目でした。', reason: '' }).ok, false);
    assert.equal(ap.texts().texts.a, '一行目です。\n二行目でした。\n三行目です。');
});

test('with a range, a repeated sentence is taken from inside it', () => {
    const scene = { messages: [{ id: 'a' }] };
    const text = '同じ文。\n同じ文。';
    const ap = new EditApplier({ scene, rawTexts: { a: text }, targetIds: ['a'], ranges: { a: [5, text.length] } });
    assert.equal(ap.add({ num: 1, before: '同じ文。', after: '違う文。', reason: '' }).ok, true);
    assert.equal(ap.texts().texts.a, '同じ文。\n違う文。');
});

test('the text the AI writes goes through the output regex; the rest of the message does not', () => {
    const scene = { messages: [{ id: 'a' }] };
    const text = '彼は……と言った。\n彼女は…笑った。';
    const outputRegex = (id, t) => t.replace(/……/g, '…');
    const ap = new EditApplier({ scene, rawTexts: { a: text }, targetIds: ['a'], outputRegex });
    assert.equal(ap.add({ num: 1, before: '彼は……と言った。', after: '彼は……そう言った。', reason: '' }).ok, true);
    assert.equal(ap.texts().texts.a, '彼は…そう言った。\n彼女は…笑った。');
    assert.equal(ap.accepted[0].after, '彼は…そう言った。');
    // A continuation repeating the same edit is recognised as already applied.
    assert.equal(ap.add({ num: 1, before: '彼は……と言った。', after: '彼は……そう言った。', reason: '' }).repeated, true);
    // An edit the regex turns back into the original is not a change.
    assert.equal(ap.add({ num: 1, before: '彼女は…笑った。', after: '彼女は……笑った。', reason: '' }).ok, false);
    assert.equal(ap.texts().texts.a, '彼は…そう言った。\n彼女は…笑った。');
});

test('before-less wire edits are ignored in both formats; only trusted range records replay', () => {
    const a = new EditApplier({ scene, rawTexts: texts, targetIds: ['b', 'c'] });
    const stream = new EditStream(a);
    stream.feed('<edit id="2"><after>第一幕</after></edit><edit id="2" scope="range"><after>第二幕</after></edit><done/>');
    assert.equal(a.accepted.length, 0);
    assert.equal(a.build('b').text, texts.b);
    assert.equal(stream.done, true);
    a.add({ num: 2, before: null, after: '保存済み本文', reason: '', range: true, regexed: true }, { replay: true });
    assert.deepEqual([...a.completed], [2]);
    assert.equal(a.build('b').text, '保存済み本文');
    assert.equal(a.add({ num: 3, before: 'mat', after: 'floor' }).ok, true);
});

test('last duplicate wins in final order even when streamed one character at a time', () => {
    const raw = edit(2, '鐘', '鈴', '旧理由') + edit(2, '机', '台', '別箇所')
        + edit(2, '鐘', '鈴', '最終理由') + edit(3, '鐘', '鈴', '別メッセージ')
        + '<done/>' + edit(2, '鈴', '花', '終了後') + edit(1, '外', '中', '終了後');
    const expected = [['b', '別箇所'], ['b', '最終理由'], ['c', '別メッセージ']];
    for (const streaming of [false, true]) {
        const base = { a: '外', b: '鐘！ 机！ 鐘！', c: '鐘！' };
        const a = new EditApplier({ scene, rawTexts: base, targetIds: ['a', 'b', 'c'] });
        const stream = new EditStream(a);
        if (streaming) for (let i = 1; i <= raw.length; i++) stream.feed(raw.slice(0, i));
        stream.feed(raw, { final: true });
        assert.equal(stream.done, true);
        assert.deepEqual(a.accepted.map(e => [e.messageId, e.reason]), expected);
        assert.equal(a.received.length, 3);
        assert.deepEqual(a.texts().texts, { a: '外', b: '鐘！ 台！ 鈴！', c: '鈴！' });
        assert.equal(stream.tentative(), null);
    }
});

test('a duplicate replay cannot undo changes accepted during an earlier response', () => {
    const base = { ...texts, b: '秋の空。鈴の音。' };
    const a = new EditApplier({ scene, rawTexts: base, targetIds: ['b'] });
    new EditStream(a).feed(edit(2, '秋の空', '晴れた空', '確定') + '<done/>');
    const second = new EditStream(a);
    const body = edit(2, '鈴の音', '鐘の音', '仮');
    second.feed(body);
    second.feed(body + edit(2, '鈴の音', '鐘の音', '最終') + '<done/>');
    assert.equal(a.build('b').text, '晴れた空。鐘の音。');
    assert.deepEqual(a.accepted.map(e => e.reason), ['確定', '最終']);
});

test('done ignores all following blocks but not literal tags inside payloads or reasoning', () => {
    assert.deepEqual(parseEdits('<done/>' + edit(2, 'x', 'y')).edits, []);
    const r = parseEdits('<think><done/></think>' + edit(2, 'literal <done/>', 'a <done/> b', 'mentions <done/>')
        + '<done/><edit><before>after');
    assert.equal(r.done, true);
    assert.equal(r.partial, false);
    assert.equal(r.edits[0].before, 'literal <done/>');
    assert.equal(r.edits[0].after, 'a <done/> b');
    assert.equal(r.edits[0].reason, 'mentions <done/>');
    const omittedClose = parseEdits('<edit id="2"><before>鐘</before><after>鈴</after><done/>');
    assert.equal(omittedClose.done, true);
    assert.equal(omittedClose.edits.length, 1);
});

test('repeated quotes in split history change only the selected slice', () => {
    const line = '雨が降る。';
    const raw = { ...texts, b: line.repeat(3) };
    const a = new EditApplier({ scene, rawTexts: raw, targetIds: ['b'], ranges: { b: [line.length, 2 * line.length] } });
    new EditStream(a).feed(edit(2, line, '霧が出る。', '前') + edit(2, line, '霧が出る。', '後') + '<done/>');
    assert.equal(a.build('b').text, line + '霧が出る。' + line);
    assert.deepEqual(a.accepted.map(e => e.reason), ['後']);
});
