/**
 * SceneVault — scene editor: manual editing, AI refinement, diff review,
 * change reasons, version history and export, all from one screen.
 */

import { h, icon, button, iconButton, toggleSwitch, segmented, toast, confirmDialog, openDialog, openPopover, closePopover, openMenu, checkControl } from './dom.js';
import { computeHunks, revertHunk } from '../diff.js';
import { buildPrompt, planBatches, replanRemaining, callModel, makeRefinementBridge, reasoningPayload, presetReasoningEffort, parseResponse, applyResult, findReasons, reasonCoverage, requestStop, routeIsAbortable, streamingDefault, pickResponseLength, continuationMessages, toolDeliveryMark, profileUsesChatCompletion, GenerationCancelled } from '../ai.js';
import { EditApplier, EditStream, editKey, explainNoEdits, parseEdits } from '../edits.js';
import { VERSION_TYPES, ROLE_LABELS, versionLabel, targetLabel } from '../model.js';
import { resolvePreset, presetPromptMessages, assembleMessages, gatherMarkerData, describeRoute, listProfiles, CONNECTION_CURRENT, PRESET_CURRENT } from '../connection.js';
import { formatDate, formatRelative, truncate, debounce } from '../util.js';
import { promptTexts as regexPromptTexts, mapRawRange, outputRegexer } from '../regex.js';
import { successSeconds, longestAttemptSeconds } from '../timing.js';

/** Waits before retrying a failed connection (ms). */
const RETRY_DELAYS = [3000, 10000];
const AUTO_CONTINUE_MAX = 100;

function gioSummary(status) {
    if (!status?.code) return '';
    if (status.code === 'applied') return 'GIO: 適用' + (Number.isSafeInteger(status.inserted) ? `（${status.inserted.toLocaleString()}字挿入）` : '');
    const reasons = {
        not_loaded: '拡張未読み込みまたは未対応版', route: '接続先が不明または対象外の送信経路',
        format: '構造化出力または対応外の形式', payload_changed: '送信前に別の拡張等が内容を変更',
        disabled: '拡張が無効', source_unknown: '接続先不明', source_excluded: 'GIOの接続先フィルター対象外',
        no_body: '対象の本文なし', collision: '元の文字を保護するため見送り', no_candidate: '使用できる文字が未選択',
        no_insertions: '適用範囲・間隔・除外の設定で挿入箇所なし', skipped: 'GIO側で見送り',
    };
    return `GIO: 未適用（${reasons[status.code] ?? '理由不明'}）`;
}

/** Tool Delivery's record of SceneVault's last request (0.5.4+), or null. */
function toolDeliveryRecord() {
    try {
        return globalThis.ToolDelivery?.lastRequest?.('SceneVault') ?? null;
    } catch {
        return null;
    }
}

/** Seconds of the successful requests of a log. */
function successTotal(log) {
    return log.filter((e) => e.ok).reduce((n, e) => n + (e.seconds ?? 0), 0);
}

/** Edits of a run, without those carried over from the version it continues. */
function runChangeCount(run) {
    return [...(run.changes ?? []), ...(run.batchChanges ?? [])].filter((c) => !c.carried).length;
}
/** Waits before re-requesting a continuation that brought nothing (connection failures). */
const STUCK_DELAYS = [5000, 15000, 30000];

/** setTimeout that ends early (with GenerationCancelled) when the run is cancelled. */
function abortableDelay(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new GenerationCancelled());
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new GenerationCancelled());
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

const KIND_LABELS = { replace: '置換', insert: '追加', delete: '削除' };
const METHOD_LABELS = { auto: '自動改善', instruction: '自由指示' };

export class EditorView {
    /**
     * @param {import('./app.js').SceneVaultApp} app
     * @param {import('../model.js').SceneSession} session
     */
    constructor(app, session) {
        this.app = app;
        this.session = session;
        this.settings = app.deps.settings;
        this.state = {
            // A scene always opens with its changes highlighted. Turning the
            // highlight off lasts only while the scene is open.
            diffOn: true,
            baseRef: this.settings.diffBase === 'original' && !session.pendingRun ? 'original' : 'prev',
            viewRef: 'draft',
            targetMode: 'all',
            selected: new Set(session.ids),
            lastChecked: null,
            method: 'auto',
            instruction: '',
            sideTab: 'refine',
            sideOpen: false,
            running: false,
            editingId: null,
            hunkCursor: -1,
            lastResult: null,
        };
        this.cards = new Map();
        this.diffs = new Map();
        this.diffCache = new Map();
        this.hunkList = [];
        this.renderToken = 0;
        this.liveDirty = new Set();
        this.liveBusy = false;
        this.livePending = false;
        this.abort = null;
        this.renderHistoryDebounced = debounce(() => this.renderHistory(), 400);
        this.el = this.build();
        this.unsubSave = session.onSaveState(() => this.renderSaveState());
    }

    get scene() {
        return this.session.scene;
    }

    get isViewingDraft() {
        return this.state.viewRef === 'draft';
    }

    /* -------------------------------------------------------------------- */
    /* Skeleton                                                              */
    /* -------------------------------------------------------------------- */

