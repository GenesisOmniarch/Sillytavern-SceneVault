/**
 * SceneVault — export dialog (TXT / Markdown, any version).
 */

import { h, icon, openDialog, segmented, toast } from './dom.js';
import { formatScene, DEFAULT_EXPORT_OPTIONS } from '../exporter.js';
import { versionLabel } from '../model.js';
import { copyText, downloadText, formatDate, safeFileName } from '../util.js';

/**
 * @param {object} p
 * @param {import('../storage.js').SceneStore} p.store
 * @param {any} p.scene
 * @param {string} [p.versionId]        'draft' or a version id
 * @param {object} p.settings           persisted export preferences
 * @param {(prefs: object) => void} p.savePrefs
 */
export function openExportDialog({ store, scene, versionId = 'draft', settings, savePrefs }) {
    const opts = { ...DEFAULT_EXPORT_OPTIONS, ...(settings ?? {}) };
    let current = versionId;

    const versionSelect = h('select.sv-select', { 'aria-label': '書き出すバージョン' },
        h('option', { value: 'draft' }, '現在の本文（最新）'),
        [...scene.versions].reverse().map((v) => h('option', { value: v.id }, `${versionLabel(v)} — ${formatDate(v.createdAt)}`)),
    );
    versionSelect.value = current;

    const preview = h('textarea.sv-input.sv-textarea.sv-export__preview', { readonly: true, spellcheck: false, 'aria-label': 'プレビュー' });
    const info = h('div.sv-export__info');

    const check = (key, label) => {
        const input = h('input', { type: 'checkbox', checked: Boolean(opts[key]) });
        input.addEventListener('change', () => {
            opts[key] = input.checked;
            refresh();
        });
        return h('label.sv-check', null, input, h('span.sv-check__box', null, icon('fa-check')), h('span', null, label));
    };

    let text = '';
    const refresh = async () => {
        try {
            const texts = current === 'draft' ? scene.draft.texts : await store.getVersionTexts(scene.id, current);
            const v = scene.versions.find((x) => x.id === current);
            text = formatScene(scene, texts, { ...opts, versionLabel: v ? versionLabel(v) : '最新' });
            preview.value = text;
            info.textContent = `${text.length.toLocaleString()} 文字 · ${scene.messages.length} メッセージ`;
        } catch (err) {
            preview.value = '';
            info.textContent = `読み込みに失敗しました: ${err.message}`;
        }
    };
    versionSelect.addEventListener('change', () => {
        current = versionSelect.value;
        refresh();
    });

    const fileName = () => {
        const v = scene.versions.find((x) => x.id === current);
        const suffix = v ? `_v${v.number}` : '';
        return `${safeFileName(scene.title)}${suffix}.${opts.format === 'md' ? 'md' : 'txt'}`;
    };

    const body = h('div.sv-export', null,
        h('div.sv-export__controls', null,
            h('label.sv-field', null, h('span.sv-field__label', null, 'バージョン'), versionSelect),
            h('div.sv-field', null, h('span.sv-field__label', null, '形式'),
                segmented([
                    { value: 'txt', label: 'テキスト (.txt)', icon: 'fa-file-lines' },
                    { value: 'md', label: 'Markdown (.md)', icon: 'fa-file-code' },
                ], opts.format, (v) => {
                    opts.format = v;
                    refresh();
                })),
            h('div.sv-field', null, h('span.sv-field__label', null, 'オプション'),
                h('div.sv-checks', null,
                    check('includeTitle', 'タイトル'),
                    check('includeNames', '話者名'),
                    check('includeMeta', '情報（キャラクター・版）'),
                ),
            ),
            h('div.sv-field', null, h('span.sv-field__label', null, 'メッセージの区切り'),
                segmented([
                    { value: 'blank', label: '空行' },
                    { value: 'line', label: '区切り線' },
                ], opts.separator, (v) => {
                    opts.separator = v;
                    refresh();
                }, { size: 'sm' })),
            h('p.sv-muted.sv-small', null, '差分表示や変更理由は含まれません。編集履歴ごと保存するにはライブラリの「バックアップ」を使用してください。'),
        ),
        h('div.sv-export__right', null, preview, info),
    );

    const persist = () => savePrefs?.({ format: opts.format, includeTitle: opts.includeTitle, includeNames: opts.includeNames, includeMeta: opts.includeMeta, separator: opts.separator });

    openDialog({
        title: `書き出し — ${scene.title}`,
        body,
        width: 'min(960px, 96vw)',
        className: 'sv-dialog--wide',
        actions: [
            {
                label: 'コピー', icon: 'fa-copy', onClick: async () => {
                    persist();
                    const ok = await copyText(text);
                    toast(ok ? 'success' : 'error', ok ? 'クリップボードにコピーしました。' : 'コピーできませんでした。');
                },
            },
            {
                label: 'ダウンロード', icon: 'fa-download', variant: 'primary', onClick: (close) => {
                    persist();
                    downloadText(fileName(), text, opts.format === 'md' ? 'text/markdown' : 'text/plain');
                    toast('success', `${fileName()} を書き出しました。`);
                    close(true);
                },
            },
        ],
    });
    refresh();
}
