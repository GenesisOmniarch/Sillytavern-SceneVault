/**
 * SceneVault — how refinement requests reach the AI.
 *
 * - Connection: SillyTavern's current connection, or a Connection Manager
 *   profile (its own API / model / preset, with a real abort signal).
 * - Preset: the enabled prompts of a Chat Completion preset (main prompt,
 *   jailbreak, etc.) are sent first, in the preset's order and roles.
 * - The refinement task is always sent as the final *user* message, so
 *   backends that only accept a conversation ending with a user turn work.
 */

export const PRESET_CURRENT = '__current__';
export const PRESET_NONE = '__none__';
export const CONNECTION_CURRENT = '__current__';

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

/**
 * Extracts the enabled, non-marker prompts of a Chat Completion preset.
 * Prompts placed after the chat history (or injected in-chat) come after the
 * ones placed before it.
 * @returns {Array<{role: string, content: string}>}
 */
export function presetPromptMessages(preset) {
    if (!preset || !Array.isArray(preset.prompts)) return [];
    const orders = Array.isArray(preset.prompt_order) ? preset.prompt_order : [];
    const entry = GLOBAL_ORDER_IDS.map((id) => orders.find((o) => Number(o.character_id) === id)).find(Boolean) ?? orders[0];
    const order = entry?.order ?? preset.prompts.map((p) => ({ identifier: p.identifier, enabled: p.enabled !== false }));
    const byId = new Map(preset.prompts.map((p) => [p.identifier, p]));
    const substitute = ctx()?.substituteParams ?? ((s) => s);

    const before = [];
    const after = [];
    let afterHistory = false;
    for (const item of order) {
        if (!item || item.enabled === false) continue;
        const prompt = byId.get(item.identifier);
        if (!prompt) continue;
        if (prompt.marker) {
            if (prompt.identifier === 'chatHistory') afterHistory = true;
            continue;
        }
        const content = substitute(String(prompt.content ?? '')).trim();
        if (!content) continue;
        const role = ['system', 'user', 'assistant'].includes(prompt.role) ? prompt.role : 'system';
        const target = afterHistory || Number(prompt.injection_position) === 1 ? after : before;
        target.push({ role, content });
    }
    return [...before, ...after];
}

/**
 * Builds the final message list: preset prompts, then the task as the last
 * user message.
 */
export function assembleMessages({ presetMessages = [], taskText }) {
    const messages = presetMessages.map((m) => ({ role: m.role, content: m.content }));
    messages.push({ role: 'user', content: taskText });
    return messages;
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
