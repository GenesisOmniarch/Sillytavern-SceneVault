/**
 * SceneVault — application shell and scene library.
 */

import { h, icon, button, iconButton, toast, confirmDialog, promptDialog, openDialog, tagInput, openMenu, emptyState, stopKeyLeaks, closePopover } from './dom.js';
import { EditorView } from './editor.js';
import { openExportDialog } from './exportDialog.js';
import { buildBackup, readBackup, importBackup } from '../exporter.js';
import { SceneSession } from '../model.js';
import { downloadText, fileStamp, formatRelative, formatDate, parseTags, safeFileName } from '../util.js';

export class SceneVaultApp {
    /**
     * @param {{store: import('../storage.js').SceneStore, settings: any, saveSettings: () => void, startSelection: () => void, getTheme: () => string}} deps
     */
    constructor(deps) {
        this.deps = deps;
        this.store = deps.store;
        this.root = null;
        this.editor = null;
        this.libraryState = { query: '', tags: new Set(), sort: 'updated' };
        this.fullText = new Map();
        this.loadingBodies = false;
        this.store.onChange(() => {
            if (this.root && !this.editor) this.renderLibraryList();
        });
    }

    get isOpen() {
        return Boolean(this.root?.isConnected);
    }

    ensureRoot() {
        if (this.root?.isConnected) return this.root;
        this.root = h('div#sv-app.sv-app.sv-theme', { role: 'dialog', 'aria-label': 'SceneVault', tabindex: '-1' });
        this.root.classList.toggle('sv-light', this.deps.getTheme() === 'light');
        stopKeyLeaks(this.root);
        this.root.addEventListener('keydown', (e) => this.onKey(e));
        document.body.appendChild(this.root);
        document.body.classList.add('sv-app-open');
        requestAnimationFrame(() => this.root?.classList.add('is-open'));
        return this.root;
    }