    build() {
        // --- top bar
        this.titleInput = h('input.sv-title-input', { type: 'text', value: this.scene.title, 'aria-label': 'シーンのタイトル', maxlength: 200 });
        this.titleInput.addEventListener('change', () => this.saveTitle());
        this.titleInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.isComposing) this.titleInput.blur();
        });
        this.tagsEl = h('div.sv-editor__tags');
        this.saveStatusEl = h('button.sv-save-status', { type: 'button', onclick: () => this.retrySave() });

        const topbar = h('header.sv-topbar.sv-editor__topbar', null,
            iconButton('fa-arrow-left', 'ライブラリへ戻る', () => this.app.backToLibrary(), 'sv-topbar__back'),
            h('div.sv-editor__titlewrap', null, this.titleInput, this.tagsEl),
            h('div.sv-topbar__spacer'),
            this.saveStatusEl,
            button('書き出し', { icon: 'fa-file-export', title: 'TXT / Markdown で書き出す', onClick: () => this.exportCurrent() }),
            iconButton('fa-sliders', 'AI推敲・履歴パネル', () => this.toggleSide(), 'sv-editor__sidetoggle'),
            iconButton('fa-xmark', '閉じる', () => this.app.close(), 'sv-topbar__close'),
        );

        // --- toolbar
        this.diffSwitch = toggleSwitch('差分表示', this.state.diffOn, (on) => {
            this.state.diffOn = on;
            this.state.editingId = null;
            this.render();
        }, '変更箇所の色分け表示を切り替え');
        this.baseSelect = h('select.sv-select.sv-select--sm', { 'aria-label': '比較対象' });
        this.baseSelect.addEventListener('change', () => {
            this.state.baseRef = this.baseSelect.value;
            // Choosing what to compare with means the comparison is wanted.
            this.state.diffOn = true;
            this.state.editingId = null;
            if (this.baseSelect.value === 'original' || this.baseSelect.value === 'prev') {
                this.settings.diffBase = this.baseSelect.value;
                this.app.deps.saveSettings();
            }
            this.render();
        });
        this.viewSelect = h('select.sv-select.sv-select--sm', { 'aria-label': '表示する本文' });
        this.viewSelect.addEventListener('change', () => this.setView(this.viewSelect.value));
        this.navCounter = h('span.sv-nav__count', { 'aria-live': 'polite' });
        this.navPrev = iconButton('fa-chevron-up', '前の変更 (Alt+↑)', () => this.navigate(-1));
        this.navNext = iconButton('fa-chevron-down', '次の変更 (Alt+↓)', () => this.navigate(1));

        const toolbar = h('div.sv-editor__toolbar', null,
            this.diffSwitch,
            h('label.sv-tool', null, h('span.sv-tool__label', null, '比較対象'), this.baseSelect),
            h('span.sv-tool__arrow', null, icon('fa-arrow-right')),
            h('label.sv-tool', null, h('span.sv-tool__label', null, '表示'), this.viewSelect),
            h('div.sv-nav', null, this.navPrev, this.navCounter, this.navNext),
            h('div.sv-legend', { 'aria-hidden': 'true' },
                h('span.sv-legend__item.sv-legend__item--replace', null, '置換'),
                h('span.sv-legend__item.sv-legend__item--insert', null, '追加'),
                h('span.sv-legend__item.sv-legend__item--delete', null, icon('fa-delete-left'), '削除'),
            ),
        );

        // --- main
        this.bannerEl = h('div.sv-banner', { hidden: true });
        this.summaryEl = h('div.sv-diffsummary', { hidden: true });
        this.listEl = h('div.sv-msglist');
        this.mainEl = h('main.sv-editor__main', null, this.bannerEl, this.summaryEl, this.listEl);
        // Scrolling by hand while a refinement streams stops the automatic following.
        const pauseFollow = () => {
            if (this.state.running && !this.followPaused) {
                this.followPaused = true;
                this.followBtn?.removeAttribute('hidden');
            }
        };
        this.mainEl.addEventListener('wheel', pauseFollow, { passive: true });
        this.mainEl.addEventListener('touchmove', pauseFollow, { passive: true });

        // --- side
        this.tabRefine = h('button.sv-tab', { type: 'button', role: 'tab', onclick: () => this.setSideTab('refine') }, icon('fa-wand-magic-sparkles'), 'AI推敲');
        this.tabHistory = h('button.sv-tab', { type: 'button', role: 'tab', onclick: () => this.setSideTab('history') }, icon('fa-clock-rotate-left'), '履歴', h('span.sv-tab__badge'));
        this.refinePanel = h('div.sv-side__panel', { role: 'tabpanel' });
        this.historyPanel = h('div.sv-side__panel', { role: 'tabpanel' });
        this.sideEl = h('aside.sv-side', null,
            h('div.sv-tabs', { role: 'tablist' }, this.tabRefine, this.tabHistory),
            this.refinePanel,
            this.historyPanel,
        );

        const view = h('div.sv-view.sv-editor', null, topbar, toolbar, h('div.sv-editor__body', null, this.mainEl, this.sideEl));
        this.buildRefinePanel();
        return view;
    }

    toggleSide(force) {
        this.state.sideOpen = force ?? !this.state.sideOpen;
        this.el.classList.toggle('is-side-open', this.state.sideOpen);
    }

    setSideTab(tab) {
        this.state.sideTab = tab;
        this.renderSide();
    }

    /* -------------------------------------------------------------------- */
    /* Rendering                                                             */
    /* -------------------------------------------------------------------- */

    resolveBaseId() {
        const versions = this.scene.versions;
        const ref = this.state.baseRef;
        if (ref === 'original') return versions[0].id;
        if (ref === 'prev') {
            // During a refinement, or after an interrupted one that already
            // changed the text: what it started from. An interrupted run that
            // changed nothing compares with the version before, as usual.
            const run = this.activeRun ?? (this.session.isDirty() ? this.session.pendingRun : null);
            if (this.isViewingDraft && run && this.session.getVersion(run.baseVersionId)) {
                // Continuing a committed version: compared with the version before
                // it, so the edits it already has stay highlighted with the new ones.
                const continued = run.continuesVersionId ? this.session.getVersion(run.continuesVersionId) : null;
                if (continued?.parentId && this.session.getVersion(continued.parentId)) return continued.parentId;
                return run.baseVersionId;
            }
            if (this.isViewingDraft) return this.session.previousVersionId();
            const i = this.session.getVersionIndex(this.state.viewRef);
            return versions[Math.max(0, i - 1)].id;
        }
        return this.session.getVersion(ref) ? ref : versions[0].id;
    }

    async getViewTexts() {
        if (this.isViewingDraft) return this.liveOverlay ? { ...this.session.draft, ...this.liveOverlay } : this.session.draft;
        return this.session.getTexts(this.state.viewRef);
    }

    async render() {
        const token = ++this.renderToken;
        try {
            if (!this.isViewingDraft && !this.session.getVersion(this.state.viewRef)) this.state.viewRef = 'draft';
            const viewTexts = await this.getViewTexts();
            const baseId = this.resolveBaseId();
            const baseTexts = this.state.diffOn ? await this.session.getTexts(baseId) : null;
            if (token !== this.renderToken) return;
            const diffs = await this.computeDiffs(baseTexts, viewTexts, token);
            if (!diffs || token !== this.renderToken) return;
            this.viewTexts = viewTexts;
            this.baseTexts = baseTexts;
            this.baseId = baseId;
            this.applyDiffs(diffs);
            this.renderTags();
            this.renderToolbar();
            this.renderBanner();
            this.renderMessages();
            this.renderSummary();
            this.renderSide();
            this.renderPending();
            this.renderSaveState();
        } catch (err) {
            console.error('[SceneVault] render failed', err);
            toast('error', `表示に失敗しました: ${err.message}`);
        }
    }

    /** Cached diff of one message (computed on demand). */
    diffOf(a, b) {
        const key = `${a}\u0000${b}`;
        let model = this.diffCache.get(key);
        if (!model) {
            model = computeHunks(a, b);
            this.cacheDiff(key, model);
        }
        return model;
    }

    cacheDiff(key, model) {
        this.diffCache.set(key, model);
        // Keys hold full message texts: keep the cache small.
        while (this.diffCache.size > 120) this.diffCache.delete(this.diffCache.keys().next().value);
    }

    /**
     * Diffs every message, yielding to the browser between messages so that
     * long scenes never freeze the page. Returns null when superseded.
     */
    async computeDiffs(baseTexts, viewTexts, token) {
        const diffs = new Map();
        if (!this.state.diffOn || !baseTexts) return diffs;
        let slice = performance.now();
        for (const m of this.scene.messages) {
            const a = baseTexts[m.id] ?? '';
            const b = viewTexts[m.id] ?? '';
            diffs.set(m.id, this.diffOf(a, b));
            if (performance.now() - slice > 30) {
                this.setBusy(true);
                await new Promise((r) => setTimeout(r, 0));
                if (token !== this.renderToken) return null;
                slice = performance.now();
            }
        }
        this.setBusy(false);
        return diffs;
    }

    setBusy(on) {
        this.el?.classList.toggle('is-computing', on);
    }

    applyDiffs(diffs) {
        this.diffs = diffs;
        this.hunkList = [];
        this.reasonCands = null;
        for (const m of this.scene.messages) {
            const model = diffs.get(m.id);
            if (model) for (const hk of model.hunks) this.hunkList.push({ mid: m.id, idx: hk.index });
        }
        if (this.state.hunkCursor >= this.hunkList.length) this.state.hunkCursor = -1;
    }

    renderTags() {
        const tags = this.scene.tags ?? [];
        this.tagsEl.replaceChildren(
            ...tags.map((t) => h('span.sv-chip.sv-chip--tag', null, `#${t}`)),
            h('button.sv-chip.sv-chip--add', { type: 'button', title: 'タグを編集', onclick: () => this.editTags() }, icon('fa-tag'), tags.length ? '編集' : 'タグを追加'),
        );
    }

    versionOption(v) {
        return h('option', { value: v.id }, `${versionLabel(v)} · ${formatDate(v.createdAt).slice(5)}`);
    }

    renderToolbar() {
        const versions = [...this.scene.versions].reverse();
        this.baseSelect.replaceChildren(
            h('option', { value: 'original' }, '原本 (v1)'),
            h('option', { value: 'prev' }, '直前のバージョン'),
            h('optgroup', { label: 'バージョンを指定' }, versions.map((v) => this.versionOption(v))),
        );
        this.baseSelect.value = this.state.baseRef;
        this.viewSelect.replaceChildren(
            h('option', { value: 'draft' }, this.session.isDirty() ? '現在の本文（編集中）' : '現在の本文'),
            h('optgroup', { label: '過去のバージョン' }, versions.map((v) => this.versionOption(v))),
        );
        this.viewSelect.value = this.state.viewRef;
        this.diffSwitch.input.checked = this.state.diffOn;
        this.el.classList.toggle('is-diff', this.state.diffOn);
        this.renderNav();
    }

    renderNav() {
        const n = this.hunkList.length;
        const on = this.state.diffOn && n > 0;
        this.navPrev.disabled = !on;
        this.navNext.disabled = !on;
        this.navCounter.textContent = !this.state.diffOn ? '—' : n === 0 ? '変更なし' : `${this.state.hunkCursor >= 0 ? this.state.hunkCursor + 1 : '–'} / ${n}`;
    }

    renderBanner() {
        if (this.isViewingDraft) {
            const run = this.session.pendingRun;
            if (!run || this.state.running) {
                this.bannerEl.hidden = true;
                return;
            }
            const n = runChangeCount(run);
            this.bannerEl.hidden = false;
            this.bannerEl.replaceChildren(...[
                icon('fa-circle-pause'),
                h('div.sv-banner__text', null, h('b', null, run.status === 'cancelled' ? '推敲を中断しました' : '推敲が途中で止まりました'),
                    n || run.batchIndex > 0 ? `（${n}件の修正を反映済み・未確定）` : '（応答を保存済み・本文は未変更）'),
                button(n || run.batchIndex > 0 || run.received?.length ? '続きから再開' : 'もう一度実行', { icon: 'fa-play', size: 'sm', variant: 'primary', onClick: () => this.resumeRun() }),
                n || run.batchIndex > 0 ? button('ここまでで確定', { icon: 'fa-check', size: 'sm', onClick: () => this.commitPending() }) : null,
                button('取り消す', { icon: 'fa-rotate-left', size: 'sm', onClick: () => this.discardPending() }),
            ].filter(Boolean));
            return;
        }
        const v = this.session.getVersion(this.state.viewRef);
        this.bannerEl.hidden = false;
        this.bannerEl.replaceChildren(
            icon('fa-eye'),
            h('div.sv-banner__text', null, h('b', null, versionLabel(v)), ` を表示中（${formatDate(v.createdAt)}・読み取り専用）`),
            button('このバージョンを復元', { icon: 'fa-clock-rotate-left', size: 'sm', variant: 'primary', disabled: this.locked, onClick: () => this.restoreVersion(v.id) }),
            button('現在の本文に戻る', { size: 'sm', onClick: () => this.setView('draft') }),
        );
    }

    renderSummary() {
        if (!this.state.diffOn) {
            this.summaryEl.hidden = true;
            return;
        }
        const counts = { replace: 0, insert: 0, delete: 0 };
        let changedMsgs = 0;
        for (const model of this.diffs.values()) {
            if (model.hunks.length) changedMsgs++;
            for (const hk of model.hunks) counts[hk.kind]++;
        }
        const baseV = this.session.getVersion(this.baseId);
        const viewLabel = this.isViewingDraft ? '現在の本文' : versionLabel(this.session.getVersion(this.state.viewRef));
        this.summaryEl.hidden = false;
        const total = counts.replace + counts.insert + counts.delete;
        this.summaryEl.replaceChildren(
            h('span.sv-diffsummary__route', null, h('b', null, versionLabel(baseV)), icon('fa-arrow-right'), h('b', null, viewLabel)),
            total === 0
                ? h('span.sv-muted', null, '差分はありません')
                : h('span.sv-diffsummary__counts', null,
                    h('span.sv-count.sv-count--replace', null, `置換 ${counts.replace}`),
                    h('span.sv-count.sv-count--insert', null, `追加 ${counts.insert}`),
                    h('span.sv-count.sv-count--delete', null, `削除 ${counts.delete}`),
                    h('span.sv-muted', null, `（${changedMsgs}件のメッセージ）`)),
            ...(total ? [h('span.sv-muted.sv-diffsummary__hint', null, '変更箇所をクリックすると詳細と変更理由を表示します')] : []),
        );
    }

    renderMessages() {
        const partial = this.state.targetMode === 'partial';
        this.listEl.classList.toggle('is-partial', partial);
        const seen = new Set();
        this.scene.messages.forEach((m, i) => {
            seen.add(m.id);
            let card = this.cards.get(m.id);
            if (!card) {
                card = this.createCard(m, i);
                this.cards.set(m.id, card);
            }
            this.updateCard(card, m, i);
            if (this.listEl.children[i] !== card.el) this.listEl.insertBefore(card.el, this.listEl.children[i] ?? null);
        });
        for (const [id, card] of this.cards) {
            if (!seen.has(id)) {
                card.el.remove();
                this.cards.delete(id);
            }
        }
    }

    createCard(m, i) {
        const checkLabel = checkControl({
            className: 'sv-msg__check.sv-check',
            title: '推敲対象（Shift+クリックで範囲選択）',
            ariaLabel: `メッセージ #${i + 1} を推敲対象にする`,
            onToggle: (checked, shift) => this.onTargetCheck(m.id, checked, shift),
        });
        const check = checkLabel.input;
        const name = m.name || ROLE_LABELS[m.role];
        const el = h('section.sv-msg', { dataset: { role: m.role, mid: m.id } },
            h('div.sv-msg__head', null,
                checkLabel,
                h('span.sv-avatar', { 'aria-hidden': 'true' }, (name || '?').slice(0, 1)),
                h('span.sv-msg__name', null, name),
                h('span.sv-badge.sv-badge--role', null, ROLE_LABELS[m.role] ?? m.role),
                h('span.sv-msg__num', null, `#${i + 1}`),
                h('span.sv-msg__spacer'),
                h('span.sv-msg__changes'),
            ),
            h('div.sv-msg__body'),
        );
        el.addEventListener('dblclick', (e) => {
            if (this.state.diffOn && this.isViewingDraft && !this.locked && e.target.closest('.sv-msg__body')) {
                this.state.editingId = m.id;
                this.updateCard(this.cards.get(m.id), m, i);
                const ta = el.querySelector('textarea');
                ta?.focus();
            }
        });
        return { el, check, body: el.querySelector('.sv-msg__body'), changes: el.querySelector('.sv-msg__changes'), mode: null, textarea: null };
    }

    updateCard(card, m) {
        const selected = this.state.selected.has(m.id);
        card.check.checked = selected;
        card.check.disabled = this.state.running;
        card.el.classList.toggle('is-target', this.state.targetMode === 'partial' && selected);
        const model = this.diffs.get(m.id);
        const n = model?.hunks.length ?? 0;
        card.changes.textContent = this.state.diffOn && n ? `${n}箇所の変更` : '';
        card.el.classList.toggle('has-changes', Boolean(this.state.diffOn && n));

        const text = this.viewTexts[m.id] ?? '';
        const editing = this.isViewingDraft && (!this.state.diffOn || this.state.editingId === m.id);
        if (editing) {
            if (card.mode !== 'edit' || !card.textarea) {
                const ta = h('textarea.sv-msg__textarea', { spellcheck: false, 'aria-label': `${m.name} のメッセージ本文` });
                ta.value = text;
                ta.addEventListener('input', () => {
                    this.session.setDraftText(m.id, ta.value);
                    autoSize(ta);
                    this.renderHistoryDebounced();
                });
                ta.addEventListener('blur', () => {
                    if (this.state.diffOn && this.state.editingId === m.id) {
                        this.state.editingId = null;
                        this.render();
                    }
                });
                card.body.replaceChildren(ta);
                card.textarea = ta;
                card.mode = 'edit';
                queueAutoSize(ta);
            } else if (card.textarea.value !== text && document.activeElement !== card.textarea) {
                card.textarea.value = text;
                queueAutoSize(card.textarea);
            }
            card.textarea.readOnly = this.locked;
            return;
        }
        card.textarea = null;
        if (this.state.diffOn && model) {
            // Same diff as last time (cached object): keep the DOM, which matters
            // when a streaming refinement re-renders many times a second.
            if (card.mode !== 'diff' || card.model !== model) card.body.replaceChildren(this.renderDiffBody(m.id, model));
            card.mode = 'diff';
            card.model = model;
            card.body.title = this.isViewingDraft && !this.locked ? 'ダブルクリックで編集' : '';
        } else {
            if (card.mode !== 'read' || card.text !== text) card.body.replaceChildren(h('div.sv-msg__text', null, text));
            card.mode = 'read';
            card.model = null;
            card.text = text;
            card.body.title = '';
        }
    }

    renderDiffBody(mid, model) {
        const wrap = h('div.sv-msg__text.sv-diff');
        for (const seg of model.segments) {
            if (seg.type === 'equal') {
                wrap.appendChild(document.createTextNode(seg.text));
                continue;
            }
            const hk = model.hunks[seg.hunk];
            const key = `${mid}:${hk.index}`;
            const common = {
                tabindex: '0',
                role: 'button',
                dataset: { hunk: key },
                onclick: (e) => {
                    e.stopPropagation();
                    this.openHunk(mid, hk.index, e.currentTarget);
                },
                onkeydown: (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        this.openHunk(mid, hk.index, e.currentTarget);
                    }
                },
            };
            if (hk.kind === 'delete') {
                wrap.appendChild(h('span.sv-hunk.sv-hunk--delete', { ...common, title: `削除: ${truncate(hk.del, 80)}`, 'aria-label': `削除された文章: ${truncate(hk.del, 80)}` },
                    icon('fa-delete-left'), h('span.sv-hunk__delcount', null, `${hk.del.replace(/\s/g, '').length || hk.del.length}字`)));
            } else {
                const ws = !hk.ins.trim();
                wrap.appendChild(h(`mark.sv-hunk.sv-hunk--${hk.kind}`, {
                    ...common,
                    class: ws ? 'sv-hunk--ws' : undefined,
                    title: hk.kind === 'replace' ? `置換: ${truncate(hk.del, 60)} → ${truncate(hk.ins, 60)}` : `追加: ${truncate(hk.ins, 80)}`,
                }, ws ? h('span.sv-hunk__ws', { 'aria-hidden': 'true' }, hk.ins.includes('\n') ? '↵' : '␣') : null, hk.ins));
            }
        }
        if (!model.segments.length) wrap.appendChild(h('span.sv-muted', null, '（空のメッセージ）'));
        return wrap;
    }

    /* -------------------------------------------------------------------- */
    /* Diff interaction                                                      */
    /* -------------------------------------------------------------------- */

    collectReasonCandidates() {
        if (this.reasonCands) return this.reasonCands;
        const versions = this.scene.versions;
        const baseIdx = this.session.getVersionIndex(this.baseId);
        const viewIdx = this.isViewingDraft ? versions.length - 1 : this.session.getVersionIndex(this.state.viewRef);
        const lo = Math.min(baseIdx, viewIdx);
        const hi = Math.max(baseIdx, viewIdx);
        const range = versions.slice(lo + 1, hi + 1);
        const cands = [];
        const kinds = new Set();
        for (const v of range) {
            kinds.add(v.type);
            if (v.type === 'ai') for (const c of v.changes ?? []) cands.push({ ...c, version: v });
        }
        const run = this.activeRun ?? this.session.pendingRun;
        if (this.isViewingDraft && run) {
            // Edits of a refinement that is running or waiting to be resumed.
            const pseudo = { type: 'ai', method: run.method, instruction: run.instruction, pending: true };
            for (const c of [...(run.changes ?? []), ...(run.batchChanges ?? [])]) cands.push({ ...c, version: pseudo });
            kinds.add('ai');
        } else if (this.isViewingDraft && this.session.isDirty()) kinds.add('draft');
        this.reasonCands = { cands, kinds, reversed: baseIdx > viewIdx };
        return this.reasonCands;
    }

    /** @returns {any[]} AI change entries explaining this hunk */
    reasonsFor(mid, hk) {
        const { cands, reversed } = this.collectReasonCandidates();
        const list = cands.filter((c) => !c.messageId || c.messageId === mid);
        if (!list.length) return [];
        const oldText = this.baseTexts[mid] ?? '';
        const newText = this.viewTexts[mid] ?? '';
        if (reversed) {
            const flipped = { ...hk, del: hk.ins, ins: hk.del, oldStart: hk.newStart, oldEnd: hk.newEnd, newStart: hk.oldStart, newEnd: hk.oldEnd };
            return findReasons(flipped, newText, oldText, list);
        }
        return findReasons(hk, oldText, newText, list);
    }

    missingReasonText() {
        const { kinds } = this.collectReasonCandidates();
        const hasAi = kinds.has('ai');
        const other = [...kinds].filter((k) => k !== 'ai' && k !== 'original');
        const names = other.map((k) => (k === 'draft' ? '未確定の手動編集' : VERSION_TYPES[k]?.label ?? k));
        if (!hasAi && other.length) return `この変更は${names.join('・')}によるもので、AIによる変更理由はありません。`;
        if (hasAi && other.length) return `変更理由を取得できませんでした。AIが理由を出力しなかったか、${names.join('・')}による変更の可能性があります。`;
        return '変更理由を取得できませんでした（AIの応答に、この変更に対応する理由が含まれていませんでした）。';
    }

    openHunk(mid, idx, anchor) {
        const model = this.diffs.get(mid);
        const hk = model?.hunks[idx];
        if (!hk) return;
        const msgIndex = this.scene.messages.findIndex((m) => m.id === mid);
        const msg = this.scene.messages[msgIndex];
        const pos = this.hunkList.findIndex((x) => x.mid === mid && x.idx === idx);
        this.state.hunkCursor = pos;
        this.markCurrent(anchor);
        this.renderNav();

        const oldText = this.baseTexts[mid] ?? '';
        const newText = this.viewTexts[mid] ?? '';
        const ctxLen = 24;
        const snippet = (text, start, end, cls) => h('div.sv-pop__snippet', null,
            start > ctxLen ? '…' : '', text.slice(Math.max(0, start - ctxLen), start),
            end > start ? h(`span.${cls}`, null, text.slice(start, end)) : h('span.sv-pop__none', null, cls === 'sv-pop__del' ? '（なし）' : '（削除）'),
            text.slice(end, end + ctxLen), end + ctxLen < text.length ? '…' : '');

        const reasons = this.reasonsFor(mid, hk).filter((c) => c.reason);
        const baseV = this.session.getVersion(this.baseId);
        const reasonBlock = reasons.length
            ? h('div.sv-pop__reasons', null, reasons.map((c) => h('div.sv-pop__reason', null,
                reasons.length > 1 && (c.before || c.after)
                    ? h('div.sv-pop__pair', null, c.before ? h('del', null, truncate(c.before, 60)) : null, c.before && c.after ? icon('fa-arrow-right') : null, c.after ? h('ins', null, truncate(c.after, 60)) : null)
                    : null,
                h('p', null, c.reason),
                h('div.sv-pop__source', null, icon(VERSION_TYPES.ai.icon), `${c.version.pending ? '推敲中（未確定）' : versionLabel(c.version)}（${METHOD_LABELS[c.version.method] ?? ''}）`,
                    c.version.instruction ? h('span.sv-pop__instr', { title: c.version.instruction }, `「${truncate(c.version.instruction, 40)}」`) : null))))
            : h('div.sv-pop__reason.is-missing', null, icon('fa-circle-question'), h('p', null, this.missingReasonText()));

        const canRevert = this.isViewingDraft && !this.locked;
        const content = h('div.sv-pop', null,
            h('div.sv-pop__head', null,
                h(`span.sv-kind.sv-kind--${hk.kind}`, null, KIND_LABELS[hk.kind]),
                h('span.sv-pop__where', null, `#${msgIndex + 1} ${msg.name || ROLE_LABELS[msg.role]}`),
                h('span.sv-pop__pos', null, `${pos + 1} / ${this.hunkList.length}`),
                iconButton('fa-xmark', '閉じる', () => closePopover()),
            ),
            h('div.sv-pop__section', null, h('div.sv-pop__label', null, `変更前（${versionLabel(baseV)}）`), snippet(oldText, hk.oldStart, hk.oldEnd, 'sv-pop__del')),
            h('div.sv-pop__section', null, h('div.sv-pop__label', null, '変更後'), snippet(newText, hk.newStart, hk.newEnd, 'sv-pop__ins')),
            h('div.sv-pop__section', null, h('div.sv-pop__label', null, '変更理由'), reasonBlock),
            h('div.sv-pop__foot', null,
                iconButton('fa-chevron-up', '前の変更', () => this.navigate(-1, true)),
                iconButton('fa-chevron-down', '次の変更', () => this.navigate(1, true)),
                h('span.sv-msg__spacer'),
                canRevert
                    ? button('この変更を元に戻す', { icon: 'fa-rotate-left', size: 'sm', variant: 'primary', title: `この箇所だけを ${versionLabel(baseV)} の状態に戻します`, onClick: () => this.revertHunkAt(mid, idx) })
                    : h('span.sv-muted.sv-small', null, this.state.running ? '推敲中は復元できません' : this.session.pendingRun ? '途中の推敲を確定または取り消すと復元できます' : '現在の本文の表示中のみ復元できます'),
            ),
        );
        openPopover(anchor, content, { className: 'sv-popover--hunk' });
    }

    markCurrent(el) {
        this.listEl.querySelectorAll('.sv-hunk.is-current').forEach((x) => x.classList.remove('is-current'));
        el?.classList.add('is-current');
    }

    navigate(dir, openPop = false) {
        const n = this.hunkList.length;
        if (!this.state.diffOn || !n) return;
        let c = this.state.hunkCursor;
        c = c < 0 ? (dir > 0 ? 0 : n - 1) : (c + dir + n) % n;
        this.state.hunkCursor = c;
        const { mid, idx } = this.hunkList[c];
        const el = this.listEl.querySelector(`[data-hunk="${CSS.escape(`${mid}:${idx}`)}"]`);
        this.renderNav();
        if (!el) return;
        this.markCurrent(el);
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        el.classList.remove('is-flash');
        void el.offsetWidth;
        el.classList.add('is-flash');
        el.focus({ preventScroll: true });
        if (openPop) setTimeout(() => this.openHunk(mid, idx, el), 220);
        else closePopover();
    }

    async revertHunkAt(mid, idx) {
        const model = this.diffs.get(mid);
        const hk = model?.hunks[idx];
        if (!hk || !this.isViewingDraft) return;
        closePopover();
        const newText = revertHunk(model, idx);
        const baseV = this.session.getVersion(this.baseId);
        const n = this.scene.messages.findIndex((m) => m.id === mid) + 1;
        try {
            const v = await this.session.restoreHunk(mid, newText, {
                messageId: mid,
                kind: hk.kind,
                removedText: hk.ins,
                restoredText: hk.del,
                baseVersionId: this.baseId,
                note: `#${n} の${KIND_LABELS[hk.kind]}箇所を ${versionLabel(baseV)} の状態に戻しました`,
            });
            if (v) toast('success', `変更を元に戻しました（${versionLabel(v)} として履歴に保存）。`);
            this.state.hunkCursor = -1;
            await this.render();
        } catch (err) {
            toast('error', `復元に失敗しました。本文は変更されていません: ${err.message}`);
        }
    }

    /* -------------------------------------------------------------------- */
    /* Target selection (partial refinement)                                 */
    /* -------------------------------------------------------------------- */

    onTargetCheck(mid, checked, shift) {
        const ids = this.session.ids;
        if (shift && this.state.lastChecked) {
            const a = ids.indexOf(this.state.lastChecked);
            const b = ids.indexOf(mid);
            for (let i = Math.min(a, b); i <= Math.max(a, b); i++) {
                if (checked) this.state.selected.add(ids[i]);
                else this.state.selected.delete(ids[i]);
            }
        } else if (checked) {
            this.state.selected.add(mid);
        } else {
            this.state.selected.delete(mid);
        }
        this.state.lastChecked = mid;
        this.refreshTargets();
    }

    setAllTargets(on) {
        this.state.selected = on ? new Set(this.session.ids) : new Set();
        this.refreshTargets();
    }

    refreshTargets() {
        this.scene.messages.forEach((m, i) => {
            const card = this.cards.get(m.id);
            if (card) {
                const sel = this.state.selected.has(m.id);
                card.check.checked = sel;
                card.el.classList.toggle('is-target', this.state.targetMode === 'partial' && sel);
            }
        });
        this.listEl.classList.toggle('is-partial', this.state.targetMode === 'partial');
        this.updateRefineControls();
    }

    targetIds() {
        if (this.state.targetMode === 'all') return this.session.ids;
        return this.session.ids.filter((id) => this.state.selected.has(id));
    }

    /* -------------------------------------------------------------------- */
    /* Side panel                                                            */
    /* -------------------------------------------------------------------- */

    renderSide() {
        const tab = this.state.sideTab;
        this.tabRefine.classList.toggle('is-active', tab === 'refine');
        this.tabHistory.classList.toggle('is-active', tab === 'history');
        this.tabRefine.setAttribute('aria-selected', String(tab === 'refine'));
        this.tabHistory.setAttribute('aria-selected', String(tab === 'history'));
        this.refinePanel.hidden = tab !== 'refine';
        this.historyPanel.hidden = tab !== 'history';
        this.tabHistory.querySelector('.sv-tab__badge').textContent = String(this.scene.versions.length);
        this.updateRefineControls();
        if (tab === 'history') this.renderHistory();
    }

    buildRefinePanel() {
        this.targetSeg = segmented([
            { value: 'all', label: '全体修正', icon: 'fa-layer-group' },
            { value: 'partial', label: '部分修正', icon: 'fa-list-check' },
        ], this.state.targetMode, (v) => {
            this.state.targetMode = v;
            if (v === 'partial' && this.state.selected.size === 0) this.state.selected = new Set(this.session.ids);
            this.refreshTargets();
        });
        this.partialInfo = h('div.sv-partial');
        this.methodSeg = segmented([
            { value: 'auto', label: '自動改善', icon: 'fa-wand-magic-sparkles' },
            { value: 'instruction', label: '自由指示', icon: 'fa-comment-dots' },
        ], this.state.method, (v) => {
            this.state.method = v;
            this.updateRefineControls();
            if (v === 'instruction') requestAnimationFrame(() => this.instructionInput.focus());
        });
        this.autoInfo = h('p.sv-muted.sv-small.sv-method-info', null, '文章表現・描写・構成・テンポ・自然さなどを総合的に改善します。');
        this.instructionInput = h('textarea.sv-input.sv-textarea', {
            rows: 4, placeholder: '例：情景描写を増やして、会話のテンポを少し速くしてください。キャラクターの口調は変えないこと。', 'aria-label': '推敲の指示',
        });
        this.instructionInput.addEventListener('input', () => {
            this.state.instruction = this.instructionInput.value;
            this.updateRefineControls();
        });
        this.instructionInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                this.runRefine();
            }
        });
        this.recentEl = h('div.sv-recent');
        this.instructionWrap = h('div.sv-instruction', null, this.instructionInput, this.recentEl);
        this.runBtn = button('推敲を実行', { icon: 'fa-wand-magic-sparkles', variant: 'primary', size: 'lg', cls: 'sv-run', onClick: () => this.runRefine() });
        this.progressEl = h('div.sv-progress', { hidden: true });
        this.resultEl = h('div.sv-result', { hidden: true });
        this.connEl = h('div.sv-conn');

        this.refinePanel.replaceChildren(
            h('div.sv-section', null, h('div.sv-section__title', null, '修正対象'), this.targetSeg, this.partialInfo),
            h('div.sv-section', null, h('div.sv-section__title', null, '修正方法'), this.methodSeg, this.autoInfo, this.instructionWrap),
            h('div.sv-section', null, this.runBtn, this.progressEl, h('p.sv-muted.sv-small', null, 'AIは変更箇所だけを出力し、受信した修正から順に本文へ反映されます。完了すると履歴に新しいバージョンとして保存されます。途中で失敗・中断した場合は、続きから再開・ここまでで確定・取り消しを選べます。')),
            this.resultEl,
            this.connEl,
        );
    }

    /** Characters to refine, how they will be split, and the last failed request (measured facts only). */
    renderSizeInfo() {
        const ids = this.targetIds();
        const texts = this.session.draft;
        const budget = this.batchBudget();
        const sizeText = budget > 0 ? `「一度に推敲する量」${budget.toLocaleString()}文字` : '「一度に推敲する量」0（分割なし）';
        const line = h('p.sv-muted.sv-small', null, '推敲範囲: …');
        const run = this.session.pendingRun;
        const token = (this.sizeToken = (this.sizeToken ?? 0) + 1);
        // Sizes are those of the text as sent (after regex), as the AI receives it.
        (async () => {
            let text;
            if (run && !this.state.running && !run.sourceVersionId && run.batches?.length) {
                // A stopped run goes on with what is left, split for the current size.
                const same = this.plannedBudget(run) === budget;
                const head = this.session.headTexts;
                const left = same ? null : replanRemaining({ batches: run.batches, parts: run.parts ?? null, batchIndex: run.batchIndex, hasEdits: (run.received?.length ?? 0) > 0, head, draft: this.session.draft, budget, sent: await this.sentTexts(head) });
                const count = same ? run.batches.length - run.batchIndex : left.batches.length;
                text = same
                    ? `途中の推敲: 残り ${count}回（${sizeText}で分けたまま）`
                    : `途中の推敲: 残り ${left.chars.toLocaleString()}文字 · ${sizeText} → 続きを ${count}回に分けて送ります（受信済みの修正はそのまま）`;
            } else {
                const sent = await this.sentTexts(texts);
                const chars = ids.reduce((n, id) => n + String(sent[id] ?? '').length, 0);
                const rawChars = ids.reduce((n, id) => n + String(texts[id] ?? '').length, 0);
                const parts = budget > 0 ? planBatches(ids, texts, budget, sent).batches.length : 1;
                text = `推敲範囲: ${chars.toLocaleString()}文字${rawChars !== chars ? `（正規表現の適用後。適用前 ${rawChars.toLocaleString()}文字）` : ''} · ${budget > 0 ? `${sizeText} → ${parts}回に分けて送ります` : '分割なし（「一度に推敲する量」0）'}`;
            }
            if (token === this.sizeToken) line.textContent = text;
        })().catch((e) => {
            console.warn('[SceneVault] size info', e);
            if (token === this.sizeToken) line.textContent = '推敲範囲: 計算できませんでした';
        });
        // Measured facts only: the latest request of this scene, successful or not.
        const m = this.lastMeasure ?? this.scene.lastRequest ?? (this.scene.lastFailedRequest ? { ...this.scene.lastFailedRequest, ok: false } : null);
        if (!m) return line;
        const facts = [
            m.batch ? `分割 ${m.batch}${m.cont ? '（自動の続き）' : ''}` : m.cont ? '自動の続き' : '',
            `入力 ${m.chars.toLocaleString()}文字`,
            m.out != null ? `出力 ${m.out.toLocaleString()}文字` : '',
            m.reasoning != null ? `推論 ${m.reasoning.toLocaleString()}文字` : '',
            gioSummary(m.gio),
            m.ok ? `${m.seconds}秒` : `送信から約${m.seconds}秒後に失敗`,
            formatDate(m.at),
        ].filter(Boolean).join(' · ');
        return h('div', null, line,
            h('p.sv-small', null, `前回の依頼（${m.ok ? '成功' : '失敗'}）: ${facts}`),
            !m.ok && m.error ? h('p.sv-muted.sv-small', null, `エラー: ${m.error}`) : null);
    }

    updateRefineControls() {
        if (!this.runBtn) return;
        const st = this.state;
        const total = this.session.ids.length;
        const n = this.targetIds().length;
        this.targetSeg.setValue(st.targetMode);
        this.methodSeg.setValue(st.method);
        if (st.targetMode === 'partial') {
            this.partialInfo.hidden = false;
            this.partialInfo.replaceChildren(
                h('div.sv-partial__row', null,
                    h('span', null, h('b', null, String(n)), ` / ${total} 件を選択`),
                    h('span.sv-msg__spacer'),
                    button('全選択', { size: 'sm', disabled: st.running, onClick: () => this.setAllTargets(true) }),
                    button('全解除', { size: 'sm', disabled: st.running, onClick: () => this.setAllTargets(false) })),
                h('p.sv-muted.sv-small', null, '本文左のチェックボックスで対象を選択します（Shift+クリックで範囲選択）。対象外のメッセージは文脈として参照され、変更されません。'),
            );
        } else {
            this.partialInfo.hidden = false;
            this.partialInfo.replaceChildren(h('p.sv-muted.sv-small', null, `シーン全体（${total}件のメッセージ）を推敲します。`));
        }
        this.partialInfo.append(this.renderSizeInfo());
        const isInstr = st.method === 'instruction';
        this.autoInfo.hidden = isInstr;
        this.instructionWrap.hidden = !isInstr;
        if (this.instructionInput.value !== st.instruction) this.instructionInput.value = st.instruction;
        this.instructionInput.disabled = st.running;
        const recent = this.settings.recentInstructions ?? [];
        this.recentEl.replaceChildren(...(recent.length ? [h('span.sv-muted.sv-small', null, '最近の指示:'), ...recent.slice(0, 6).map((r) => h('button.sv-chip.sv-chip--suggest', {
            type: 'button', title: r, disabled: st.running ? true : undefined,
            onclick: () => {
                st.instruction = r;
                this.updateRefineControls();
            },
        }, truncate(r, 28)))] : []));
        const pending = Boolean(this.session.pendingRun);
        const blocked = this.locked || n === 0 || (isInstr && !st.instruction.trim());
        this.runBtn.disabled = blocked;
        this.runBtn.querySelector('span').textContent = st.running ? '推敲中…' : pending ? '途中の推敲があります'
            : `${st.targetMode === 'partial' && n < total ? `${n}件を` : '全体を'}${isInstr ? '指示どおりに推敲' : '自動改善'}`;
        this.runBtn.title = n === 0 ? '推敲対象のメッセージを選択してください' : isInstr && !st.instruction.trim() ? '指示を入力してください' : 'Ctrl+Enter でも実行できます';
        this.targetSeg.querySelectorAll('button').forEach((b) => (b.disabled = this.locked));
        this.methodSeg.querySelectorAll('button').forEach((b) => (b.disabled = this.locked));
        this.renderConnection();
    }

    renderConnection() {
        try {
            const ctx = globalThis.SillyTavern.getContext();
            let profileId = null;
            try {
                profileId = this.activeProfileId();
            } catch {
                profileId = null;
            }
            const online = Boolean(profileId) || (ctx.onlineStatus && ctx.onlineStatus !== 'no_connection');
            this.connEl.replaceChildren(
                h('span.sv-dot', { class: online ? 'is-on' : 'is-off' }),
                h('span', { title: '拡張機能パネルの SceneVault 設定で変更できます' },
                    online ? describeRoute({ profileId, presetSetting: this.settings.preset }) : '未接続（SillyTavernのAPI接続を確認してください）'),
                h('button.sv-linkbtn', { type: 'button', onclick: () => this.previewRequest() }, icon('fa-eye'), '送信内容を確認'),
                h('button.sv-linkbtn', { type: 'button', title: 'コピーしておいたAIの応答から修正を取り込みます', onclick: () => this.pasteResponse() }, icon('fa-paste'), '応答を貼り付け'),
            );
        } catch {
            this.connEl.replaceChildren();
        }
    }

    renderHistory() {
        if (this.state.sideTab !== 'history') return;
        const versions = [...this.scene.versions].reverse();
        const headId = this.scene.headVersionId;
        const items = [];
        if (this.session.pendingRun && !this.state.running) {
            const run = this.session.pendingRun;
            items.push(h('div.sv-ver.sv-ver--pending', null,
                h('span.sv-ver__dot', null, icon('fa-circle-pause')),
                h('div.sv-ver__main', null,
                    h('div.sv-ver__title', null, '推敲の途中結果', h('span.sv-badge.sv-badge--soft', null, '未確定')),
                    h('div.sv-ver__meta', null, `${(run.changes?.length ?? 0) + (run.batchChanges?.length ?? 0)}件の修正を反映済み。続きから再開するか、ここまでで確定してください。`),
                    run.requestLog?.some((e) => e.ok) ? this.renderRequestLog({ requestLog: run.requestLog.filter((e) => e.ok), open: true }) : null,
                    h('div.sv-ver__actions', null,
                        button('続きから再開', { size: 'sm', icon: 'fa-play', variant: 'primary', onClick: () => this.resumeRun() }),
                        button('ここまでで確定', { size: 'sm', icon: 'fa-check', onClick: () => this.commitPending() })))));
        } else if (this.session.isDirty() && !this.state.running) {
            items.push(h('div.sv-ver.sv-ver--pending', null,
                h('span.sv-ver__dot', null, icon('fa-pen')),
                h('div.sv-ver__main', null,
                    h('div.sv-ver__title', null, '未確定の手動編集', h('span.sv-badge.sv-badge--soft', null, '自動保存済み')),
                    h('div.sv-ver__meta', null, '他の操作の前や、エディターを閉じるときに履歴へ確定されます。'),
                    h('div.sv-ver__actions', null, button('いま確定する', {
                        size: 'sm', icon: 'fa-check', disabled: this.state.running,
                        onClick: async () => {
                            try {
                                await this.session.flush();
                                const v = await this.session.commitManual();
                                if (v) toast('success', `${versionLabel(v)} として保存しました。`);
                                this.render();
                            } catch (err) {
                                toast('error', `保存に失敗しました: ${err.message}`);
                            }
                        },
                    })),
                )));
        }
        for (const v of versions) items.push(this.renderVersionItem(v, headId));
        this.historyPanel.replaceChildren(
            h('div.sv-history__head', null, h('span.sv-muted.sv-small', null, `${this.scene.versions.length} バージョン · 復元しても履歴は失われません`)),
            h('div.sv-history', null, items),
        );
    }

    renderVersionItem(v, headId) {
        const type = VERSION_TYPES[v.type] ?? { label: v.type, icon: 'fa-circle' };
        const total = this.session.ids.length;
        const isHead = v.id === headId && !this.session.isDirty();
        const isView = this.state.viewRef === v.id;
        const isBase = this.state.diffOn && this.baseId === v.id;
        const meta = [formatDate(v.createdAt)];
        if (v.type !== 'original') meta.push(`対象: ${targetLabel(v.target, total)}`);
        if (v.type === 'ai') meta.push(METHOD_LABELS[v.method] ?? '');
        if (v.stats?.changedMessages !== undefined && v.type !== 'original') meta.push(`${v.stats.changedMessages}件のメッセージを変更`);
        // Successful requests only (versions before 1.9.11 have no such record).
        const okLog = Array.isArray(v.requestLog) ? v.requestLog.filter((e) => e.ok) : [];
        if (v.type === 'ai' && okLog.length) meta.push(`所要 ${successTotal(okLog)}秒`);

        let reasonInfo = null;
        if (v.type === 'ai') {
            const total2 = v.stats?.hunks ?? 0;
            const matched = v.stats?.reasonsMatched ?? 0;
            if (!v.changes?.length) reasonInfo = h('div.sv-ver__warn', null, icon('fa-triangle-exclamation'), 'AIから変更理由を取得できませんでした');
            else if (total2 && matched < total2) reasonInfo = h('div.sv-ver__warn', null, icon('fa-circle-info'), `変更理由: ${matched}/${total2} 箇所に対応（一部取得できず）`);
            else reasonInfo = h('div.sv-ver__ok', null, icon('fa-circle-check'), `変更理由 ${v.changes.length} 件`);
        }

        const details = v.type === 'ai' && v.changes?.length ? h('details.sv-ver__details', null,
            h('summary', null, 'AIの変更理由を一覧表示'),
            h('ol.sv-reasons', null, v.changes.map((c) => {
                const n = c.messageId ? this.session.ids.indexOf(c.messageId) + 1 : null;
                return h('li', null,
                    n ? h('span.sv-reasons__n', null, `#${n}`) : null,
                    c.before || c.after ? h('div.sv-reasons__pair', null,
                        c.before ? h('del', null, truncate(c.before, 120)) : null,
                        c.after ? h('ins', null, truncate(c.after, 120)) : null) : null,
                    h('div.sv-reasons__text', null, c.reason || '（理由なし）'));
            }))) : null;

        const warnings = v.warnings?.length ? h('details.sv-ver__details', null,
            h('summary', null, `警告 ${v.warnings.length} 件`),
            h('ul.sv-reasons', null, v.warnings.map((w) => h('li', null, w)))) : null;

        const menuBtn = iconButton('fa-ellipsis', 'その他', () => openMenu(menuBtn, [
            { label: 'このバージョンを書き出し', icon: 'fa-file-export', onClick: () => this.app.exportScene(this.scene.id, v.id) },
            { label: '原本と比較', icon: 'fa-code-compare', disabled: v.type === 'original', onClick: () => { this.state.baseRef = 'original'; this.setView(v.id, true); } },
        ]));

        return h('div.sv-ver', { class: [isHead ? 'is-head' : '', isView ? 'is-view' : '', isBase ? 'is-base' : ''].join(' '), dataset: { type: v.type } },
            h('span.sv-ver__dot', null, icon(type.icon)),
            h('div.sv-ver__main', null,
                h('div.sv-ver__title', null, `v${v.number} ${type.label}`,
                    isHead ? h('span.sv-badge.sv-badge--accent', null, '現在') : null,
                    isView ? h('span.sv-badge.sv-badge--soft', null, '表示中') : null,
                    isBase ? h('span.sv-badge.sv-badge--soft', null, '比較元') : null,
                    v.type === 'ai' && v.stats?.complete === false ? h('span.sv-badge.sv-badge--warn', { title: '推敲が途中で止まった時点で確定されています' }, '途中まで') : null),
                h('div.sv-ver__meta', null, meta.filter(Boolean).join(' · ')),
                v.instruction ? h('div.sv-ver__instr', null, icon('fa-quote-left'), v.instruction) : null,
                v.note && v.type !== 'ai' ? h('div.sv-ver__note', null, v.note) : null,
                reasonInfo,
                details,
                v.type === 'ai' ? this.renderRequestLog(v) : null,
                warnings,
                this.canContinueVersion(v) ? h('div.sv-ver__continue', null,
                    button('続きから推敲', { size: 'sm', icon: 'fa-play', variant: 'primary', title: 'この推敲は途中で確定されています。受信済みの修正の続きから、残りを推敲します。', onClick: () => this.continueVersion(v) })) : null,
                h('div.sv-ver__actions', null,
                    button(isView ? '表示中' : '表示', { size: 'sm', icon: 'fa-eye', disabled: isView, onClick: () => this.setView(v.id) }),
                    button('比較', { size: 'sm', icon: 'fa-code-compare', title: 'このバージョンを比較元にして差分を表示', disabled: isBase, onClick: () => this.compareWith(v.id) }),
                    button('復元', { size: 'sm', icon: 'fa-clock-rotate-left', disabled: this.locked || isHead, onClick: () => this.restoreVersion(v.id) }),
                    menuBtn),
            ));
    }

    /* -------------------------------------------------------------------- */
    /* Actions                                                               */
    /* -------------------------------------------------------------------- */

    async setView(ref, diff = false) {
        closePopover();
        this.state.viewRef = ref;
        this.state.editingId = null;
        this.state.hunkCursor = -1;
        if (diff) this.state.diffOn = true;
        if (ref !== 'draft') await this.session.flush().catch(() => { });
        await this.render();
        this.mainEl.scrollTop = 0;
    }

    async compareWith(versionId) {
        this.state.baseRef = versionId;
        this.state.diffOn = true;
        this.state.hunkCursor = -1;
        await this.render();
    }

    async restoreVersion(versionId) {
        const v = this.session.getVersion(versionId);
        const ok = await confirmDialog({
            title: 'バージョンを復元',
            message: `${versionLabel(v)}（${formatDate(v.createdAt)}）の本文を現在の本文として復元します。現在の本文を含むこれまでの履歴はすべて残ります。`,
            confirmLabel: '復元する',
        });
        if (!ok) return;
        try {
            await this.session.flush();
            const created = await this.session.restoreVersion(versionId);
            if (!created) toast('info', '現在の本文と同じ内容のため、変更はありません。');
            else toast('success', `${versionLabel(v)} を復元しました（${versionLabel(created)}）。`);
            this.state.viewRef = 'draft';
            this.state.baseRef = 'prev';
            this.state.diffOn = true;
            await this.render();
        } catch (err) {
            toast('error', `復元に失敗しました。本文は変更されていません: ${err.message}`);
        }
    }

    async saveTitle() {
        const title = this.titleInput.value.trim();
        if (!title) {
            this.titleInput.value = this.scene.title;
            return;
        }
        if (title === this.scene.title) return;
        try {
            await this.session.updateMeta({ title });
        } catch (err) {
            toast('error', `タイトルを保存できませんでした: ${err.message}`);
        }
    }

    async editTags() {
        const tags = await this.app.tagDialog(this.scene.tags ?? []);
        if (!tags) return;
        try {
            await this.session.updateMeta({ tags });
            this.renderTags();
        } catch (err) {
            toast('error', `タグを保存できませんでした: ${err.message}`);
        }
    }

    async exportCurrent() {
        await this.app.exportScene(this.scene.id, this.state.viewRef);
    }

    renderSaveState() {
        const s = this.session.saveState;
        const map = {
            saved: ['fa-cloud', '保存済み', ''],
            pending: ['fa-pen', '編集中…', 'is-pending'],
            saving: ['fa-rotate', '保存中…', 'is-saving'],
            error: ['fa-triangle-exclamation', '保存失敗 — クリックで再試行', 'is-error'],
        };
        const [ic, label, cls] = map[s] ?? map.saved;
        this.saveStatusEl.className = `sv-save-status ${cls}`;
        this.saveStatusEl.disabled = s !== 'error';
        this.saveStatusEl.title = s === 'error' ? String(this.session.saveError?.message ?? '') : `保存先: ${this.app.store.backendName === 'server' ? 'SillyTavernサーバー' : 'ブラウザ'}`;
        this.saveStatusEl.replaceChildren(icon(ic), h('span', null, label));
    }

    async retrySave() {
        try {
            await this.session.persist();
            toast('success', '保存しました。');
        } catch (err) {
            toast('error', `保存に失敗しました: ${err.message}`);
        }
    }

    onKey(e) {
        if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            this.navigate(e.key === 'ArrowDown' ? 1 : -1);
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            this.session.flush().then(() => toast('success', '保存しました。')).catch((err) => toast('error', err.message));
        } else if (e.key === 'Escape' && this.state.editingId && document.activeElement?.tagName === 'TEXTAREA') {
            document.activeElement.blur();
        }
    }

    /* -------------------------------------------------------------------- */
    /* AI refinement                                                         */
    /* -------------------------------------------------------------------- */

    /** Editing is blocked while a refinement runs or waits to be resumed. */
    get locked() {
        return this.state.running || Boolean(this.session.pendingRun);
    }

    async runRefine() {
        const st = this.state;
        if (st.running) return;
        if (this.session.pendingRun) {
            toast('warning', '途中で止まった推敲があります。先に「続きから再開」「ここまでで確定」「取り消す」のいずれかを選んでください。');
            return;
        }
        const targetIds = this.targetIds();
        if (!targetIds.length) {
            toast('warning', '推敲対象のメッセージを選択してください。');
            return;
        }
        const instruction = st.instruction.trim();
        if (st.method === 'instruction' && !instruction) {
            toast('warning', '推敲の指示を入力してください。');
            this.instructionInput.focus();
            return;
        }

        closePopover();
        try {
            if (!this.isViewingDraft) await this.setView('draft');
            await this.session.flush();
            await this.session.commitManual('推敲前の手動編集');
        } catch (err) {
            toast('error', `推敲前の保存に失敗したため中止しました: ${err.message}`);
            return;
        }

        const head = this.session.headTexts;
        const plan = planBatches(targetIds, head, this.batchBudget(), await this.sentTexts(head));
        const run = this.newRun({ targetIds, method: st.method, instruction: st.method === 'instruction' ? instruction : '', batches: plan.batches, parts: plan.parts, budget: this.batchBudget() });
        if (st.method === 'instruction') this.rememberInstruction(instruction);
        await this.executeRun(run);
    }

    newRun({ targetIds, method, instruction, batches = null, parts = null, budget = null }) {
        const plan = batches ? { batches, parts: parts ?? batches.map(() => null) } : planBatches(targetIds, this.session.headTexts, this.batchBudget());
        return {
            baseVersionId: this.scene.headVersionId,
            method,
            instruction,
            targetIds,
            // Optional splitting of very long scenes (0 = one request).
            batches: plan.batches,
            // A long message cut into pieces: the piece each batch refines (null = whole messages).
            parts: plan.parts,
            // Text of a cut message when its current piece started (after the earlier pieces).
            partBase: null,
            // The batch size the batches were made for.
            budget: batches ? budget : this.batchBudget(),
            batchIndex: 0,
            received: [],
            batchChanges: [],
            batchWarnings: [],
            changes: [],
            warnings: [],
            requests: 0,
            resumes: 0,
            // One entry per request: characters sent, seconds, result.
            requestLog: [],
            startedAt: Date.now(),
            durationMs: 0,
            status: 'running',
            error: '',
        };
    }

    /**
     * Takes the edits out of a reply (a stored one, or one pasted by the
     * user) and applies them to the run, as if they had just been received.
     * @param {object} run
     * @param {string[]} candidates texts to try (answer, reasoning)
     * @returns {Promise<number|null>} number of new edits, null when none could be read
     */
    async importResponse(run, candidates) {
        let best = null;
        let bestText = '';
        for (const t of candidates.filter((x) => x && x.trim())) {
            const p = parseEdits(t, { final: true });
            p.edits = p.edits.filter(e => !e.range && e.before != null && e.after != null);
            if (!best || p.edits.length > best.edits.length) {
                best = p;
                bestText = t;
            }
        }
        if (!best?.edits.length) {
            toast('error', explainNoEdits(candidates.find((x) => x && x.trim()) ?? ''), { title: '修正を取り出せませんでした' });
            return null;
        }
        const req = await this.buildBatchRequest(run, run.batchIndex);
        const { applier } = req;
        const have = new Set(applier.received.map(editKey));
        let added = 0;
        for (const e of best.edits) {
            const key = editKey(e);
            if (have.has(key)) continue;
            have.add(key);
            if (applier.add(e).ok) added++;
        }
        run.received = applier.received.slice();
        run.batchChanges = applier.accepted.slice();
        run.batchWarnings = applier.warnings.slice();
        for (const id of run.batches[run.batchIndex]) this.session.setDraftText(id, applier.build(id).text);
        if (best.done && run.batchIndex === run.batches.length - 1) {
            // The reply was complete: it becomes a version right away.
            const built = applier.texts();
            for (const id of run.batches[run.batchIndex]) this.session.setDraftText(id, built.texts[id]);
            run.changes.push(...applier.accepted);
            run.warnings.push(...applier.warnings, ...built.warnings);
            run.received = [];
            run.batchChanges = [];
            run.batchWarnings = [];
            run.batchIndex++;
            this.notePartBase(run);
            await this.finishRun(run, true, bestText);
            return added;
        }
        run.status = 'failed';
        run.error = `応答から${added}件の修正を取り込みました（反映 ${applier.accepted.length}件）。応答が途中で終わっているため、「続きから再開」で残りを出力させるか、「ここまでで確定」を選んでください。`;
        await this.session.setPendingRun(run);
        return added;
    }

    /**
     * When the reply stored with a pending run holds more edits than were
     * applied, applies them without being asked.
     * @returns {Promise<boolean>} whether something was taken in
     */
    async autoRecover() {
        const run = this.session.pendingRun;
        if (!run || this.state.running || !run.response) return false;
        const texts = [run.response.text, run.response.reasoning].filter((x) => x && /<edit\b/i.test(x));
        const found = Math.max(0, ...texts.map((t) => parseEdits(t, { final: true }).edits.length));
        if (found <= (run.received?.length ?? 0)) return false;
        try {
            if (!this.isViewingDraft) await this.setView('draft');
            const n = await this.importResponse(run, texts);
            if (n) toast('success', `保存されていたAIの応答から${n}件の修正を自動で取り込みました。`, { title: '応答を取り込みました' });
        } catch (err) {
            console.error('[SceneVault] auto recovery failed', err);
            return false;
        }
        await this.render();
        return true;
    }

    /** Re-reads the reply stored with a pending run. */
    async reimportPending() {
        const run = this.session.pendingRun;
        if (!run || this.state.running) return;
        if (!this.isViewingDraft) await this.setView('draft');
        try {
            const n = await this.importResponse(run, [run.response?.text, run.response?.reasoning]);
            if (n != null) toast('success', `保存されていた応答から${n}件の修正を取り込みました。`);
        } catch (err) {
            toast('error', `取り込みに失敗しました: ${err.message}`);
        }
        await this.render();
    }

    /** Applies a reply pasted by the user (e.g. copied from the raw view before a reload). */
    async pasteResponse() {
        if (this.state.running) return;
        const area = h('textarea.sv-input.sv-textarea.sv-raw', { rows: 14, spellcheck: false, placeholder: '<edit>\n<before>…</before>\n<after>…</after>\n<reason>…</reason>\n</edit>\n…' });
        const { result } = openDialog({
            title: 'AIの応答を貼り付けて取り込む',
            body: h('div.sv-rawview', null,
                h('p.sv-small', null, '推敲の応答（<edit>…</edit> の並び）を貼り付けると、その修正を本文に反映します。修正箇所は <before> の文字列で本文から探します。'),
                area),
            width: 'min(820px, 96vw)',
            actions: [
                { label: 'キャンセル', value: null },
                { label: '取り込む', variant: 'primary', icon: 'fa-file-import', onClick: (close) => close(area.value) },
            ],
        });
        const text = await result;
        if (typeof text !== 'string' || !text.trim()) return;
        closePopover();
        try {
            if (!this.isViewingDraft) await this.setView('draft');
            let run = this.session.pendingRun;
            if (!run) {
                await this.session.flush();
                await this.session.commitManual('推敲前の手動編集');
                const ids = [...this.session.ids];
                run = this.newRun({ targetIds: ids, method: this.state.method, instruction: this.state.method === 'instruction' ? this.state.instruction.trim() : '', batches: [ids] });
                run.response = { text, reasoning: '', error: '', at: Date.now() };
            }
            // Show what was taken in as a diff against the text before.
            this.state.diffOn = true;
            this.state.baseRef = 'prev';
            const n = await this.importResponse(run, [text]);
            if (n != null) toast('success', `貼り付けた応答から${n}件の修正を取り込みました。`);
        } catch (err) {
            toast('error', `取り込みに失敗しました: ${err.message}`);
        }
        await this.render();
    }

    /** Whether a committed, unfinished AI version can be continued now. */
    canContinueVersion(v) {
        if (!v || v.type !== 'ai' || v.stats?.complete !== false) return false;
        if (v.id !== this.scene.headVersionId || this.state.running || this.session.pendingRun) return false;
        const source = v.resume?.sourceVersionId ?? v.parentId;
        return Boolean(source && this.session.getVersion(source));
    }

    /**
     * Continues an unfinished refinement that was committed ("ここまでで確定"):
     * the same request as before, with every edit so far sent back, so the AI
     * outputs only the rest. The result completes that version (no new version).
     */
    async continueVersion(v) {
        if (!this.canContinueVersion(v)) return;
        closePopover();
        try {
            if (!this.isViewingDraft) await this.setView('draft');
            await this.session.flush();
        } catch (err) {
            toast('error', `保存に失敗したため中止しました: ${err.message}`);
            return;
        }
        if (this.session.isDirty()) {
            toast('warning', '未確定の手動編集があるため、続きから推敲できません。編集を確定（バージョンとして保存）するか元に戻してください。');
            return;
        }
        const ids = this.session.ids;
        const targetIds = (v.target?.messageIds ?? ids).filter((id) => ids.includes(id));
        const edits = v.resume?.edits ?? (v.changes ?? []).map((c) => ({ num: ids.indexOf(c.messageId) + 1, before: c.before, after: c.after, reason: c.reason ?? '' }));
        const keep = v.resume?.batches?.length > 0 && v.resume.batches.flat().every((id) => ids.includes(id));
        const run = this.newRun({ targetIds, method: v.method ?? 'auto', instruction: v.instruction ?? '', batches: keep ? v.resume.batches : [targetIds], parts: keep ? v.resume.parts ?? null : null });
        if (keep) run.batchIndex = Math.min(v.resume.batchIndex ?? 0, run.batches.length - 1);
        if (keep) run.partBase = v.resume.partBase ?? null;
        run.budget = keep ? v.resume.budget ?? null : 0;
        run.sourceVersionId = v.resume?.sourceVersionId ?? v.parentId;
        run.continuesVersionId = v.id;
        // Edits of earlier batches are already in the texts; only the current batch is replayed.
        const current = new Set(run.batches[run.batchIndex]);
        // The edits of the current batch (recorded since 1.9.17; earlier: those of its messages).
        const own = keep && Array.isArray(v.resume.current) ? v.resume.current : edits.filter((e) => current.has(ids[e.num - 1]));
        run.received = own.map((e) => ({ ...e, carried: true }));
        run.resumes = 1;
        this.state.diffOn = true;
        this.state.baseRef = 'prev';
        await this.executeRun(run);
    }

    /** Continues an interrupted refinement from the last edit received. */
    async resumeRun() {
        const run = this.session.pendingRun;
        if (!run || this.state.running) return;
        closePopover();
        if (!this.isViewingDraft) await this.setView('draft');
        run.resumes = (run.resumes ?? 0) + 1;
        await this.executeRun(run);
    }

    /** Keeps the edits received so far as an AI version. */
    async commitPending() {
        const run = this.session.pendingRun;
        if (!run || this.state.running) return;
        try {
            await this.finishRun(run, false);
        } catch (err) {
            toast('error', `保存に失敗しました: ${err.message}`);
        }
        await this.render();
    }

    /** Throws away the edits of an interrupted refinement. */
    async discardPending() {
        const run = this.session.pendingRun;
        if (!run || this.state.running) return;
        const n = runChangeCount(run);
        const ok = await confirmDialog({
            title: '途中の推敲を取り消しますか？',
            message: n ? `反映済みの${n}件の修正を取り消し、推敲前の本文に戻します。` : '保存してあるAIの応答を破棄します。本文は変更されていません。',
            confirmLabel: '取り消す',
            danger: true,
        });
        if (!ok) return;
        try {
            await this.session.resetDraft();
            this.state.lastResult = null;
            this.resultEl.hidden = true;
            toast('info', '途中の推敲を取り消しました。本文は推敲前の状態です。');
        } catch (err) {
            toast('error', `取り消しに失敗しました: ${err.message}`);
        }
        await this.render();
    }

    /**
     * Builds the request of one batch, with an applier that already holds
     * the edits received before an interruption.
     */
    async buildBatchRequest(run, b) {
        const ids = run.batches[b];
        // Continuing a committed version: the texts before its run, with its edits replayed.
        const head = run.sourceVersionId ? await this.session.getTexts(run.sourceVersionId) : this.session.headTexts;
        // Earlier batches: their refined text (draft). This batch: as it was before the run.
        const base = { ...this.session.draft };
        for (const id of ids) base[id] = head[id];
        // A piece of a long message: the text after the earlier pieces, and the range of this piece in it.
        const piece = run.parts?.[b] ?? null;
        let part = null;
        if (piece) {
            if (piece.start > 0) base[piece.id] = run.partBase?.id === piece.id ? run.partBase.text : this.session.draft[piece.id];
            part = this.partRange(piece, head[piece.id] ?? '', base[piece.id] ?? '');
        }
        const req = await this.buildRequest({ targetIds: ids, instruction: run.instruction, baseTexts: base, method: run.method, part });
        // The chat's input / output regex runs on the text the AI writes, as on a normal reply.
        const outputRegex = this.settings.applyRegex === false ? null : await outputRegexer(this.scene);
        const applier = new EditApplier({ scene: this.scene, rawTexts: base, sentTexts: req.promptTexts, targetIds: ids, ranges: req.part ? { [req.part.id]: req.part.sent } : null, outputRegex });
        if (b === run.batchIndex) for (const e of run.received) applier.add({ ...e }, { replay: true });
        if (run.sourceVersionId && b === run.batchIndex && run.received.length && run.received.every((e) => e.carried)) {
            // The replay must give back the committed text exactly, or the continuation would change it.
            const now = this.session.headTexts;
            const off = ids.filter((id) => applier.build(id).text !== now[id]);
            if (off.length) throw new Error(`確定済みの修正を再現できなかったため、続きを推敲できません（メッセージ ${off.map((id) => `#${this.session.ids.indexOf(id) + 1}`).join(', ')}）。`);
        }
        return { ...req, ids, applier };
    }

    /**
     * Updates the view while edits stream in. Only the messages that changed
     * are diffed and redrawn, and an update is never cancelled by the next one
     * (a full render of a long scene would be restarted by every chunk and
     * never get to the screen).
     * @param {Iterable<string>} [ids] messages whose text changed
     */
    scheduleLiveRender(ids = []) {
        for (const id of ids) this.liveDirty.add(id);
        if (this.liveTimer || this.liveBusy) {
            this.livePending = true;
            return;
        }
        this.liveTimer = setTimeout(() => this.liveRefresh(), 60);
    }

    async liveRefresh() {
        this.liveTimer = null;
        if (this.liveBusy) {
            this.livePending = true;
            return;
        }
        this.liveBusy = true;
        try {
            do {
                this.livePending = false;
                if (!this.isViewingDraft || !this.state.diffOn || !this.baseTexts || !this.diffs || this.state.editingId) {
                    this.liveDirty.clear();
                    await this.render();
                    this.followLive();
                    continue;
                }
                const ids = new Set(this.liveDirty);
                this.liveDirty.clear();
                const overlayIds = Object.keys(this.liveOverlay ?? {});
                for (const id of overlayIds) ids.add(id);
                for (const id of this.lastOverlayIds ?? []) ids.add(id);
                this.lastOverlayIds = overlayIds;
                const view = await this.getViewTexts();
                this.viewTexts = view;
                let slice = performance.now();
                for (const id of ids) {
                    const m = this.scene.messages.find((x) => x.id === id);
                    const card = this.cards.get(id);
                    if (!m || !card) continue;
                    const old = new Set((this.diffs.get(id)?.hunks ?? []).map((hk) => `${hk.kind}\u0000${hk.del}\u0000${hk.ins}`));
                    const model = this.diffOf(this.baseTexts[id] ?? '', view[id] ?? '');
                    this.diffs.set(id, model);
                    this.updateCard(card, m);
                    // The hunk that is new (just written): highlighted and followed.
                    const fresh = model.hunks.filter((hk) => !old.has(`${hk.kind}\u0000${hk.del}\u0000${hk.ins}`));
                    for (const hk of fresh) card.el.querySelector(`[data-hunk="${id}:${hk.index}"]`)?.classList.add('is-fresh');
                    if (fresh.length && (id === this.liveFocus || !this.liveTarget)) this.liveTarget = { id, index: fresh.at(-1).index };
                    if (performance.now() - slice > 30) {
                        await new Promise((r) => setTimeout(r, 0));
                        slice = performance.now();
                    }
                }
                this.applyDiffs(this.diffs);
                this.renderSummary();
                this.renderNav();
                this.followLive();
                if (this.livePending) await new Promise((r) => setTimeout(r, 60));
            } while (this.livePending || this.liveDirty.size);
        } catch (err) {
            console.error('[SceneVault] live update failed', err);
        } finally {
            this.liveBusy = false;
        }
    }

    /**
     * Applies edits found in a text to a copy of the applier, for display only.
     * @returns {{overlay: Record<string,string>|null, focus: string|null, count: number}}
     */
    previewEdits(applier, text) {
        const copy = new EditApplier({ scene: this.scene, rawTexts: applier.rawTexts, sentTexts: applier.sentTexts, targetIds: [...applier.target], ranges: applier.ranges, outputRegex: applier.outputRegex });
        for (const e of applier.received) copy.add({ ...e }, { replay: true });
        const es = new EditStream(copy);
        const changed = es.feed(text);
        const overlay = {};
        for (const id of copy.changedIds()) overlay[id] = copy.build(id).text;
        const t = es.tentative();
        if (t) overlay[t.messageId] = t.text;
        return { overlay: Object.keys(overlay).length ? overlay : null, focus: t?.messageId ?? changed.at(-1) ?? null, count: copy.accepted.length - applier.accepted.length };
    }

    /** Shows the model's reasoning, updating while it streams. */
    showReasoning() {
        const pre = h('pre.sv-raw.sv-reasoning', null, this.lastReasoning || '（推論はまだ届いていません）');
        openDialog({ title: 'AIの推論（reasoning）', body: pre, width: 'min(820px, 96vw)', actions: [{ label: '閉じる', variant: 'primary', value: true }] });
        const timer = setInterval(() => {
            if (!pre.isConnected) return clearInterval(timer);
            const text = this.lastReasoning || '';
            if (pre.textContent !== text && text) {
                const atEnd = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
                pre.textContent = text;
                if (atEnd) pre.scrollTop = pre.scrollHeight;
            }
        }, 700);
    }

    /** Keeps the message being edited in view, unless the user scrolled away. */
    followLive() {
        if (!this.state.running || !this.liveFocus) return;
        const card = this.cards.get(this.liveFocus);
        if (!card) return;
        card.el.classList.add('is-live');
        for (const [id, c] of this.cards) if (id !== this.liveFocus) c.el.classList.remove('is-live');
        if (this.followPaused) return;
        const main = card.el.closest('.sv-editor__main');
        const t = this.liveTarget;
        const hunks = card.el.querySelectorAll('.sv-hunk');
        const target = (t && t.id === this.liveFocus ? card.el.querySelector(`[data-hunk="${t.id}:${t.index}"]`) : null)
            ?? card.el.querySelector('.sv-hunk.is-fresh:last-child') ?? hunks[hunks.length - 1] ?? card.el;
        if (!main) return;
        const r = target.getBoundingClientRect();
        const m = main.getBoundingClientRect();
        if (r.top < m.top + 40 || r.bottom > m.bottom - 40) {
            this.autoScrolling = true;
            target.scrollIntoView({ block: 'center', behavior: 'smooth' });
            clearTimeout(this.autoScrollTimer);
            this.autoScrollTimer = setTimeout(() => (this.autoScrolling = false), 800);
        }
    }

    async executeRun(run) {
        const st = this.state;
        this.lastMeasure = null;
        run.requestLog ??= [];
        const resuming = run.received.length > 0 || run.batchIndex > 0;
        let request;
        try {
            await this.replanIfChanged(run);
            if (run.batchIndex >= run.batches.length) {
                // Nothing left to refine with the new split.
                await this.finishRun(run, true, '');
                return;
            }
            request = await this.buildBatchRequest(run, run.batchIndex);
        } catch (err) {
            toast('error', err.message, { title: resuming ? '再開できません' : '推敲を開始できません' });
            return;
        }
        this.currentProfileId = request.profileId;
        this.activeRun = run;
        run.status = 'running';
        run.error = '';
        this.scene.pendingRun = run;

        st.running = true;
        // Show edits as they arrive: diff against the text before the run.
        st.diffOn = true;
        st.baseRef = 'prev';
        st.editingId = null;
        this.abort = new AbortController();
        const started = Date.now();
        this.el.classList.add('is-running');
        const cancelBtn = button('中断', { icon: 'fa-stop', size: 'sm', variant: 'danger', onClick: () => this.cancelRefine() });
        const timeEl = h('span.sv-progress__time', null, '0秒');
        const batchEl = h('span');
        const appliedEl = h('span');
        const phaseEl = h('b', null, resuming ? '続きを待っています…' : 'AIの応答を待っています…');
        this.followPaused = false;
        const reasonBtn = h('button.sv-linkbtn', { type: 'button', hidden: true, onclick: () => this.showReasoning() }, icon('fa-brain'), '推論を見る');
        this.lastReasoning = '';
        this.lastText = '';
        this.followBtn = h('button.sv-linkbtn', {
            type: 'button', hidden: true, onclick: () => {
                this.followPaused = false;
                this.followBtn.hidden = true;
                this.followLive();
            },
        }, icon('fa-location-crosshairs'), '変更箇所を追う');
        this.progressEl.hidden = false;
        this.progressEl.replaceChildren(h('div.sv-spinner'), h('div.sv-progress__text', null,
            phaseEl,
            h('span.sv-muted.sv-small', null, `${run.targetIds.length}件のメッセージ · `, batchEl, appliedEl, timeEl),
            h('span.sv-progress__links', null, reasonBtn, this.followBtn)), cancelBtn);
        let received = 0;
        let autoN = 0;
        let batchStarted = started;
        // Stream timeline of the current request (also for the diagnostics).
        let stats = null;
        const applied = () => runChangeCount(run);
        const tick = () => {
            const n = applied();
            appliedEl.textContent = n ? `反映 ${n}件 · ` : '';
            const sec = (t) => Math.round(t / 1000);
            timeEl.textContent = `${sec(Date.now() - started)}秒${received ? ` · 受信 ${received.toLocaleString()}文字` : ''}`;
            if (!stats) {
                if (autoN) phaseEl.textContent = `応答が途切れたので続きを要求しています（自動再開 ${autoN}回目）…`;
                return;
            }
            if (stats.reasoning) reasonBtn.hidden = false;
            if (stats.retry) phaseEl.textContent = `接続に失敗しました。${Math.max(0, Math.ceil((stats.retry.at - Date.now()) / 1000))}秒後に再試行します（${stats.retry.n}/${RETRY_DELAYS.length}）…`;
            else if (received) phaseEl.textContent = this.liveWriting ? 'AIが修正を書いています…' : 'AIが推敲しています…';
            else if (stats.inReasoning) phaseEl.textContent = `AIが推論欄に修正を書いています…（${stats.inReasoning}件）`;
            else if (stats.reasoning) phaseEl.textContent = `AIが考えています…（推論 ${stats.reasoning.toLocaleString()}文字）`;
            else if (stats.chunks) phaseEl.textContent = 'AIが応答を始めました…';
            else phaseEl.textContent = `${autoN ? `応答が途切れたので続きを要求しました（自動再開 ${autoN}回目）。` : ''}AIの応答を待っています…（${sec(Date.now() - stats.sentAt)}秒）`;
        };
        const timer = setInterval(tick, 1000);
        this.resultEl.hidden = true;
        await this.render();

        let raw = '';
        let counted = false;
        try {
            const first = run.batchIndex;
            for (let b = first; b < run.batches.length; b++) {
                const req = b === first ? request : await this.buildBatchRequest(run, b);
                const { applier, ids } = req;
                batchEl.textContent = run.batches.length > 1 ? `${b + 1}/${run.batches.length}回目 · ` : '';
                received = 0;
                batchStarted = Date.now();
                // One request; on a cut-off reply (length limit, dropped connection) the
                // continuation is requested automatically as long as each reply brings new edits.
                const requestOnce = async (cont) => {
                    if (cont > 0 || applier.completed.size) {
                        // An automatic continuation is built again from the current settings
                        // (preset edits made meanwhile are used); the received edits stay as they are.
                        try {
                            const fresh = await this.buildRequest({ targetIds: ids, instruction: run.instruction, baseTexts: applier.rawTexts, method: run.method, part: req.part, completedTexts: this.completedContext(applier, req.part) });
                            for (const k of ['messages', 'prepareRefinement', 'profileId', 'stream', 'presetData', 'livePreset', 'presetLive', 'responseLength', 'presetName', 'extraPayload', 'reasoningEffort', 'presetEffort', 'source', 'toolDelivery']) req[k] = fresh[k];
                            this.currentProfileId = req.profileId;
                        } catch (err) {
                            console.warn('[SceneVault] could not rebuild the request; the previous one is used', err);
                        }
                    }
                    // A resumed request keeps completed passages once, in history, and lists their numbers.
                    const prior = run.received.length;
                    const messages = [...req.messages, ...this.resumePrompt(applier)];
                    this.lastRequest = { ...req, messages };
                    // Edits replayed from an earlier attempt (regex output may differ slightly).
                    for (const id of applier.changedIds()) this.session.setDraftText(id, applier.build(id).text);
                    this.scheduleLiveRender(applier.changedIds());
                    tick();

                    const es = new EditStream(applier);
                    stats = { stream: req.stream, sentAt: Date.now(), firstChunk: null, firstText: null, firstEdit: null, chunks: 0, reasoning: 0, reasoningText: '', chars: 0, edits: 0, inReasoning: 0 };
                    this.streamStats = stats;
                    // Edits found in the reasoning field: some proxies put the answer there.
                    const reasoningEdits = () => (es.count === 0 && !es.done && /<edit\b/i.test(stats.reasoningText) ? stats.reasoningText : null);
                    const sync = (text, info, final = false) => {
                        const now = Date.now();
                        if (info) {
                            stats.chunks++;
                            stats.firstChunk ??= now - stats.sentAt;
                            stats.reasoning = Math.max(stats.reasoning, info.reasoning ?? 0);
                            if (typeof info.reasoningText === 'string') stats.reasoningText = info.reasoningText;
                        }
                        if (text.length && stats.firstText == null) stats.firstText = now - stats.sentAt;
                        stats.chars = text.length;
                        received = text.length;
                        this.lastReasoning = stats.reasoningText;
                        this.lastText = text;
                        const revision = es.revision;
                        const changed = es.feed(text, { final });
                        if (es.revision !== revision) {
                            run.received = applier.received.slice();
                            run.batchChanges = applier.accepted.slice();
                            run.batchWarnings = applier.warnings.slice();
                        }
                        if (changed.length && this.scene.headVersionId !== run.baseVersionId) throw new Error('推敲中に履歴が変更されたため中止しました。');
                        for (const id of changed) this.session.setDraftText(id, applier.build(id).text);
                        for (const id of changed) this.liveDirty.add(id);
                        if (changed.length) {
                            stats.edits = applier.accepted.length;
                            stats.firstEdit ??= now - stats.sentAt;
                        }
                        // The edit still being written is shown as it arrives (not saved until complete).
                        let t = es.tentative();
                        let overlay = t ? { [t.messageId]: t.text } : null;
                        const fromReasoning = !text.trim() ? reasoningEdits() : null;
                        if (fromReasoning && now - (stats.previewAt ?? 0) > 300) {
                            // Shown, not accepted: it is adopted only if the answer field stays empty.
                            stats.previewAt = now;
                            const preview = this.previewEdits(applier, fromReasoning);
                            overlay = preview.overlay;
                            t = preview.focus ? { messageId: preview.focus } : null;
                            stats.inReasoning = preview.count;
                        } else if (fromReasoning) {
                            overlay = this.liveOverlay;
                            t = this.liveFocus ? { messageId: this.liveFocus } : null;
                        }
                        const overlayChanged = JSON.stringify(overlay) !== JSON.stringify(this.liveOverlay);
                        this.liveOverlay = overlay;
                        this.liveWriting = Boolean(t);
                        const focus = t?.messageId ?? changed.at(-1);
                        if (focus) this.liveFocus = focus;
                        if (changed.length || overlayChanged) this.scheduleLiveRender();
                        tick();
                    };
                    raw = '';
                    // A connection that failed before anything arrived (network / DNS hiccup,
                    // 502/503) is retried a couple of times; nothing was generated, so it costs nothing.
                    for (let attempt = 0; ; attempt++) {
                        run.requests = (run.requests ?? 0) + 1;
                        this.requestMeasure = {
                            // Characters of the target text as sent (after regex).
                            chars: req.part ? req.part.sent[1] - req.part.sent[0] : ids.reduce((n, id) => n + String(req.promptTexts?.[id] ?? applier.rawTexts[id] ?? '').length, 0),
                            sentAt: Date.now(),
                            batch: run.batches.length > 1 ? `${b + 1}/${run.batches.length}` : '',
                            cont: cont > 0,
                            // Tool Delivery's record before this request (its attempts are read after it).
                            tdId: toolDeliveryRecord()?.id ?? 0,
                        };
                        try {
                            raw = await callModel({
                                messages, responseLength: req.responseLength, signal: this.abort.signal, profileId: req.profileId,
                                stream: req.stream, presetData: req.presetData, livePreset: req.livePreset, extraPayload: req.extraPayload,
                                notifyExtensions: Boolean(this.settings.notifyExtensions),
                                onProgress: sync, prepareRefinement: req.prepareRefinement,
                                onRefinementStatus: status => { if (this.requestMeasure) this.requestMeasure.gio = status; },
                                stallMs: this.stallMs(),
                            });
                            this.logRequest(run, true, null, { out: String(raw ?? '').length, reasoning: stats.reasoning ?? 0 });
                            break;
                        } catch (err) {
                            if (!(err instanceof GenerationCancelled)) this.logRequest(run, false, err, { out: stats.chars ?? 0, reasoning: stats.reasoning ?? 0 });
                            const transient = !(err instanceof GenerationCancelled) && !stats.chunks && /HTTP 50[23]\b/.test(err.message);
                            if (transient && attempt < RETRY_DELAYS.length) {
                                const wait = RETRY_DELAYS[attempt];
                                stats.retry = { at: Date.now() + wait, n: attempt + 1 };
                                tick();
                                try {
                                    await abortableDelay(wait, this.abort.signal);
                                } finally {
                                    stats.retry = null;
                                }
                                stats.sentAt = Date.now();
                                tick();
                                continue;
                            }
                            // Keep the edits that came in the reasoning field, so the run can be resumed.
                            const r = reasoningEdits();
                            if (r) sync(r);
                            throw err;
                        }
                    }
                    if (raw === stats.reasoningText && raw) {
                        run.warnings.push('接続先が修正を本文ではなく推論欄（reasoning）で返したため、推論欄の内容を使いました。');
                    }
                    sync(raw, null, true);
                    // An answer without edits, while the reasoning field has them.
                    if (es.count === 0 && !es.done && raw !== stats.reasoningText && /<edit\b/i.test(stats.reasoningText)) {
                        run.warnings.push('本文に修正が見つからなかったため、推論欄（reasoning）にあった修正を使いました。');
                        const answer = raw;
                        raw = stats.reasoningText;
                        sync(raw, null, true);
                        this.lastText = answer;
                    }

                    let legacy = null;
                    if (es.count === 0 && !es.done) {
                        // A model that ignored the format and rewrote whole messages.
                        const parsed = parseResponse(raw);
                        if (parsed.revised.size && !req.part && !prior) {
                            legacy = applyResult({ scene: this.scene, baseTexts: applier.rawTexts, promptTexts: req.promptTexts, targetIds: ids, parsed });
                        } else if (!prior && !es.partial) {
                            throw Object.assign(new Error(`AIの応答を解釈できませんでした。${explainNoEdits(raw)}`), { raw });
                        }
                    }
                    if (!legacy && !es.done) {
                        throw Object.assign(new Error(es.partial
                            ? '応答が修正の途中で途切れました。'
                            : '応答が終了の合図（<done/>）なしで終わりました。'), { raw, incomplete: true });
                    }
                    return legacy;
                };
                let legacy = null;
                let stuck = 0;
                for (let cont = 0; ; cont++) {
                    const before = applier.completed.size + applier.accepted.length;
                    try {
                        legacy = await requestOnce(cont);
                        break;
                    } catch (err) {
                        const gained = applier.completed.size + applier.accepted.length > before;
                        stuck = gained ? 0 : stuck + 1;
                        const cut = !(err instanceof GenerationCancelled) && !/検証エラー|履歴が変更/.test(err.message)
                            && (err.incomplete || err.name === 'StreamStalledError' || (stats?.chunks ?? 0) > 0
                                || /HTTP 5\d\d|\b52[0-9]\b|timed? ?out|タイムアウト|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|network|接続/i.test(err.message));
                        // Without new edits, only once a run is under way (a connection failure while
                        // continuing), and a few times: the same request failing for good stops here.
                        // Nothing came back at all (524, network): worth asking again a few times.
                        const noReply = !(stats?.chunks > 0) && !err.incomplete && err.name !== 'StreamStalledError';
                        const canRetry = gained || (noReply && applier.received.length > 0 && stuck <= STUCK_DELAYS.length);
                        if (!cut || !canRetry || cont >= AUTO_CONTINUE_MAX || this.settings.autoContinue === false) throw err;
                        run.autoContinues = (run.autoContinues ?? 0) + 1;
                        autoN++;
                        // Progress is on disk before the next request.
                        try {
                            await this.session.setPendingRun(run);
                        } catch (e) {
                            console.error('[SceneVault] could not save progress', e);
                        }
                        // Closes the dropped request (SillyTavern may keep it open).
                        if (!err.incomplete && !routeIsAbortable(this.currentProfileId)) requestStop();
                        const old = this.abort;
                        this.abort = new AbortController();
                        old.abort();
                        console.info(`[SceneVault] reply cut off (${err.message}); continuing automatically (${autoN})`);
                        stats = null;
                        received = 0;
                        tick();
                        await abortableDelay(gained ? 1000 : STUCK_DELAYS[stuck - 1], this.abort.signal);
                    }
                }

                if (legacy) {
                    for (const id of ids) this.session.setDraftText(id, legacy.texts[id]);
                    run.changes.push(...legacy.changes);
                    run.warnings.push(...legacy.warnings);
                } else {
                    const built = applier.texts();
                    for (const id of ids) this.session.setDraftText(id, built.texts[id]);
                    run.changes.push(...applier.accepted);
                    run.warnings.push(...applier.warnings, ...built.warnings);
                }
                run.received = [];
                run.batchChanges = [];
                run.batchWarnings = [];
                run.batchIndex = b + 1;
                this.notePartBase(run);
                if (b + 1 < run.batches.length) await this.session.persist();
            }
            run.durationMs = (run.durationMs ?? 0) + (Date.now() - started);
            counted = true;
            await this.finishRun(run, true, raw);
            this.explainStreaming();
        } catch (err) {
            if (!counted) run.durationMs = (run.durationMs ?? 0) + (Date.now() - started);
            await this.onRunFailed(run, err, raw, (Date.now() - batchStarted) / 1000, request.stream);
        } finally {
            this.liveOverlay = null;
            this.liveWriting = false;
            this.liveFocus = null;
            // Closes a stalled connection; a no-op for finished requests.
            this.abort?.abort();
            clearInterval(timer);
            clearTimeout(this.liveTimer);
            this.liveTimer = null;
            this.liveDirty.clear();
            this.liveTarget = null;
            this.lastOverlayIds = null;
            // Wait for a live update still drawing, so that it cannot overwrite the final view.
            for (let i = 0; this.liveBusy && i < 100; i++) await new Promise((r) => setTimeout(r, 30));
            st.running = false;
            this.abort = null;
            this.activeRun = null;
            this.el.classList.remove('is-running');
            this.progressEl.hidden = true;
            await this.render();
        }
    }

    /** Stores an interrupted run so that it can be resumed, or reports the error. */
    async onRunFailed(run, err, raw, seconds, stream) {
        const cancelled = err instanceof GenerationCancelled;
        let message = cancelled ? '推敲を中断しました。' : err.message;
        const m = this.lastMeasure;
        if (!cancelled && m && !m.ok) {
            message += `\n\nこの依頼では推敲範囲 ${m.chars.toLocaleString()}文字を送り、送信から約${m.seconds}秒後に失敗しました。`;
        } else if (!cancelled && seconds >= 1) message += `\n\n（送信から約${Math.round(seconds)}秒後）`;
        const progress = run.received.length > 0 || run.batchIndex > 0;
        const fatal = /検証エラー|履歴が変更/.test(err.message);
        // A reply was paid for even when no edit could be read: it is kept, never thrown away.
        const replied = Boolean(String(err.raw ?? raw ?? '').trim() || String(this.lastText ?? '').trim() || String(this.lastReasoning ?? '').trim());
        if ((progress || replied) && !fatal) {
            run.status = cancelled ? 'cancelled' : 'failed';
            run.error = message;
            this.lastRaw = err.raw ?? raw;
            // Kept with the run so that it can still be read after a reload.
            const cap = (x) => (x && x.length > 300000 ? `${x.slice(0, 300000)}\n…（以下省略）` : x ?? '');
            run.response = { text: cap(this.lastText || this.lastRaw), reasoning: cap(this.lastReasoning), error: message, at: Date.now() };
            try {
                await this.session.setPendingRun(run);
            } catch (e) {
                toast('error', `途中結果の保存に失敗しました: ${e.message}`);
            }
            const n = runChangeCount(run);
            if (!progress) {
                toast('error', `${message}\n受信した応答は保存しました。「AIの応答を表示」で確認できます。`, { title: '修正を読み取れませんでした' });
                return;
            }
            toast('warning', `${cancelled ? '中断しました' : '推敲が途中で止まりました'}。ここまでの${n}件の修正は本文に反映済み（未確定）です。続きから再開できます。`, { title: cancelled ? '推敲を中断' : '推敲が途中で止まりました' });
            return;
        }
        // Nothing usable arrived: the text stays exactly as before. The failed
        // request is kept with the scene (saved below), for the size hint.
        try {
            if (fatal || this.session.isDirty()) await this.session.resetDraft();
            else await this.session.setPendingRun(null);
        } catch (e) {
            console.error('[SceneVault] could not clear the run', e);
        }
        if (cancelled) {
            toast('info', '推敲を中断しました。本文は変更されていません。');
            return;
        }
        console.error('[SceneVault] refine failed', err, raw);
        this.showResult({ kind: 'error', message, raw: err.raw ?? (raw || this.lastText) });
        toast('error', `${message} 本文は変更されていません。`, { title: '推敲に失敗しました' });
    }

    /**
     * Turns the draft of a run into an AI version.
     * @param {boolean} complete  false: the run stopped and is kept as it is
     */
    async finishRun(run, complete, raw = '') {
        const st = this.state;
        const head = this.session.headTexts;
        const texts = { ...this.session.draft };
        // Continuing a committed version: the result completes that version.
        const continued = run.continuesVersionId && run.continuesVersionId === this.scene.headVersionId ? this.session.getVersion(run.continuesVersionId) : null;
        const all = [...(run.changes ?? []), ...(run.batchChanges ?? [])];
        const added = all.filter((c) => !c.carried);
        const changes = continued ? [...(continued.changes ?? []), ...added] : added;
        const stopNote = '推敲が途中で止まった時点';
        const warnings = [...(continued ? (continued.warnings ?? []).filter((w) => !String(w).startsWith(stopNote)) : []), ...(run.warnings ?? []), ...(run.batchWarnings ?? [])];
        let resume = null;
        if (!complete) {
            const done = run.batches.slice(0, run.batchIndex).flat();
            const left = run.targetIds.filter((id) => !done.includes(id) && !changes.some((c) => c.messageId === id) && !all.some((c) => c.messageId === id));
            warnings.unshift(`${stopNote}（${changes.length}件の修正）までを確定しました。${left.length ? `メッセージ ${left.map((id) => `#${this.session.ids.indexOf(id) + 1}`).join(', ')} には修正が届いていません。` : ''}「続きから推敲」で残りを推敲できます。`);
            // The previous whole-range mode is only replayed from trusted local records.
            const oldRanges = (run.received ?? []).filter(e => e.range && e.regexed);
            const oldNumbers = new Set(oldRanges.map(e => e.num));
            resume = {
                sourceVersionId: run.sourceVersionId ?? run.baseVersionId,
                batches: run.batches,
                parts: run.parts ?? null,
                partBase: run.partBase ?? null,
                budget: run.budget ?? null,
                batchIndex: run.batchIndex,
                // The edits of the batch that was running (replayed by "continue").
                current: [...oldRanges, ...(run.batchChanges ?? []).map((c) => ({
                    num: this.session.ids.indexOf(c.messageId) + 1, before: c.before, after: c.after, reason: c.reason ?? '',
                })).filter(e => !oldNumbers.has(e.num))],
                edits: (continued ? changes : all).map((c) => ({ num: this.session.ids.indexOf(c.messageId) + 1, before: c.before, after: c.after, reason: c.reason ?? '' })),
            };
        }
        const newIds = this.session.ids.filter((id) => texts[id] !== head[id]);
        if (continued && !newIds.length && complete) {
            // Nothing more to change: the version is complete as it is.
            await this.session.updateHeadVersion(texts, { stats: { ...(continued.stats ?? {}), complete: true }, resume: undefined, warnings });
            st.viewRef = 'draft';
            st.baseRef = 'prev';
            st.diffOn = true;
            this.resultEl.hidden = true;
            toast('success', `${versionLabel(continued)} の推敲が完了しました（追加の修正はありませんでした）。`);
            return continued;
        }
        if (!newIds.length) {
            await this.session.resetDraft();
            this.showResult({ kind: 'nochange', warnings, raw });
            toast('info', 'AIによる変更はありませんでした。本文はそのままです。');
            return null;
        }
        // A continued version is compared with the version before it.
        const before = continued?.parentId && this.session.getVersion(continued.parentId) ? await this.session.getTexts(continued.parentId) : head;
        const changedIds = continued ? this.session.ids.filter((id) => texts[id] !== before[id]) : newIds;
        const perMessage = [];
        for (const id of changedIds) {
            // Computed once here and reused by the diff view (cached).
            perMessage.push({ messageId: id, oldText: before[id], newText: texts[id], hunks: this.diffOf(before[id], texts[id]).hunks });
            await new Promise((r) => setTimeout(r, 0));
        }
        const coverage = reasonCoverage(perMessage, changes);
        const version = continued ? await this.session.updateHeadVersion(texts, {
            changes,
            warnings,
            stats: {
                changedMessages: changedIds.length, hunks: coverage.total, reasonsMatched: coverage.matched,
                edits: changes.length, requests: (continued.stats?.requests ?? 0) + (run.requests ?? 0), resumes: (continued.stats?.resumes ?? 0) + (run.resumes ?? 0), complete,
            },
            durationMs: (continued.durationMs ?? 0) + (run.durationMs ?? 0),
            requestLog: [...(continued.requestLog ?? []), ...(run.requestLog ?? [])].filter((e) => e.ok),
            resume: resume ?? undefined,
        }) : await this.session.addVersion(texts, {
            type: 'ai',
            method: run.method,
            instruction: run.instruction,
            target: { mode: run.targetIds.length === this.session.ids.length ? 'all' : 'partial', messageIds: [...run.targetIds] },
            changes,
            warnings,
            stats: {
                changedMessages: changedIds.length, hunks: coverage.total, reasonsMatched: coverage.matched,
                edits: changes.length, requests: run.requests ?? 0, resumes: run.resumes ?? 0, complete,
            },
            durationMs: run.durationMs ?? 0,
            requestLog: (run.requestLog ?? []).filter((e) => e.ok),
            ...(resume ? { resume } : {}),
        });
        st.viewRef = 'draft';
        st.baseRef = 'prev';
        st.diffOn = true;
        st.hunkCursor = -1;
        this.showResult({ kind: 'ok', version, coverage, warnings, changedIds, raw, updated: Boolean(continued) });
        const missing = coverage.total - coverage.matched;
        toast(complete ? 'success' : 'info', `${versionLabel(version)} を${continued ? '更新' : '作成'}しました：${changedIds.length}件のメッセージ・${coverage.total}箇所を変更${complete ? '' : '（途中まで）'}。`);
        if (!changes.some((c) => c.reason)) toast('warning', 'AIから変更理由を取得できませんでした。差分は表示されますが、理由は「取得できませんでした」と表示されます。');
        else if (missing > 0) toast('warning', `${missing}箇所の変更について、変更理由を取得できませんでした。`);
        if (warnings.length) toast('warning', warnings.slice(0, 3).join('\n') + (warnings.length > 3 ? `\n…ほか${warnings.length - 3}件` : ''));
        return version;
    }

    /** Panel shown while an interrupted refinement waits for a decision. */
    renderPending() {
        const run = this.session.pendingRun;
        if (!run || this.state.running) {
            if (this.resultEl.classList.contains('sv-result--pending')) this.resultEl.hidden = true;
            return;
        }
        const n = runChangeCount(run);
        const title = run.continuesVersionId && !n ? '続きの推敲が止まりました' : !n && !(run.batchIndex > 0) && !run.received?.length ? 'AIの応答から修正を読み取れませんでした' : run.status === 'cancelled' ? '推敲を中断しました' : '推敲が途中で止まりました';
        const why = run.status === 'running' ? '前回、推敲中にページが閉じられたか再読み込みされました。' : run.error;
        this.resultEl.hidden = false;
        this.resultEl.className = 'sv-result sv-result--pending';
        this.resultEl.replaceChildren(...[
            h('div.sv-result__title.is-warn', null, icon('fa-circle-pause'), title),
            why ? h('p.sv-small', null, why) : null,
            n || run.batchIndex > 0
                ? h('p.sv-small', null, `受信した${n}件の修正は本文に反映済みです（まだ履歴には確定していません）。`,
                    run.batches.length > 1 ? ` ${run.batchIndex + 1}/${run.batches.length}回目の途中です。` : '')
                : run.continuesVersionId
                    ? h('p.sv-small', null, `${versionLabel(this.session.getVersion(run.continuesVersionId) ?? { number: '?' })} の続きの推敲です。まだ新しい修正は届いていません。`)
                    : h('p.sv-small', null, `受信した応答（${(run.response?.text?.length ?? 0).toLocaleString()}文字${run.response?.reasoning ? `・推論 ${run.response.reasoning.length.toLocaleString()}文字` : ''}）は保存してあります。本文はまだ変更されていません。`),
            h('div.sv-result__actions', null,
                button(n || run.batchIndex > 0 || run.received?.length ? '続きから再開' : 'もう一度実行', { size: 'sm', icon: 'fa-play', variant: 'primary', onClick: () => this.resumeRun() }),
                run.response?.text || run.response?.reasoning ? button('応答から修正を取り込み直す', { size: 'sm', icon: 'fa-file-import', onClick: () => this.reimportPending() }) : null,
                n || run.batchIndex > 0 ? button('ここまでで確定', { size: 'sm', icon: 'fa-check', onClick: () => this.commitPending() }) : null,
                button('取り消す', { size: 'sm', icon: 'fa-rotate-left', variant: 'danger', onClick: () => this.discardPending() }),
                run.response || this.lastRaw ? button('AIの応答を表示', {
                    size: 'sm', icon: 'fa-code',
                    onClick: () => this.showRaw(run.response?.text ?? this.lastRaw, run.response?.reasoning ?? this.lastReasoning, run.response?.error ?? run.error),
                }) : null,
            ),
            h('p.sv-muted.sv-small', null, n || run.batchIndex > 0
                ? '再開すると、同じ内容と受信済みの修正をAIに送り、その続きだけを出力させます。'
                : '「もう一度実行」は同じ内容を最初から送り直します。保存した応答に修正が見つかれば、シーンを開いたときに自動で取り込みます。'),
        ].filter(Boolean));
    }

    /** How long a started stream may stay silent before it counts as dropped. */
    stallMs() {
        const v = Number(this.settings.stallSeconds);
        return (Number.isFinite(v) && v > 0 ? v : 90) * 1000;
    }

    /**
     * Records the request that just ended. Kept with the version: successful
     * requests only, with the seconds of the attempt that succeeded (Tool
     * Delivery's earlier attempts and waits left out). A failed request is
     * kept only for the size hint, with its longest single attempt.
     */
    logRequest(run, ok, err = null, sizes = null) {
        const m = this.requestMeasure;
        if (!m) return;
        this.requestMeasure = null;
        const total = (Date.now() - m.sentAt) / 1000;
        const td = toolDeliveryRecord();
        const retry = td && td.id > m.tdId ? td.retry : null;
        const entry = { at: Date.now(), chars: m.chars, seconds: ok ? successSeconds(total, retry) : longestAttemptSeconds(total, retry), ok };
        if (m.batch) entry.batch = m.batch;
        if (m.cont) entry.cont = true;
        if (m.gio) entry.gio = m.gio;
        // What the AI wrote: the answer and its reasoning (characters).
        if (sizes) {
            entry.out = sizes.out ?? 0;
            entry.reasoning = sizes.reasoning ?? 0;
        }
        if (!ok && err) entry.error = truncate(String(err.message ?? err).split('\n')[0], 100);
        if (ok) (run.requestLog ??= []).push(entry);
        this.lastMeasure = entry;
        // The latest request of the scene, successful or not (saved with the scene).
        this.scene.lastRequest = entry;
        delete this.scene.lastFailedRequest;
    }

    /**
     * The requests of one refinement (a version, or the pending run): each
     * with characters sent, seconds and result. Versions made before 1.9.9
     * have no per-request record; their totals are shown instead.
     */
    renderRequestLog(v) {
        const log = Array.isArray(v.requestLog) ? v.requestLog : null;
        const row = (e, i) => h('li', null,
            `${e.batch ? `分割 ${e.batch}` : `${i + 1}回目`}${e.cont ? '（自動の続き）' : ''} · ${formatDate(e.at)} · 入力 ${e.chars.toLocaleString()}文字`
            + (e.out != null ? ` · 出力 ${e.out.toLocaleString()}文字` : '')
            + (e.reasoning != null ? ` · 推論 ${e.reasoning.toLocaleString()}文字` : '')
            + ` · ${e.seconds}秒` + (e.gio ? ` · ${gioSummary(e.gio)}` : ''));
        if (log?.length) {
            return h('details.sv-ver__details', v.open ? { open: true } : null,
                h('summary', null, `成功した依頼の記録（${log.length}回・${successTotal(log)}秒）`),
                h('ul.sv-reasons', null, log.map(row)));
        }
        // Older versions: totals, and the characters of the targeted text before the refinement.
        const sizeEl = h('span', null, '…');
        const el = h('details.sv-ver__details', null,
            h('summary', null, '依頼の記録'),
            h('ul.sv-reasons', null,
                h('li', null, '推敲範囲: ', sizeEl),
                h('li.sv-muted', null, '成功した依頼の文字数・秒数は、1.9.11 以降の推敲から記録されます。')));
        el.addEventListener('toggle', async () => {
            if (!el.open || sizeEl.dataset.done) return;
            sizeEl.dataset.done = '1';
            try {
                const source = v.resume?.sourceVersionId ?? v.parentId;
                const texts = source ? await this.session.getTexts(source) : null;
                const ids = (v.target?.messageIds ?? this.session.ids).filter((id) => this.session.ids.includes(id));
                sizeEl.textContent = texts ? `${ids.reduce((n, id) => n + String(texts[id] ?? '').length, 0).toLocaleString()}文字` : '不明';
            } catch {
                sizeEl.textContent = '不明';
            }
        });
        return el;
    }

    /** Characters of target text per request (0 = no splitting). */
    batchBudget() {
        const v = Number(this.settings.batchChars);
        return Number.isFinite(v) && v >= 0 ? v : 0;
    }

    /**
     * Where a piece of a long message is in the text it is refined from. The
     * earlier pieces only changed the text before it, so the piece and all
     * that follows are the same as in the text before the run.
     * @returns {{id:string,start:number,end:number,index:number,count:number}}
     */
    partRange(piece, headText, baseText) {
        const tail = headText.length - piece.start;
        const start = baseText.length - tail;
        if (start < 0 || baseText.slice(start) !== headText.slice(piece.start)) {
            throw new Error(`メッセージ #${this.session.ids.indexOf(piece.id) + 1} の ${piece.index + 1}/${piece.count} 番目の部分を本文の中で特定できませんでした。`);
        }
        return { id: piece.id, start, end: start + (piece.end - piece.start), index: piece.index, count: piece.count };
    }

    /** Before a piece of a long message starts: keeps the message as the earlier pieces left it. */
    notePartBase(run) {
        const piece = run.parts?.[run.batchIndex] ?? null;
        run.partBase = piece && piece.start > 0 ? { id: piece.id, text: this.session.draft[piece.id] ?? '' } : null;
    }

    /** The texts as they are sent (after the prompt regex, when it is on). */
    async sentTexts(texts) {
        if (this.settings.applyRegex === false) return texts;
        return (await regexPromptTexts(this.scene, texts)).texts;
    }

    /** The batch size an interrupted run was split for (null: unknown). */
    plannedBudget(run) {
        if (run.budget != null) return run.budget;
        return run.batches.length > 1 ? null : 0;
    }

    /**
     * What is left of an interrupted run, split for the current batch size.
     * @returns {Promise<{batches: string[][], parts: any[], chars: number}>}
     */
    async remainingPlan(run) {
        const head = run.sourceVersionId ? await this.session.getTexts(run.sourceVersionId) : this.session.headTexts;
        return replanRemaining({
            batches: run.batches, parts: run.parts ?? null, batchIndex: run.batchIndex,
            hasEdits: (run.received?.length ?? 0) > 0, head, draft: this.session.draft, budget: this.batchBudget(),
            sent: await this.sentTexts(head),
            completedIds: new Set(run.received.filter(e => e.range && e.regexed).map(e => this.scene.messages[e.num - 1]?.id).filter(Boolean)),
        });
    }

    /**
     * When the batch size was changed after a run stopped, what is left is
     * split again. The edits received so far are kept as they are.
     */
    async replanIfChanged(run) {
        const budget = this.batchBudget();
        if (this.plannedBudget(run) === budget) return false;
        const plan = await this.remainingPlan(run);
        const b = run.batchIndex;
        run.changes.push(...(run.batchChanges ?? []));
        run.warnings.push(...(run.batchWarnings ?? []));
        run.received = [];
        run.batchChanges = [];
        run.batchWarnings = [];
        run.batches = [...run.batches.slice(0, b), ...plan.batches];
        run.parts = [...(run.parts ?? run.batches.map(() => null)).slice(0, b), ...plan.parts];
        run.budget = budget;
        this.notePartBase(run);
        return true;
    }

    /**
     * Builds the request exactly as it will be sent (also used by the preview).
     */
    resumePrompt(applier) {
        const positions = [];
        this.scene.messages.forEach(({ id }, i) => {
            if (applier.completed.has(i + 1)) return;
            for (const span of applier.spans.get(id) ?? []) positions.push([i + 1, span.start, span.end]);
        });
        return continuationMessages([...applier.completed], positions);
    }

    completedContext(applier, part) {
        if (part) return null; // The current part's original coordinates must remain fixed.
        return Object.fromEntries([...applier.completed].map(n => {
            const id = this.scene.messages[n - 1].id;
            return [id, applier.build(id).text];
        }));
    }

    async buildRequest({ targetIds, instruction, baseTexts, method = this.state.method, part = null, completedTexts = null }) {
        // Messages go through SillyTavern's regex scripts exactly as in a normal chat prompt.
        const regex = this.settings.applyRegex === false
            ? { texts: baseTexts, changedIds: [], available: false }
            : await regexPromptTexts(this.scene, baseTexts);
        // The piece of a long message refined by this request, located in the text as sent.
        let sentPart = null;
        if (part) {
            const raw = baseTexts[part.id] ?? '';
            const sent = regex.texts[part.id] ?? raw;
            const range = mapRawRange(raw, sent, part.start, part.end);
            sentPart = { ...part, sent: range, text: sent.slice(range[0], range[1]) };
        }
        const completed = completedTexts && Object.keys(completedTexts).length
            ? (this.settings.applyRegex === false ? completedTexts
                : (await regexPromptTexts(this.scene, { ...baseTexts, ...completedTexts })).texts)
            : null;
        const viewTexts = { ...regex.texts };
        if (completed) for (const id of Object.keys(completedTexts)) viewTexts[id] = completed[id];
        const input = {
            scene: this.scene, texts: viewTexts, targetIds, method, instruction, part: sentPart,
            settings: { systemPrompt: this.settings.systemPrompt, autoGuide: this.settings.autoGuide },
            format: this.settings.sceneFormat || 'history',
        };
        const bodies = [];
        const { taskText, history } = buildPrompt({ ...input, mapBody: text => { bodies.push(text); return text; } });
        const responseLength = pickResponseLength(Number(this.settings.responseLength) || 0);
        const profileId = this.activeProfileId();
        const ctx = globalThis.SillyTavern.getContext();
        // A profile's api is a connection name (openai, claude, koboldcpp, ooba…), mapped to its API type by SillyTavern.
        const usesChatCompletion = profileId ? profileUsesChatCompletion(profileId) : ctx.mainApi === 'openai';
        const preset = usesChatCompletion ? resolvePreset(this.settings.preset, profileId) : null;
        const markers = preset ? await gatherMarkerData(this.scene) : null;
        const layout = this.settings.promptLayout || 'standard';
        const presetMessages = presetPromptMessages(preset?.data, markers);
        const messages = assembleMessages({ preset: presetMessages, history, taskText, layout });
        const prepareRefinement = makeRefinementBridge({
            bodies, messages,
            compose: mapBody => {
                const encoded = buildPrompt({ ...input, mapBody });
                return assembleMessages({ preset: presetMessages, history: encoded.history, taskText: encoded.taskText, layout });
            },
        });
        const streamSetting = this.settings.stream || 'auto';
        const stream = usesChatCompletion && (streamSetting === 'on' || (streamSetting === 'auto' && streamingDefault()));
        // A named preset (not the live one) contributes its sampling settings too.
        const presetData = !profileId && !preset?.live && this.settings.preset && this.settings.preset !== PRESET_CURRENT ? preset?.data ?? null : null;
        // Optional: how much the model should think for refinement.
        // The preset's "Reasoning Effort" (SillyTavern does not send it to Custom endpoints itself).
        const presetEffort = usesChatCompletion ? (preset?.data?.reasoning_effort ?? ctx.chatCompletionSettings?.reasoning_effort ?? '') : '';
        const effort = presetReasoningEffort(presetEffort);
        const source = profileId ? (listProfiles().find((p) => p.id === profileId)?.api || '') : (ctx.chatCompletionSettings?.chat_completion_source || '');
        const includeBody = preset?.data?.custom_include_body ?? ctx.chatCompletionSettings?.custom_include_body ?? '';
        const extraPayload = await reasoningPayload(effort, { source, includeBody });
        // Reply through the tool-delivery extension's write_reply (Chat Completion only).
        const toolDelivery = usesChatCompletion && Boolean(toolDeliveryMark());
        return { part: sentPart, messages, prepareRefinement, profileId, stream, presetData, responseLength, presetName: preset?.name ?? null, toolDelivery, promptTexts: regex.texts, regexChanged: regex.changedIds.length, extraPayload, reasoningEffort: effort, presetEffort, source, presetLive: Boolean(preset?.live), livePreset: Boolean(preset?.live) && (!profileId || source === ctx.chatCompletionSettings?.chat_completion_source) };
    }

    /** Shows the messages that would be sent for the current settings. */
    async previewRequest() {
        try {
            const run = this.session.pendingRun;
            let req;
            let batches;
            if (run) {
                // What "resume" would send.
                batches = run.batches;
                req = await this.buildBatchRequest(run, run.batchIndex);
                const completedTexts = this.completedContext(req.applier, req.part);
                if (completedTexts && Object.keys(completedTexts).length) {
                    const fresh = await this.buildRequest({ targetIds: req.ids, instruction: run.instruction,
                        baseTexts: req.applier.rawTexts, method: run.method, part: req.part, completedTexts });
                    req.messages = fresh.messages;
                }
                req.messages = [...req.messages, ...this.resumePrompt(req.applier)];
            } else {
                const targetIds = this.targetIds();
                const baseTexts = { ...this.session.draft };
                const plan = planBatches(targetIds, baseTexts, this.batchBudget(), await this.sentTexts(baseTexts));
                batches = plan.batches;
                const piece = plan.parts[0];
                const part = piece ? this.partRange(piece, baseTexts[piece.id] ?? '', baseTexts[piece.id] ?? '') : null;
                req = await this.buildRequest({ targetIds: batches[0] ?? targetIds, instruction: this.state.instruction.trim(), baseTexts, part });
            }
            const total = req.messages.reduce((n, m) => n + m.content.length, 0);
            const body = h('div.sv-preview-req', null,
                h('p.sv-muted.sv-small', null,
                    run ? '続きから再開するときの送信内容 · ' : '',
                    !run && batches.length > 1 ? `${batches.length}回に分けて送信します（以下は1回目） · ` : '',
                    `${req.messages.length}件のメッセージ · 約${total.toLocaleString()}文字 · ${req.stream ? 'ストリーミング' : '一括受信'}`,
                    ` · 正規表現 ${this.settings.applyRegex === false ? 'オフ' : `適用（${req.regexChanged}件のメッセージに作用）`}`,
                    req.presetName ? ` · プリセット「${req.presetName}」${req.presetLive ? '（SillyTavern で開いている現在の内容）' : '（保存済みの内容）'}` : ' · プリセットなし',
                    req.presetEffort ? ` · 推論の強さ（プリセット）: ${req.presetEffort}${req.source === 'custom' && req.reasoningEffort ? ` → reasoning_effort: ${req.reasoningEffort} を送信` : ''}` : '',
                    req.toolDelivery ? ' · Tool Delivery 拡張の write_reply で受け取り（Function calling が有効な接続のみ）' : ''),
                h('p.sv-muted.sv-small', null, 'ここは変換前のプレビューです。AI推敲でGIOが適用されたかは、実行後に「前回の依頼」で確認できます。'),
                ...req.messages.map((m) => h('details.sv-preview-req__msg', null,
                    h('summary', null, h('span.sv-badge', null, m.role), ` ${truncate(m.content.replace(/\s+/g, ' '), 80)}`),
                    h('pre.sv-preview-req__text', null, m.content))),
            );
            openDialog({ title: '送信内容の確認', body, width: 'min(860px, 96vw)', actions: [{ label: '閉じる', variant: 'primary', value: null }] });
        } catch (err) {
            toast('error', err.message, { title: '送信内容を作成できません' });
        }
    }

    cancelRefine() {
        if (!this.abort) return;
        // Profile / Chat Completion requests honour the abort signal directly.
        if (!routeIsAbortable(this.currentProfileId)) requestStop();
        this.abort.abort();
    }

    /** Selected Connection Manager profile id, or null for the current connection. */
    activeProfileId() {
        const id = this.settings.connectionProfile;
        if (!id || id === CONNECTION_CURRENT) return null;
        if (!listProfiles().some((p) => p.id === id)) {
            throw new Error('SceneVault の設定で選択した接続プロファイルが見つかりません。設定を確認してください。');
        }
        return id;
    }

    rememberInstruction(text) {
        const list = (this.settings.recentInstructions ?? []).filter((x) => x !== text);
        list.unshift(text);
        this.settings.recentInstructions = list.slice(0, 8);
        this.app.deps.saveSettings();
    }

    /** One line about how the last reply arrived (streaming timeline). */
    streamSummary() {
        const st = this.streamStats;
        if (!st) return '';
        const sec = (ms) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)}秒`);
        if (!st.stream) return `ストリーミングなし（一括受信） · ${st.chars.toLocaleString()}文字`;
        return [
            `応答開始 ${sec(st.firstChunk)}`,
            st.reasoning ? `推論 ${st.reasoning.toLocaleString()}文字` : null,
            `本文の受信開始 ${sec(st.firstText)}`,
            `最初の修正 ${sec(st.firstEdit)}`,
            `受信 ${st.chars.toLocaleString()}文字 / ${st.chunks <= 1 ? '一括で到着' : `${st.chunks}回に分けて到着`}`,
        ].filter(Boolean).join(' · ');
    }

    /** Says why edits did not appear one by one, when the reply came in one piece. */
    explainStreaming() {
        const st = this.streamStats;
        if (!st) return;
        if (!st.stream) {
            toast('info', 'ストリーミングがオフのため、応答全体を受け取ってからまとめて反映しました。SceneVault の設定「ストリーミング」をオンにすると、届いた修正から順に反映されます。');
        } else if (st.chars > 400 && st.chunks <= 3) {
            toast('warning', `応答が${st.chunks}回でまとめて届いたため、修正を1件ずつ反映できませんでした。`, { title: 'ストリーミングされませんでした' });
        }
    }

    showResult(r) {
        this.state.lastResult = r;
        const reasoning = this.lastReasoning;
        const showRaw = r.raw || reasoning ? button('AIの応答を表示', { size: 'sm', icon: 'fa-code', onClick: () => this.showRaw(r.raw ?? '', reasoning, r.kind === 'error' ? r.message : '') }) : null;
        let content;
        if (r.kind === 'ok') {
            const missing = r.coverage.total - r.coverage.matched;
            content = [
                h('div.sv-result__title.is-ok', null, icon('fa-circle-check'), `${versionLabel(r.version)} を${r.updated ? '更新' : '作成'}`),
                h('div.sv-result__stats', null,
                    h('span', null, h('b', null, String(r.changedIds.length)), '件のメッセージ'),
                    h('span', null, h('b', null, String(r.coverage.total)), '箇所の変更'),
                    h('span', { class: missing ? 'is-warn' : undefined }, '理由 ', h('b', null, `${r.coverage.matched}/${r.coverage.total}`))),
                this.streamSummary() ? h('p.sv-muted.sv-small', null, this.streamSummary()) : null,
                h('div.sv-result__actions', null,
                    this.canContinueVersion(r.version) ? button('続きから推敲', { size: 'sm', icon: 'fa-play', variant: 'primary', onClick: () => this.continueVersion(r.version) }) : null,
                    button('最初の変更へ', { size: 'sm', icon: 'fa-arrow-down', onClick: () => { this.state.hunkCursor = -1; this.navigate(1, true); } }),
                    showRaw,
                    button('診断情報をコピー', { size: 'sm', icon: 'fa-copy', onClick: () => this.copyDiagnostics({ message: '(success)', raw: r.raw }) })),
            ];
        } else if (r.kind === 'nochange') {
            content = [h('div.sv-result__title', null, icon('fa-circle-info'), '変更はありませんでした'), h('div.sv-result__actions', null, showRaw)];
        } else {
            const said = String(r.raw ?? '').trim();
            content = [
                h('div.sv-result__title.is-error', null, icon('fa-circle-xmark'), '推敲に失敗しました'),
                h('p.sv-small', null, r.message),
                said ? h('div.sv-result__said', null, h('div.sv-muted.sv-small', null, 'AIの応答（先頭）:'), h('pre', null, truncate(said, 400))) : null,
                h('p.sv-muted.sv-small', null, '本文は変更されていません。'),
                h('div.sv-result__actions', null, showRaw,
                    button('送信内容を確認', { size: 'sm', icon: 'fa-eye', onClick: () => this.previewRequest() }),
                    button('診断情報をコピー', { size: 'sm', icon: 'fa-copy', onClick: () => this.copyDiagnostics(r) })),
            ];
        }
        const warn = r.warnings?.length ? h('ul.sv-result__warnings', null, r.warnings.map((w) => h('li', null, w))) : null;
        this.resultEl.hidden = false;
        this.resultEl.className = `sv-result sv-result--${r.kind}`;
        this.resultEl.replaceChildren(...[...content, warn].filter(Boolean));
    }

    /** Copies a privacy-safe summary of the failed request (no keys, URLs or scene text). */
    async copyDiagnostics(r) {
        const ctx = globalThis.SillyTavern?.getContext?.() ?? {};
        const cc = ctx.chatCompletionSettings ?? {};
        const req = this.lastRequest ?? {};
        let stVersion = '?';
        try {
            const v = await (await fetch('/version')).json();
            stVersion = `${v.pkgVersion ?? '?'}${v.gitBranch ? ` (${v.gitBranch})` : ''}`;
        } catch { /* ignore */ }
        const lines = [
            `SceneVault: ${globalThis.SceneVault?.version ?? '?'}`,
            `SillyTavern: ${stVersion}`,
            `API: ${ctx.mainApi ?? '?'} / source: ${cc.chat_completion_source ?? '?'} / model: ${(() => { try { return ctx.getChatCompletionModel?.(cc) ?? '?'; } catch { return '?'; } })()}`,
            `reverse proxy: ${cc.reverse_proxy ? 'yes' : 'no'} / post-processing: ${cc.custom_prompt_post_processing || 'none'}`,
            `profile: ${req.profileId ? 'yes' : 'no'} / preset: ${req.presetName ?? 'none'} / layout: ${this.settings.promptLayout || 'standard'}`,
            `batch: ${this.batchBudget() || 'none'} chars / scene format: ${this.settings.sceneFormat || 'history'} / regex: ${this.settings.applyRegex === false ? 'off' : `on (${req.regexChanged ?? 0} msgs changed)`} / stream: ${req.stream ? 'on' : 'off'} / response length: ${req.responseLength ?? 'preset'} / notify extensions: ${this.settings.notifyExtensions ? 'on' : 'off'}`,
            `tool delivery: ${req.toolDelivery ? `on (Tool Delivery ${globalThis.ToolDelivery?.version ?? '?'})` : 'off'}`,
            `messages: ${(req.messages ?? []).map((m) => `${m.role}(${m.content.length})`).join(' → ')}`,
            `error: ${r.message}`,
            `reasoning effort: preset ${req.presetEffort || '-'} → ${req.reasoningEffort || 'not sent'}${req.extraPayload && Object.keys(req.extraPayload).length ? ` (${Object.keys(req.extraPayload).join(', ')})` : ''}`,
            `stream timeline: ${this.streamSummary() || '(none)'}`,
            `reasoning: ${(this.lastReasoning ?? '').length} chars / contains <edit>: ${/<edit\b/i.test(this.lastReasoning ?? '') ? 'yes' : 'no'}`,
            `AI response head: ${truncate(String(r.raw ?? '').replace(/\s+/g, ' '), 300) || '(none)'}`,
        ];
        const text = lines.join('\n');
        try {
            await navigator.clipboard.writeText(text);
            toast('success', '診断情報をコピーしました。APIキーやシーン本文は含まれていません。');
        } catch {
            openDialog({ title: '診断情報', body: h('textarea.sv-input.sv-textarea.sv-raw', { readonly: true, value: text, rows: 12 }), actions: [{ label: '閉じる', variant: 'primary', value: true }] });
        }
    }

    /**
     * Shows what the AI sent: its reasoning and its answer, separately.
     * @param {string} text      answer field
     * @param {string} reasoning reasoning field
     * @param {string} [stopped] why the reply stopped, if it did
     */
    showRaw(text, reasoning = this.lastReasoning, stopped = '') {
        const area = (value) => h('textarea.sv-input.sv-textarea.sv-raw', { readonly: true, value, rows: 12, spellcheck: false });
        const copy = (value) => button('コピー', {
            size: 'sm', icon: 'fa-copy',
            onClick: async () => {
                try {
                    await navigator.clipboard.writeText(value);
                    toast('success', 'コピーしました。');
                } catch {
                    toast('error', 'コピーできませんでした。テキスト欄から選択してコピーしてください。');
                }
            },
        });
        const section = (title, value, empty) => h('section.sv-rawsec', null,
            h('div.sv-rawsec__head', null, h('b', null, title), h('span.sv-muted.sv-small', null, `${(value ?? '').length.toLocaleString()}文字`), h('span.sv-msg__spacer'), value ? copy(value) : null),
            value ? area(value) : h('p.sv-muted.sv-small', null, empty));
        const body = h('div.sv-rawview', null,
            stopped ? h('p.sv-small.sv-rawview__stopped', null, icon('fa-scissors'), ` 受信は末尾で途切れています：${truncate(stopped.split('\n')[0], 160)}`) : null,
            section('推論（reasoning）', reasoning,
                '推論は受信していません。接続先が推論を送っていないか（送らない設定・非公開の推論）、推論が下の本文に含まれています。'),
            section('本文（answer）', text, '本文は受信していません。'),
            h('p.sv-muted.sv-small', null, '推論は、接続先が推論欄（reasoning_content / reasoning）で送ってきたものです。SillyTavern の「思考を表示」の設定に関係なく受信しています。'),
        );
        openDialog({
            title: 'AIの応答（生データ）',
            body,
            width: 'min(860px, 96vw)',
            actions: [{ label: '閉じる', variant: 'primary', value: true }],
        });
    }

    /* -------------------------------------------------------------------- */
    /* Lifecycle                                                             */
    /* -------------------------------------------------------------------- */

    async dispose() {
        if (this.state.running) {
            const ok = await confirmDialog({ title: '推敲中です', message: '推敲を中断して閉じますか？受信済みの修正は保存され、次に開いたときに続きから再開できます。', confirmLabel: '中断して閉じる', danger: true });
            if (!ok) return false;
            this.cancelRefine();
        }
        closePopover();
        try {
            await this.session.flush();
            await this.session.commitManual('編集の確定');
        } catch (err) {
            const ok = await confirmDialog({
                title: '保存に失敗しました',
                message: `編集内容を保存できませんでした（${err.message}）。閉じると直近の変更が失われる可能性があります。閉じますか？`,
                confirmLabel: '閉じる',
                danger: true,
            });
            if (!ok) return false;
        }
        this.unsubSave?.();
        this.renderHistoryDebounced.cancel();
        return true;
    }
}

function autoSize(ta) {
    if (!ta.isConnected) return;
    const keep = ta.closest('.sv-editor__main');
    const top = keep?.scrollTop;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight + 2}px`;
    if (keep && keep.scrollTop !== top) keep.scrollTop = top;
}

/**
 * Sizes many textareas with a single layout pass (sizing them one by one
 * forces a full layout per textarea, which freezes long scenes).
 */
const pendingSizes = new Set();
let sizeFrame = 0;
function queueAutoSize(ta) {
    pendingSizes.add(ta);
    if (sizeFrame) return;
    sizeFrame = requestAnimationFrame(() => {
        sizeFrame = 0;
        const list = [...pendingSizes].filter((t) => t.isConnected);
        pendingSizes.clear();
        if (!list.length) return;
        const main = list[0].closest('.sv-editor__main');
        const top = main?.scrollTop;
        for (const t of list) t.style.height = 'auto';
        const heights = list.map((t) => t.scrollHeight);
        list.forEach((t, i) => (t.style.height = `${heights[i] + 2}px`));
        if (main && main.scrollTop !== top) main.scrollTop = top;
    });
}
