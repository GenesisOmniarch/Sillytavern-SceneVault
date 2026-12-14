/**
 * SceneVault — scene / version model.
 *
 * A scene keeps a fixed list of messages (user / AI turns). Each version is a
 * full snapshot of the message texts keyed by message id, so message
 * boundaries are always preserved. The "draft" is the live editor text; it is
 * autosaved continuously and committed as a "manual" version whenever another
 * operation (AI refinement, restore, closing the editor…) needs a clean head.
 */

import { uid, debounce, deepClone } from './util.js';

export const SCHEMA_VERSION = 1;

export const VERSION_TYPES = {
    original: { label: '原本', icon: 'fa-bookmark' },
    ai: { label: 'AI推敲', icon: 'fa-wand-magic-sparkles' },
    manual: { label: '手動編集', icon: 'fa-pen' },
    restore: { label: '復元', icon: 'fa-clock-rotate-left' },
    hunk: { label: '個別復元', icon: 'fa-rotate-left' },
    import: { label: 'インポート', icon: 'fa-file-import' },
};

export const ROLE_LABELS = { user: 'ユーザー', assistant: 'AI', system: 'システム' };

/**
 * Whether a chat message is SillyTavern's record of function tool calls
 * ("Tool calls: …", a system message holding the calls' JSON). It is not
 * part of the story, so it is never saved into a scene.
 */
export function isToolCallRecord(msg) {
    return Array.isArray(msg?.extra?.tool_invocations);
}

/** Maps a SillyTavern chat message to a SceneVault role. */
export function roleOf(msg) {
    if (msg?.is_user) return 'user';
    const type = msg?.extra?.type;
    if (type === 'narrator' || type === 'comment' || type === 'assistant_note') return 'system';
    return 'assistant';
}

/**
 * Builds a new scene from selected chat messages. The chat itself is only read.
 * @param {object} p
 * @param {any[]} p.chat               SillyTavern chat array
 * @param {number[]} p.indices         selected message indices
 * @param {string} p.title
 * @param {string[]} p.tags
 * @param {object} p.source            descriptive source info
 */
export function createSceneFromChat({ chat, indices, title, tags, source }) {
    const sorted = [...new Set(indices)].filter((i) => chat[i] && !isToolCallRecord(chat[i])).sort((a, b) => a - b);
    if (!sorted.length) throw new Error('メッセージが選択されていません');
    const now = Date.now();
    const texts = {};
    const messages = sorted.map((idx, i) => {
        const msg = chat[idx];
        const id = `m${i + 1}`;
        texts[id] = String(msg.mes ?? '');
        return {
            id,
            role: roleOf(msg),
            name: String(msg.name ?? ''),
            sourceIndex: idx,
            sendDate: msg.send_date ?? null,
        };
    });
    const originalId = uid('v');
    const scene = {
        schema: SCHEMA_VERSION,
        id: uid('s'),
        title: title || '無題のシーン',
        tags: tags ?? [],
        createdAt: now,
        updatedAt: now,
        source: { ...source, messageIndices: sorted, savedAt: now },
        messages,
        headVersionId: originalId,
        draft: { texts: { ...texts }, updatedAt: now },
        versions: [{
            id: originalId,
            number: 1,
            type: 'original',
            createdAt: now,
            parentId: null,
            target: { mode: 'all', messageIds: messages.map((m) => m.id) },
            note: 'チャットから保存した原本',
            stats: { changedMessages: 0 },
        }],
    };
    return { scene, texts };
}

export function textsEqual(a, b, ids) {
    for (const id of ids) {
        if ((a?.[id] ?? '') !== (b?.[id] ?? '')) return false;
    }
    return true;
}

export function changedMessageIds(a, b, ids) {
    return ids.filter((id) => (a?.[id] ?? '') !== (b?.[id] ?? ''));
}

export function versionLabel(version) {
    if (!version) return '';
    return `v${version.number} ${VERSION_TYPES[version.type]?.label ?? version.type}`;
}

export function targetLabel(target, total) {
    if (!target) return '';
    if (target.mode === 'all') return '全体';
    return `部分（${target.messageIds?.length ?? 0}/${total}件）`;
}

/**
 * Live editing session for one scene.
 */
export class SceneSession {
    /**
     * @param {import('./storage.js').SceneStore} store
     * @param {any} scene
     */
    constructor(store, scene) {
        this.store = store;
        this.scene = scene;
        this.headTexts = null;
        this.saveState = 'saved';
        this.saveError = null;
        this.listeners = new Set();
        this.saveDebounced = debounce(() => this.persist(), 900);
    }