    onKey(e) {
        if (this.editor) {
            this.editor.onKey(e);
            return;
        }
        if (e.key === 'Escape' && !document.querySelector('.sv-backdrop')) {
            e.preventDefault();
            this.close();
        }
        if ((e.key === '/' || (e.key === 'f' && (e.ctrlKey || e.metaKey))) && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName ?? '')) {
            e.preventDefault();
            this.searchInput?.focus();
        }
    }

    async openLibrary() {
        await this.closeEditor();
        this.ensureRoot();
        this.renderLibrary();
        this.root.focus({ preventScroll: true });
    }

    async openScene(sceneId) {
        this.ensureRoot();
        await this.closeEditor();
        const loading = h('div.sv-loading', null, h('div.sv-spinner'), '読み込み中…');
        this.root.replaceChildren(loading);
        try {
            const scene = await this.store.getScene(sceneId);
            if (!scene) throw new Error('シーンが見つかりません');
            const session = await new SceneSession(this.store, scene).load();
            const recovered = await session.commitManual('前回の編集（自動保存分）');
            this.editor = new EditorView(this, session);
            this.root.replaceChildren(this.editor.el);
            await this.editor.render();
            if (recovered) toast('info', `前回の未確定の編集を ${'v' + recovered.number} として履歴に保存しました。`);
            // A stored reply holding edits that were not applied (unreadable before): taken in automatically.
            if (session.pendingRun) await this.editor.autoRecover();
            if (session.pendingRun) toast('warning', '前回の推敲が途中で止まっています。パネルに表示される操作（再開・取り込み直し・確定・取り消し）から選んでください。', { title: '途中の推敲があります' });
        } catch (err) {
            console.error('[SceneVault] open failed', err);
            toast('error', `シーンを開けませんでした: ${err.message}`);
            this.editor = null;
            this.renderLibrary();
        }
    }

    async closeEditor() {
        if (!this.editor) return true;
        const ok = await this.editor.dispose();
        if (!ok) return false;
        this.editor = null;
        return true;
    }

    async close() {
        if (!(await this.closeEditor())) return;
        closePopover();
        if (!this.root) return;
        const el = this.root;
        el.classList.remove('is-open');
        document.body.classList.remove('sv-app-open');
        setTimeout(() => el.remove(), 180);
        this.root = null;
        this.store.idle().catch(() => { });
    }

    async backToLibrary() {
        if (!(await this.closeEditor())) return;
        this.renderLibrary();
    }

    /* -------------------------------------------------------------------- */
    /* Library                                                               */
    /* -------------------------------------------------------------------- */

    renderLibrary() {
        const st = this.libraryState;
        this.searchInput = h('input.sv-input.sv-search__input', {
            type: 'search', placeholder: 'タイトル・タグ・キャラクター・本文を検索', value: st.query, 'aria-label': 'シーンを検索',
        });
        this.searchInput.addEventListener('input', () => {
            st.query = this.searchInput.value;
            if (st.query.trim()) this.loadBodies();
            this.renderLibraryList();
        });
        const sortSelect = h('select.sv-select.sv-select--sm', { 'aria-label': '並び順' },
            h('option', { value: 'updated' }, '更新が新しい順'),
            h('option', { value: 'created' }, '作成が新しい順'),
            h('option', { value: 'title' }, 'タイトル順'),
            h('option', { value: 'character' }, 'キャラクター順'),
        );
        sortSelect.value = st.sort;
        sortSelect.addEventListener('change', () => {
            st.sort = sortSelect.value;
            this.renderLibraryList();
        });

        this.fileInput = h('input', { type: 'file', accept: '.json,application/json', hidden: true });
        this.fileInput.addEventListener('change', () => this.handleImport());

        this.tagBar = h('div.sv-tagbar');
        this.listEl = h('div.sv-grid');
        this.countEl = h('span.sv-topbar__count');

        const view = h('div.sv-view.sv-library', null,
            h('header.sv-topbar', null,
                h('div.sv-brand', null, h('span.sv-logo', null, icon('fa-film')), h('span.sv-brand__name', null, 'SceneVault'), this.countEl),
                h('div.sv-topbar__spacer'),
                button('チャットから保存', { icon: 'fa-plus', variant: 'primary', title: '現在のチャットからメッセージを選んでシーンを保存', onClick: () => { this.close(); this.deps.startSelection(); } }),
                button('インポート', { icon: 'fa-file-import', title: 'バックアップファイルを読み込む', onClick: () => this.fileInput.click() }),
                button('バックアップ', { icon: 'fa-box-archive', title: '全シーンを編集履歴ごと書き出す', onClick: () => this.backup(this.store.listScenes().map((s) => s.id)) }),
                iconButton('fa-xmark', '閉じる (Esc)', () => this.close(), 'sv-topbar__close'),
            ),
            h('div.sv-library__tools', null,
                h('div.sv-search', null, icon('fa-magnifying-glass', 'sv-search__icon'), this.searchInput),
                sortSelect,
            ),
            this.tagBar,
            h('div.sv-library__scroll', null, this.listEl),
            this.fileInput,
        );
        this.root.replaceChildren(view);
        this.renderLibraryList();
    }

    async loadBodies() {
        if (this.loadingBodies) return;
        this.loadingBodies = true;
        try {
            const ids = this.store.listScenes().map((s) => s.id).filter((id) => !this.fullText.has(id));
            for (const id of ids) {
                const scene = await this.store.getScene(id).catch(() => null);
                if (scene) this.fullText.set(id, scene.messages.map((m) => scene.draft.texts[m.id] ?? '').join('\n').toLowerCase());
            }
        } finally {
            this.loadingBodies = false;
        }
        if (!this.editor && this.root) this.renderLibraryList();
    }

    filteredScenes() {
        const st = this.libraryState;
        const q = st.query.trim().toLowerCase();
        const terms = q.split(/\s+/).filter(Boolean);
        let list = this.store.listScenes();
        if (st.tags.size) list = list.filter((s) => [...st.tags].every((t) => (s.tags ?? []).includes(t)));
        if (terms.length) {
            list = list.filter((s) => {
                const meta = `${s.title} ${(s.tags ?? []).map((t) => `#${t}`).join(' ')} ${s.characterName} ${s.excerpt}`.toLowerCase();
                const body = this.fullText.get(s.id) ?? '';
                return terms.every((t) => meta.includes(t) || body.includes(t));
            });
        }
        const by = {
            updated: (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
            created: (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
            title: (a, b) => a.title.localeCompare(b.title, 'ja'),
            character: (a, b) => (a.characterName || '').localeCompare(b.characterName || '', 'ja') || (b.updatedAt - a.updatedAt),
        }[st.sort];
        return list.sort(by);
    }

    renderLibraryList() {
        if (!this.listEl?.isConnected) return;
        const st = this.libraryState;
        const all = this.store.listScenes();
        this.countEl.textContent = `${all.length} シーン`;

        const tags = this.store.allTags();
        for (const t of [...st.tags]) if (!tags.includes(t)) st.tags.delete(t);
        this.tagBar.replaceChildren(...(tags.length ? [
            h('span.sv-tagbar__label', null, icon('fa-tag'), 'タグ'),
            ...tags.map((t) => h('button.sv-chip.sv-chip--filter', {
                type: 'button', class: st.tags.has(t) ? 'is-active' : undefined, 'aria-pressed': String(st.tags.has(t)),
                onclick: () => {
                    if (st.tags.has(t)) st.tags.delete(t);
                    else st.tags.add(t);
                    this.renderLibraryList();
                },
            }, `#${t}`)),
            st.tags.size ? h('button.sv-link', { type: 'button', onclick: () => { st.tags.clear(); this.renderLibraryList(); } }, 'クリア') : null,
        ].filter(Boolean) : []));
        this.tagBar.hidden = !tags.length;

        if (!all.length) {
            this.listEl.replaceChildren(emptyState('fa-film', 'まだシーンがありません',
                'チャット画面の拡張機能メニュー（魔法の杖）から「SceneVault: シーンを保存」を選ぶか、上の「チャットから保存」でお気に入りのシーンを保存しましょう。',
                button('チャットから保存', { icon: 'fa-plus', variant: 'primary', onClick: () => { this.close(); this.deps.startSelection(); } })));
            this.listEl.classList.add('is-empty');
            return;
        }
        const list = this.filteredScenes();
        this.listEl.classList.toggle('is-empty', !list.length);
        if (!list.length) {
            this.listEl.replaceChildren(emptyState('fa-magnifying-glass', '一致するシーンがありません', this.loadingBodies ? '本文を検索しています…' : '検索語やタグの絞り込みを変更してください。'));
            return;
        }
        this.listEl.replaceChildren(...list.map((s) => this.renderCard(s)));
    }

    renderCard(s) {
        const open = () => this.openScene(s.id);
        const menuBtn = iconButton('fa-ellipsis', 'メニュー', (e) => {
            e.stopPropagation();
            openMenu(menuBtn, [
                { label: '開く', icon: 'fa-pen-to-square', onClick: open },
                { label: '名前を変更', icon: 'fa-i-cursor', onClick: () => this.rename(s.id) },
                { label: 'タグを編集', icon: 'fa-tag', onClick: () => this.editTags(s.id) },
                '-',
                { label: '書き出し (TXT / MD)', icon: 'fa-file-export', onClick: () => this.exportScene(s.id) },
                { label: 'バックアップ (履歴込み)', icon: 'fa-box-archive', onClick: () => this.backup([s.id]) },
                '-',
                { label: '削除', icon: 'fa-trash-can', danger: true, onClick: () => this.remove(s.id) },
            ]);
        }, 'sv-card__menu');

        const card = h('article.sv-card', {
            tabindex: '0', role: 'button', 'aria-label': `${s.title} を開く`,
            onclick: open,
            onkeydown: (e) => {
                if ((e.key === 'Enter' || e.key === ' ') && e.target === card) {
                    e.preventDefault();
                    open();
                }
            },
        },
        h('div.sv-card__head', null, h('h3.sv-card__title', null, s.title), menuBtn),
        h('div.sv-card__meta', null,
            s.characterName ? h('span', null, icon('fa-user'), s.characterName) : null,
            h('span', null, icon('fa-comments'), `${s.messageCount}件`),
            h('span', { title: 'バージョン数' }, icon('fa-code-branch'), `v${s.versionCount}`),
        ),
        h('p.sv-card__excerpt', null, s.excerpt || '（本文なし）'),
        h('div.sv-card__foot', null,
            h('div.sv-card__tags', null, (s.tags ?? []).slice(0, 6).map((t) => h('span.sv-chip.sv-chip--tag', null, `#${t}`))),
            h('time.sv-card__time', { datetime: new Date(s.updatedAt).toISOString(), title: `更新: ${formatDate(s.updatedAt)}` }, formatRelative(s.updatedAt)),
        ),
        );
        return card;
    }

    async withSession(id, fn) {
        const scene = await this.store.getScene(id);
        if (!scene) throw new Error('シーンが見つかりません');
        if (this.editor?.session.scene.id === id) return fn(this.editor.session);
        const session = await new SceneSession(this.store, scene).load();
        return fn(session);
    }

    async rename(id) {
        const entry = this.store.getEntry(id);
        const title = await promptDialog({ title: '名前を変更', label: 'シーンのタイトル', value: entry?.title ?? '' });
        if (title === null || title === undefined) return;
        try {
            await this.withSession(id, (s) => s.updateMeta({ title }));
            toast('success', 'タイトルを変更しました。');
        } catch (err) {
            toast('error', `変更できませんでした: ${err.message}`);
        }
    }

    async editTags(id) {
        const entry = this.store.getEntry(id);
        const tags = await this.tagDialog(entry?.tags ?? []);
        if (!tags) return;
        try {
            await this.withSession(id, (s) => s.updateMeta({ tags }));
        } catch (err) {
            toast('error', `変更できませんでした: ${err.message}`);
        }
    }

    async tagDialog(initial) {
        const input = tagInput(initial, this.store.allTags());
        const dlg = openDialog({
            title: 'タグを編集',
            body: h('div.sv-field', null, h('span.sv-field__label', null, 'Enter または読点で区切って追加'), input),
            width: '460px',
            actions: [
                { label: 'キャンセル', value: null },
                { label: '保存', variant: 'primary', onClick: (close) => close(input.getTags()) },
            ],
        });
        const r = await dlg.result;
        return r ? parseTags(r) : null;
    }

    async remove(id) {
        const entry = this.store.getEntry(id);
        const ok = await confirmDialog({
            title: 'シーンを削除',
            message: `「${entry?.title}」と、そのすべての編集履歴を削除します。この操作は取り消せません。（SillyTavernのチャット履歴には影響しません）`,
            confirmLabel: '削除する',
            danger: true,
        });
        if (!ok) return;
        try {
            if (this.editor?.session.scene.id === id) await this.backToLibrary();
            await this.store.deleteScene(id);
            this.fullText.delete(id);
            toast('success', 'シーンを削除しました。');
        } catch (err) {
            toast('error', `削除できませんでした: ${err.message}`);
        }
    }

    async exportScene(id, versionId = 'draft') {
        try {
            const scene = await this.store.getScene(id);
            if (!scene) throw new Error('シーンが見つかりません');
            if (this.editor?.session.scene.id === id) await this.editor.session.flush();
            openExportDialog({
                store: this.store, scene, versionId,
                settings: this.deps.settings.exportPrefs,
                savePrefs: (p) => {
                    this.deps.settings.exportPrefs = p;
                    this.deps.saveSettings();
                },
            });
        } catch (err) {
            toast('error', `書き出しできませんでした: ${err.message}`);
        }
    }

    async backup(ids) {
        if (!ids.length) {
            toast('info', 'バックアップするシーンがありません。');
            return;
        }
        try {
            if (this.editor) await this.editor.session.flush();
            const { backup, problems } = await buildBackup(this.store, ids);
            const name = ids.length === 1
                ? `scenevault-${safeFileName(backup.scenes[0]?.scene.title ?? 'scene')}-${fileStamp()}.json`
                : `scenevault-backup-${fileStamp()}.json`;
            downloadText(name, JSON.stringify(backup, null, 1), 'application/json');
            if (problems.length) toast('warning', `一部のデータを読み込めませんでした: ${problems.join(', ')}`);
            else toast('success', `${backup.scenes.length} 件のシーンを編集履歴ごとバックアップしました。`);
        } catch (err) {
            toast('error', `バックアップに失敗しました: ${err.message}`);
        }
    }

    async handleImport() {
        const file = this.fileInput.files?.[0];
        this.fileInput.value = '';
        if (!file) return;
        try {
            const data = JSON.parse(await file.text());
            const entries = readBackup(data);
            const ok = await confirmDialog({
                title: 'バックアップをインポート',
                message: `${entries.length} 件のシーン（編集履歴を含む）を読み込みます。既存のシーンは上書きされず、同じIDで内容が異なるものはコピーとして追加されます。`,
                confirmLabel: 'インポート',
            });
            if (!ok) return;
            const r = await importBackup(this.store, entries);
            const parts = [`${r.imported} 件をインポートしました`];
            if (r.copies) parts.push(`うち ${r.copies} 件はコピーとして追加`);
            if (r.skipped) parts.push(`${r.skipped} 件は同一のためスキップ`);
            toast(r.errors.length ? 'warning' : 'success', parts.join('、') + '。');
            if (r.errors.length) toast('error', r.errors.join('\n'));
            this.fullText.clear();
            this.renderLibraryList();
        } catch (err) {
            toast('error', `インポートできませんでした: ${err.message}`);
        }
    }
}
