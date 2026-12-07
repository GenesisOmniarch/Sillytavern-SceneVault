/**
 * SceneVault — persistence layer.
 *
 * Two interchangeable backends are provided:
 *  - ServerFileBackend: JSON files in the SillyTavern user's "files" directory
 *    (data/<user>/user/files) through SillyTavern's own /api/files endpoints.
 *    Survives restarts, is shared between browsers and is included in normal
 *    SillyTavern data backups. This is the default.
 *  - BrowserBackend: IndexedDB in the current browser. Used as a fallback when
 *    the server endpoints are not available.
 *
 * Layout (one logical "file" per key):
 *   scenevault-index.json                    lightweight list of scenes
 *   scenevault-scene-<sceneId>.json          scene metadata, draft, version list
 *   scenevault-ver-<sceneId>-<versionId>.json  immutable text of one version
 *
 * Version texts are written once and never rewritten, so autosaving the draft
 * only ever rewrites the (small) scene file.
 */

import { utf8ToBase64, deepClone } from './util.js';

export const INDEX_FILE = 'scenevault-index.json';
export const sceneFile = (sceneId) => `scenevault-scene-${sceneId}.json`;
export const versionFile = (sceneId, versionId) => `scenevault-ver-${sceneId}-${versionId}.json`;

export class ServerFileBackend {
    /** @param {() => Record<string,string>} getHeaders */
    constructor(getHeaders) {
        this.name = 'server';
        this.getHeaders = getHeaders;
    }

    /** Checks for a file without producing a 404 in the browser console. */
    async exists(name) {
        const url = `user/files/${name}`;
        const res = await fetch('/api/files/verify', {
            method: 'POST',
            headers: this.getHeaders(),
            body: JSON.stringify({ urls: [url] }),
        });
        if (!res.ok) throw new Error(`サーバーに接続できません (${res.status})`);
        const data = await res.json();
        return Boolean(data?.[url]);
    }

    async read(name) {
        const res = await fetch(`/user/files/${encodeURIComponent(name)}?sv=${Date.now()}`, {
            method: 'GET',
            cache: 'no-store',
            credentials: 'same-origin',
        });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`読み込みに失敗しました (${res.status})`);
        const text = await res.text();
        if (!text.trim()) return null;
        return JSON.parse(text);
    }

    async write(name, value) {
        const res = await fetch('/api/files/upload', {
            method: 'POST',
            headers: this.getHeaders(),
            body: JSON.stringify({ name, data: utf8ToBase64(JSON.stringify(value)) }),
        });
        if (!res.ok) throw new Error(`保存に失敗しました (${res.status})`);
    }

    async remove(name) {
        const res = await fetch('/api/files/delete', {
            method: 'POST',
            headers: this.getHeaders(),
            body: JSON.stringify({ path: `user/files/${name}` }),
        });
        if (!res.ok && res.status !== 404) throw new Error(`削除に失敗しました (${res.status})`);
    }
}

export class BrowserBackend {
    constructor() {
        this.name = 'browser';
        this.dbPromise = null;
    }

    db() {
        if (!this.dbPromise) {
            this.dbPromise = new Promise((resolve, reject) => {
                const req = indexedDB.open('SceneVault', 1);
                req.onupgradeneeded = () => req.result.createObjectStore('files');
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error);
            });
        }
        return this.dbPromise;
    }

    async tx(mode, fn) {
        const db = await this.db();
        return new Promise((resolve, reject) => {
            const t = db.transaction('files', mode);
            const store = t.objectStore('files');
            const req = fn(store);
            t.oncomplete = () => resolve(req?.result);
            t.onerror = () => reject(t.error);
            t.onabort = () => reject(t.error);
        });
    }

    async read(name) {
        const value = await this.tx('readonly', (s) => s.get(name));
        return value === undefined ? null : deepClone(value);
    }

    async write(name, value) {
        await this.tx('readwrite', (s) => s.put(deepClone(value), name));
    }

    async remove(name) {
        await this.tx('readwrite', (s) => s.delete(name));
    }
}

/**
 * Serialises writes per file and coalesces bursts: if several writes to the
 * same file are queued, only the latest content is actually sent.
 */
class WriteQueue {
    constructor(backend) {
        this.backend = backend;
        this.slots = new Map();
    }

    write(name, value) {
        let slot = this.slots.get(name);
        if (!slot) {
            slot = { chain: Promise.resolve(), pending: null };
            this.slots.set(name, slot);
        }
        slot.pending = { value };
        const run = slot.chain.then(async () => {
            const job = slot.pending;
            if (!job) return;
            slot.pending = null;
            try {
                await this.backend.write(name, job.value);
            } catch (err) {
                if (!slot.pending) slot.pending = job;
                throw err;
            }
        });
        slot.chain = run.catch(() => { });
        return run;
    }

