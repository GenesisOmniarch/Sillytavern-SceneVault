/**
 * SceneVault — how refinement requests reach the AI.
 *
 * - Connection: SillyTavern's current connection, or a Connection Manager
 *   profile (its own API / model / preset, with a real abort signal).
 * - Preset: the request is laid out like a normal SillyTavern chat. The
 *   enabled prompts of the Chat Completion preset are sent in the preset's
 *   order and roles; its markers (character description, personality,
 *   scenario, persona, world info) are filled from the scene's character, and
 *   the refinement task (instructions + scene) takes the place of the chat
 *   history as a *user* message.
 * - Layout "taskLast" instead moves the task after the post-history prompts so
 *   the request always ends with a user message.
 */

export const PRESET_CURRENT = '__current__';
export const PRESET_NONE = '__none__';
export const CONNECTION_CURRENT = '__current__';
export const LAYOUT_STANDARD = 'standard';
export const LAYOUT_TASK_LAST = 'taskLast';

const GLOBAL_ORDER_IDS = [100001, 100000];

function ctx() {
    return globalThis.SillyTavern?.getContext?.();
}

/** Connection Manager profiles usable for requests (empty if unavailable). */
export function listProfiles() {
    try {
        const svc = ctx()?.ConnectionManagerRequestService;
        if (!svc?.getSupportedProfiles) return [];
        return svc.getSupportedProfiles().map((p) => ({ id: p.id, name: p.name, preset: p.preset ?? null, api: p.api ?? '' }));
    } catch {
        return [];
    }
}

/** Names of all Chat Completion presets. */
export function listPresetNames() {
    try {
        const pm = ctx()?.getPresetManager?.('openai');
        if (!pm) return [];
        const { preset_names: names } = pm.getPresetList();
        return (Array.isArray(names) ? names : Object.keys(names ?? {})).filter(Boolean).sort((a, b) => a.localeCompare(b, 'ja'));
    } catch {
        return [];
    }
}

function currentPresetName() {
    try {
        return ctx()?.getPresetManager?.('openai')?.getSelectedPresetName?.() || '';
    } catch {
        return '';
    }
}

/**
 * Resolves which preset's prompts to use.
 * @returns {{name: string, data: any}|null}
 */
export function resolvePreset(presetSetting, profileId) {
    if (presetSetting === PRESET_NONE) return null;
    const c = ctx();
    const pm = c?.getPresetManager?.('openai');
    let name = presetSetting;
    if (!name || name === PRESET_CURRENT) {
        const profile = profileId ? listProfiles().find((p) => p.id === profileId) : null;
        if (profile?.preset) name = profile.preset;
        else {
            // Live settings include unsaved edits of the active preset.
            return { name: currentPresetName() || '現在の設定', data: c?.chatCompletionSettings ?? null };
        }
    }
    const data = pm?.getCompletionPresetByName?.(name);
    if (!data) throw new Error(`プリセット「${name}」が見つかりません。SceneVault の設定を確認してください。`);
    return { name, data };
}

/** Index of the scene's character in SillyTavern's character list, or -1. */
function findCharacterIndex(scene) {
    const c = ctx();
    const list = c?.characters ?? [];
    const avatar = scene?.source?.characterAvatar;
    if (avatar) {
        const i = list.findIndex((ch) => ch?.avatar === avatar);
        if (i !== -1) return i;
    }
    return -1;
}

function formatWith(format, macro, value, substitute) {
    if (!value) return '';
    if (!format || !format.includes(macro)) return value;
    return substitute(format.split(macro).join(value));
}

/**
 * Collects what a normal chat would put into the preset's markers, for the
 * scene's own character (not necessarily the chat that is open now).
 * Every part is optional: anything unavailable is simply left out.
 * @param {object} scene
 * @param {Record<string,string>} texts  message texts (used to scan world info)
 */
export async function gatherMarkerData(scene, texts) {
    const c = ctx();
    const names = { user: scene?.source?.userName || c?.name1 || '', char: scene?.source?.characterName || c?.name2 || '' };
    const substitute = (s) => {
        try {
            return c?.substituteParams ? c.substituteParams(s, names.user, names.char) : s;
        } catch {
            return s;
        }
    };
    const data = { names, substitute, fields: {} };
    if (!c) return data;
    const settings = c.chatCompletionSettings ?? {};
    const chid = findCharacterIndex(scene);
    const isCurrent = chid !== -1 && String(chid) === String(c.characterId) && !c.groupId;
    try {
        const fn = c.getCharacterCardFields;
        // Older SillyTavern versions only return the open chat's character.
        const acceptsChid = typeof fn === 'function' && /chid/.test(Function.prototype.toString.call(fn));
        if (typeof fn === 'function' && chid !== -1 && !scene?.source?.groupId && (acceptsChid || isCurrent)) {
            const f = fn({ chid }) ?? {};
            data.fields.charDescription = substitute(String(f.description ?? '').trim());
            data.fields.charPersonality = formatWith(settings.personality_format, '{{personality}}', substitute(String(f.personality ?? '').trim()), substitute);
            data.fields.scenario = formatWith(settings.scenario_format, '{{scenario}}', substitute(String(f.scenario ?? '').trim()), substitute);
            data.fields.personaDescription = substitute(String(f.persona ?? '').trim());
            data.cardSystem = String(f.system ?? '').trim();
            data.cardJailbreak = String(f.jailbreak ?? '').trim();
        } else {
            const persona = c.powerUserSettings?.persona_description;
            if (persona) data.fields.personaDescription = substitute(String(persona).trim());
        }
    } catch (e) {
        console.warn('[SceneVault] character fields unavailable', e);
    }
    // World info is scanned against the scene text, only for the open chat's character.
    try {
        if (isCurrent && typeof c.getWorldInfoPrompt === 'function' && scene?.messages?.length) {
            const lines = scene.messages.map((m) => `${m.name ?? ''}: ${texts?.[m.id] ?? ''}`).reverse();
            const wi = await c.getWorldInfoPrompt(lines, Number(c.maxContext) || 8192, true);
            const fmt = (v) => (v ? (settings.wi_format && settings.wi_format.includes('{0}') ? settings.wi_format.replace('{0}', v) : v) : '');
            data.fields.worldInfoBefore = fmt(String(wi?.worldInfoBefore ?? '').trim());
            data.fields.worldInfoAfter = fmt(String(wi?.worldInfoAfter ?? '').trim());
        }
    } catch (e) {
        console.warn('[SceneVault] world info unavailable', e);
    }
    return data;
}

