/**
 * SceneVault — export (TXT / Markdown) and backup / import.
 * Normal exports contain only the finished text: no diff markup, no reasons.
 */

import { formatDate, uid, deepClone } from './util.js';
import { SCHEMA_VERSION, VERSION_TYPES } from './model.js';

export const BACKUP_FORMAT = 'scenevault-backup';

export const DEFAULT_EXPORT_OPTIONS = {
    format: 'txt',
    includeTitle: true,
    includeNames: true,
    includeMeta: false,
    separator: 'blank',
};

/**
 * @param {any} scene
 * @param {Record<string,string>} texts
 * @param {typeof DEFAULT_EXPORT_OPTIONS & {versionLabel?: string}} options
 */
export function formatScene(scene, texts, options = DEFAULT_EXPORT_OPTIONS) {
    const o = { ...DEFAULT_EXPORT_OPTIONS, ...options };
    return o.format === 'md' ? formatMarkdown(scene, texts, o) : formatPlain(scene, texts, o);
}

function formatPlain(scene, texts, o) {
    const blocks = [];
    if (o.includeTitle) blocks.push(scene.title);
    if (o.includeMeta) {
        const meta = [];
        if (scene.source?.characterName) meta.push(`キャラクター: ${scene.source.characterName}`);
        if (o.versionLabel) meta.push(`バージョン: ${o.versionLabel}`);
        meta.push(`書き出し日時: ${formatDate(Date.now())}`);
        blocks.push(meta.join('\n'));
    }
    const sep = o.separator === 'line' ? '\n\n――――――――\n\n' : '\n\n';
    const body = scene.messages.map((m) => {
        const text = (texts[m.id] ?? '').trim();
        return o.includeNames && m.name ? `【${m.name}】\n${text}` : text;
    }).join(sep);
    const head = blocks.length ? `${blocks.join('\n\n')}\n\n${o.separator === 'line' ? '========\n\n' : ''}` : '';
    return `${head}${body}\n`;
}

function formatMarkdown(scene, texts, o) {
    const out = [];
    if (o.includeTitle) out.push(`# ${scene.title}`, '');
    if (o.includeMeta) {
        if (scene.source?.characterName) out.push(`- キャラクター: ${scene.source.characterName}`);
        if (o.versionLabel) out.push(`- バージョン: ${o.versionLabel}`);
        if (scene.tags?.length) out.push(`- タグ: ${scene.tags.map((t) => `#${t}`).join(' ')}`);
        out.push(`- 書き出し日時: ${formatDate(Date.now())}`, '');
    }
    const parts = scene.messages.map((m) => {
        const text = (texts[m.id] ?? '').trim();
        return o.includeNames && m.name ? `**${m.name}**\n\n${text}` : text;
    });
    out.push(parts.join(o.separator === 'line' ? '\n\n---\n\n' : '\n\n'));
    return `${out.join('\n')}\n`;
}

/**
 * Builds a full backup (scenes + every version text).
 * @param {import('./storage.js').SceneStore} store
 * @param {string[]} sceneIds
 */
export async function buildBackup(store, sceneIds) {
    const scenes = [];
    const problems = [];
    for (const id of sceneIds) {
        const scene = await store.getScene(id);
        if (!scene) {
            problems.push(id);
            continue;
        }
        const versionTexts = {};
        for (const v of scene.versions) {
            try {
                versionTexts[v.id] = await store.getVersionTexts(scene.id, v.id);
            } catch {
                problems.push(`${scene.title} / v${v.number}`);
            }
        }
        scenes.push({ scene: deepClone(scene), versionTexts: deepClone(versionTexts) });
    }
    return {
        backup: {
            format: BACKUP_FORMAT,
            formatVersion: 1,
            schema: SCHEMA_VERSION,
            exportedAt: Date.now(),
            scenes,
        },
        problems,
    };
}

/** Validates a backup object and returns a normalised list of entries. */
export function readBackup(data) {
    if (!data || data.format !== BACKUP_FORMAT || !Array.isArray(data.scenes)) {
        throw new Error('SceneVault のバックアップファイルではありません');
    }
    const entries = [];
    for (const item of data.scenes) {
        const scene = item?.scene;
        if (!scene || !Array.isArray(scene.messages) || !Array.isArray(scene.versions) || !scene.versions.length) continue;
        if (!scene.messages.every((m) => m && typeof m.id === 'string')) continue;
        entries.push({ scene, versionTexts: item.versionTexts ?? {} });
    }
    if (!entries.length) throw new Error('読み込めるシーンがありません');
    return entries;
}

/**
 * Imports backup entries. Existing scenes are never overwritten: an entry with
 * an id that already exists is skipped if identical, otherwise imported as a
 * copy with a new id.
 * @param {import('./storage.js').SceneStore} store
 */
export async function importBackup(store, entries) {
    const result = { imported: 0, skipped: 0, copies: 0, errors: [] };
    for (const entry of entries) {
        try {
            const scene = deepClone(entry.scene);
            const existing = store.getEntry(scene.id);
            if (existing) {
                if (existing.updatedAt === scene.updatedAt) {
                    result.skipped++;
                    continue;
                }
                scene.id = uid('s');
                scene.title = `${scene.title}（インポート）`;
                result.copies++;
            }
            scene.schema = scene.schema ?? SCHEMA_VERSION;
            scene.tags = Array.isArray(scene.tags) ? scene.tags : [];
            const validVersions = [];
            for (const v of scene.versions) {
                const texts = entry.versionTexts[v.id];
                if (!texts || typeof texts !== 'object') continue;
                if (!VERSION_TYPES[v.type]) v.type = 'import';
                await store.putVersionTexts(scene.id, v.id, texts);
                validVersions.push(v);
            }
            if (!validVersions.length) throw new Error(`「${scene.title}」に有効なバージョンがありません`);
            scene.versions = validVersions;
            if (!validVersions.some((v) => v.id === scene.headVersionId)) {
                scene.headVersionId = validVersions[validVersions.length - 1].id;
            }
            if (!scene.draft || typeof scene.draft.texts !== 'object') {
                scene.draft = { texts: { ...entry.versionTexts[scene.headVersionId] }, updatedAt: Date.now() };
            }
            await store.saveScene(scene, { immediateIndex: true });
            result.imported++;
        } catch (err) {
            result.errors.push(err.message ?? String(err));
        }
    }
    return result;
}