    async idle() {
        await Promise.all([...this.slots.values()].map((s) => s.chain));
    }
}

/**
 * High level store used by the UI.
 */
export class SceneStore {
    constructor(backend) {
        this.backend = backend;
        this.queue = new WriteQueue(backend);
        /** @type {{schema:number, scenes: any[]}} */
        this.index = { schema: 1, scenes: [] };
        this.scenes = new Map();
        this.versions = new Map();
        this.listeners = new Set();
        this.indexTimer = null;
        this.indexPromise = null;
    }

    get backendName() {
        return this.backend.name;
    }

    async init() {
        const exists = typeof this.backend.exists === 'function' ? await this.backend.exists(INDEX_FILE) : true;
        const idx = exists ? await this.backend.read(INDEX_FILE) : null;
        if (idx && Array.isArray(idx.scenes)) {
            this.index = idx;
        } else {
            this.index = { schema: 1, scenes: [] };
            await this.backend.write(INDEX_FILE, this.index);
        }
    }

    onChange(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    emit() {
        for (const fn of this.listeners) {
            try {
                fn();
            } catch (e) {
                console.error('[SceneVault] listener error', e);
            }
        }
    }

    listScenes() {
        return this.index.scenes.slice();
    }

    getEntry(id) {
        return this.index.scenes.find((s) => s.id === id) ?? null;
    }

    allTags() {
        const counts = new Map();
        for (const s of this.index.scenes) {
            for (const t of s.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
        }
        return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
    }

    async getScene(id) {
        if (this.scenes.has(id)) return this.scenes.get(id);
        const scene = await this.backend.read(sceneFile(id));
        if (!scene) return null;
        this.scenes.set(id, scene);
        return scene;
    }

    async getVersionTexts(sceneId, versionId) {
        const key = `${sceneId}/${versionId}`;
        if (this.versions.has(key)) return this.versions.get(key);
        const data = await this.backend.read(versionFile(sceneId, versionId));
        if (!data || typeof data.texts !== 'object') {
            throw new Error(`バージョンデータが見つかりません (${versionId})`);
        }
        this.versions.set(key, data.texts);
        return data.texts;
    }

    /** Writes an immutable version text file. */
    async putVersionTexts(sceneId, versionId, texts) {
        const copy = { ...texts };
        await this.queue.write(versionFile(sceneId, versionId), { sceneId, versionId, texts: copy });
        this.versions.set(`${sceneId}/${versionId}`, copy);
    }

    /** Persists the scene file and refreshes its index entry. */
    async saveScene(scene, { immediateIndex = false } = {}) {
        this.scenes.set(scene.id, scene);
        this.upsertEntry(scene);
        const p = this.queue.write(sceneFile(scene.id), scene);
        if (immediateIndex) await this.flushIndex();
        else this.scheduleIndex();
        this.emit();
        return p;
    }

    upsertEntry(scene) {
        const entry = buildIndexEntry(scene);
        const i = this.index.scenes.findIndex((s) => s.id === scene.id);
        if (i >= 0) this.index.scenes[i] = entry;
        else this.index.scenes.unshift(entry);
    }

    scheduleIndex() {
        clearTimeout(this.indexTimer);
        this.indexTimer = setTimeout(() => {
            this.indexTimer = null;
            this.flushIndex().catch((e) => console.error('[SceneVault] index save failed', e));
        }, 1200);
    }

    async flushIndex() {
        clearTimeout(this.indexTimer);
        this.indexTimer = null;
        await this.queue.write(INDEX_FILE, this.index);
    }

    async deleteScene(id) {
        const scene = await this.getScene(id).catch(() => null);
        this.index.scenes = this.index.scenes.filter((s) => s.id !== id);
        await this.flushIndex();
        this.scenes.delete(id);
        this.emit();
        const removals = [];
        if (scene) {
            for (const v of scene.versions ?? []) {
                removals.push(this.backend.remove(versionFile(id, v.id)).catch(() => { }));
                this.versions.delete(`${id}/${v.id}`);
            }
        }
        removals.push(this.backend.remove(sceneFile(id)).catch(() => { }));
        await Promise.all(removals);
    }

    async idle() {
        if (this.indexTimer) await this.flushIndex();
        await this.queue.idle();
    }
}

export function buildIndexEntry(scene) {
    const texts = scene.draft?.texts ?? {};
    const excerpt = scene.messages
        .map((m) => texts[m.id] ?? '')
        .join(' ')
        .replace(/\s+/g, ' ')
        .slice(0, 220);
    return {
        id: scene.id,
        title: scene.title,
        tags: scene.tags ?? [],
        createdAt: scene.createdAt,
        updatedAt: scene.updatedAt,
        characterName: scene.source?.characterName ?? '',
        userName: scene.source?.userName ?? '',
        messageCount: scene.messages.length,
        versionCount: scene.versions.length,
        excerpt,
    };
}