const FILLED_MARKERS = ['worldInfoBefore', 'worldInfoAfter', 'charDescription', 'charPersonality', 'scenario', 'personaDescription'];

/**
 * Lays out a Chat Completion preset like a normal chat: prompts before the
 * chat history marker, and prompts after it (or injected in-chat).
 * Markers are filled from `markers` (see gatherMarkerData); other markers
 * such as dialogue examples are left out.
 * In-chat (depth) prompts go right before the task, or right after it for
 * depth 0, as they would around the last chat message.
 * @returns {{before: Msg[], inChat: Msg[], inChatAfter: Msg[], after: Msg[]}}
 * @typedef {{role: string, content: string}} Msg
 */
export function presetPromptMessages(preset, markers = null) {
    const empty = { before: [], inChat: [], inChatAfter: [], after: [] };
    if (!preset || !Array.isArray(preset.prompts)) return empty;
    const orders = Array.isArray(preset.prompt_order) ? preset.prompt_order : [];
    const entry = GLOBAL_ORDER_IDS.map((id) => orders.find((o) => Number(o.character_id) === id)).find(Boolean) ?? orders[0];
    const order = entry?.order ?? preset.prompts.map((p) => ({ identifier: p.identifier, enabled: p.enabled !== false }));
    const byId = new Map(preset.prompts.map((p) => [p.identifier, p]));
    const substitute = markers?.substitute ?? ctx()?.substituteParams ?? ((s) => s);
    const fields = markers?.fields ?? {};

    const before = [];
    const inChat = [];
    const inChatAfter = [];
    const after = [];
    let afterHistory = false;
    for (const item of order) {
        if (!item || item.enabled === false) continue;
        const prompt = byId.get(item.identifier);
        if (!prompt) continue;
        const target = () => {
            if (Number(prompt.injection_position) === 1) return Number(prompt.injection_depth ?? 4) === 0 ? inChatAfter : inChat;
            return afterHistory ? after : before;
        };
        if (prompt.marker || FILLED_MARKERS.includes(prompt.identifier)) {
            if (prompt.identifier === 'chatHistory') afterHistory = true;
            const value = fields[prompt.identifier];
            if (value) target().push({ role: 'system', content: value });
            continue;
        }
        let raw = String(prompt.content ?? '');
        // Character card overrides, as in a normal chat.
        if (prompt.identifier === 'main' && markers?.cardSystem) raw = markers.cardSystem.split('{{original}}').join(raw);
        if (prompt.identifier === 'jailbreak' && markers?.cardJailbreak) raw = markers.cardJailbreak.split('{{original}}').join(raw);
        const content = substitute(raw).trim();
        if (!content) continue;
        const role = ['system', 'user', 'assistant'].includes(prompt.role) ? prompt.role : 'system';
        target().push({ role, content });
    }
    // The "[Start a new Chat]" line that opens the chat history in a normal chat.
    const newChat = substitute(String(preset.new_chat_prompt ?? '')).trim();
    if (newChat && order.some((o) => o?.identifier === 'chatHistory' && o.enabled !== false)) inChat.unshift({ role: 'system', content: newChat });
    return { before, inChat, inChatAfter, after };
}

/** All prompt messages of a laid-out preset, in order (task excluded). */
export function presetMessageCount(preset) {
    return ['before', 'inChat', 'inChatAfter', 'after'].reduce((n, k) => n + (preset?.[k]?.length ?? 0), 0);
}

/**
 * Builds the final message list. "standard": the task sits where the chat
 * history would be (exactly like a normal chat). "taskLast": the task is the
 * very last message, after the post-history prompts.
 */
export function assembleMessages({ preset = null, taskText, layout = LAYOUT_STANDARD }) {
    const p = preset ?? {};
    const copy = (list) => (list ?? []).map((m) => ({ role: m.role, content: m.content }));
    const task = { role: 'user', content: taskText };
    if (layout === LAYOUT_TASK_LAST) return [...copy(p.before), ...copy(p.inChat), ...copy(p.inChatAfter), ...copy(p.after), task];
    return [...copy(p.before), ...copy(p.inChat), task, ...copy(p.inChatAfter), ...copy(p.after)];
}

/** Text-completion fallback: one plain prompt string. */
export function flattenMessages(messages) {
    return messages.map((m) => m.content).join('\n\n');
}

/** Short human description of where a request will go. */
export function describeRoute({ profileId, presetSetting }) {
    const c = ctx();
    const profile = profileId ? listProfiles().find((p) => p.id === profileId) : null;
    const conn = profile ? `プロファイル「${profile.name}」` : `現在の接続（${c?.mainApi ?? '?'}）`;
    let preset;
    if (presetSetting === PRESET_NONE) preset = 'プリセットなし';
    else if (!presetSetting || presetSetting === PRESET_CURRENT) preset = `プリセット「${profile?.preset || currentPresetName() || '現在の設定'}」`;
    else preset = `プリセット「${presetSetting}」`;
    return `${conn} · ${preset}`;
}