    get ids() {
        return this.scene.messages.map((m) => m.id);
    }

    get draft() {
        return this.scene.draft.texts;
    }

    get head() {
        return this.getVersion(this.scene.headVersionId);
    }

    onSaveState(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    setSaveState(state, error = null) {
        this.saveState = state;
        this.saveError = error;
        for (const fn of this.listeners) fn(state, error);
    }

    async load() {
        // Make sure every message has a draft text (defensive for imported data).
        for (const m of this.scene.messages) {
            if (typeof this.scene.draft.texts[m.id] !== 'string') this.scene.draft.texts[m.id] = '';
        }
        this.headTexts = { ...(await this.store.getVersionTexts(this.scene.id, this.scene.headVersionId)) };
        return this;
    }

    getVersion(id) {
        return this.scene.versions.find((v) => v.id === id) ?? null;
    }

    getVersionIndex(id) {
        return this.scene.versions.findIndex((v) => v.id === id);
    }

    async getTexts(versionId) {
        if (!versionId || versionId === 'draft') return this.draft;
        return this.store.getVersionTexts(this.scene.id, versionId);
    }

    isDirty() {
        return !textsEqual(this.draft, this.headTexts, this.ids);
    }

    setDraftText(messageId, text) {
        if (this.draft[messageId] === text) return;
        this.draft[messageId] = text;
        this.scene.draft.updatedAt = Date.now();
        this.scene.updatedAt = Date.now();
        this.setSaveState('pending');
        this.saveDebounced();
    }

    async persist() {
        this.saveDebounced.cancel();
        this.setSaveState('saving');
        try {
            await this.store.saveScene(this.scene);
            this.setSaveState('saved');
        } catch (err) {
            console.error('[SceneVault] autosave failed', err);
            this.setSaveState('error', err);
            throw err;
        }
    }

    /** Persists immediately if an autosave is waiting. */
    async flush() {
        if (this.saveDebounced.pending() || this.saveState === 'error') {
            await this.persist();
        }
    }

    async updateMeta({ title, tags }) {
        if (typeof title === 'string') this.scene.title = title.trim() || '無題のシーン';
        if (Array.isArray(tags)) this.scene.tags = tags;
        this.scene.updatedAt = Date.now();
        this.setSaveState('saving');
        try {
            await this.store.saveScene(this.scene, { immediateIndex: true });
            this.setSaveState('saved');
        } catch (err) {
            this.setSaveState('error', err);
            throw err;
        }
    }

    /**
     * Appends a version. The version text is written before the scene file so
     * a failure never leaves the scene pointing at missing data.
     */
    async addVersion(texts, meta) {
        const id = uid('v');
        const number = Math.max(0, ...this.scene.versions.map((v) => v.number)) + 1;
        const parentId = this.scene.headVersionId;
        const changed = changedMessageIds(this.headTexts, texts, this.ids);
        const version = {
            id,
            number,
            createdAt: Date.now(),
            parentId,
            stats: { changedMessages: changed.length },
            ...meta,
        };
        await this.store.putVersionTexts(this.scene.id, id, texts);

        const snapshot = deepClone({
            versions: this.scene.versions,
            head: this.scene.headVersionId,
            draft: this.scene.draft,
        });
        snapshot.pending = this.scene.pendingRun;
        delete this.scene.pendingRun;
        this.scene.versions.push(version);
        this.scene.headVersionId = id;
        this.scene.draft = { texts: { ...texts }, updatedAt: Date.now() };
        this.scene.updatedAt = Date.now();
        const prevHead = this.headTexts;
        this.headTexts = { ...texts };
        this.saveDebounced.cancel();
        this.setSaveState('saving');
        try {
            await this.store.saveScene(this.scene, { immediateIndex: true });
            this.setSaveState('saved');
        } catch (err) {
            // Roll back in-memory state so the UI never shows an unsaved version.
            this.scene.versions = snapshot.versions;
            this.scene.headVersionId = snapshot.head;
            this.scene.draft = snapshot.draft;
            if (snapshot.pending) this.scene.pendingRun = snapshot.pending;
            this.headTexts = prevHead;
            this.setSaveState('error', err);
            throw err;
        }
        return version;
    }

    /**
     * Replaces the text and details of the head version (a refinement that
     * continues the head version completes it instead of adding another).
     * Fields set to undefined in meta are removed.
     */
    async updateHeadVersion(texts, meta) {
        const version = this.getVersion(this.scene.headVersionId);
        if (!version) throw new Error('バージョンが見つかりません');
        const prevTexts = this.headTexts;
        const snapshot = deepClone({ version, draft: this.scene.draft });
        snapshot.pending = this.scene.pendingRun;
        await this.store.putVersionTexts(this.scene.id, version.id, texts);
        for (const [k, value] of Object.entries(meta)) {
            if (value === undefined) delete version[k];
            else version[k] = value;
        }
        version.updatedAt = Date.now();
        delete this.scene.pendingRun;
        this.scene.draft = { texts: { ...texts }, updatedAt: Date.now() };
        this.scene.updatedAt = Date.now();
        this.headTexts = { ...texts };
        this.saveDebounced.cancel();
        this.setSaveState('saving');
        try {
            await this.store.saveScene(this.scene, { immediateIndex: true });
            this.setSaveState('saved');
        } catch (err) {
            for (const k of Object.keys(version)) delete version[k];
            Object.assign(version, snapshot.version);
            this.scene.draft = snapshot.draft;
            if (snapshot.pending) this.scene.pendingRun = snapshot.pending;
            this.headTexts = prevTexts;
            await this.store.putVersionTexts(this.scene.id, version.id, prevTexts).catch(() => { });
            this.setSaveState('error', err);
            throw err;
        }
        return version;
    }

    /** Commits pending manual edits (if any) as a "manual" version. */
    async commitManual(note = '') {
        // The draft of an unfinished refinement holds AI edits, not manual ones.
        if (!this.isDirty() || this.pendingRun) return null;
        const changed = changedMessageIds(this.headTexts, this.draft, this.ids);
        return this.addVersion({ ...this.draft }, {
            type: 'manual',
            target: { mode: changed.length === this.ids.length ? 'all' : 'partial', messageIds: changed },
            note,
        });
    }

    async restoreVersion(versionId) {
        const source = this.getVersion(versionId);
        if (!source) throw new Error('バージョンが見つかりません');
        await this.commitManual('復元前の手動編集');
        const texts = { ...(await this.store.getVersionTexts(this.scene.id, versionId)) };
        if (textsEqual(texts, this.headTexts, this.ids)) return null;
        const changed = changedMessageIds(this.headTexts, texts, this.ids);
        return this.addVersion(texts, {
            type: 'restore',
            restoredFrom: versionId,
            target: { mode: changed.length === this.ids.length ? 'all' : 'partial', messageIds: changed },
            note: `${versionLabel(source)} を復元`,
        });
    }

    /**
     * Restores a single changed range of one message.
     * @param {string} messageId
     * @param {string} newText  full message text with the hunk reverted
     * @param {object} info     description of the reverted change
     */
    async restoreHunk(messageId, newText, info) {
        await this.commitManual('個別復元前の手動編集');
        const texts = { ...this.headTexts, [messageId]: newText };
        if (textsEqual(texts, this.headTexts, this.ids)) return null;
        return this.addVersion(texts, {
            type: 'hunk',
            target: { mode: 'partial', messageIds: [messageId] },
            note: info?.note ?? '変更箇所を個別に復元',
            hunk: info ?? null,
        });
    }

    /**
     * A refinement that stopped before it finished (stream failure, cancel,
     * crash). Its edits are already in the draft; it can be resumed, kept or
     * discarded. Only valid while the head is still the version it started from.
     */
    get pendingRun() {
        const run = this.scene.pendingRun;
        if (!run || run.baseVersionId !== this.scene.headVersionId) return null;
        // Nothing received yet (not even an unreadable reply): nothing to resume.
        if (!run.received?.length && !(run.batchIndex > 0) && !run.response?.text?.trim() && !run.response?.reasoning?.trim()) return null;
        return run;
    }

    /** Stores (or clears) the pending refinement. */
    async setPendingRun(run, { save = true } = {}) {
        if (run) this.scene.pendingRun = run;
        else delete this.scene.pendingRun;
        if (save) await this.persist();
    }

    /** Puts the draft back to the head version (discards unsaved changes). */
    async resetDraft() {
        this.scene.draft = { texts: { ...this.headTexts }, updatedAt: Date.now() };
        delete this.scene.pendingRun;
        await this.persist();
    }

    /** Previous version relative to the text currently shown as "current". */
    previousVersionId() {
        if (this.isDirty()) return this.scene.headVersionId;
        const idx = this.getVersionIndex(this.scene.headVersionId);
        return idx > 0 ? this.scene.versions[idx - 1].id : this.scene.headVersionId;
    }
}
