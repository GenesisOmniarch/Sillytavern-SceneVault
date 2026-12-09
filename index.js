/**
 * SceneVault — SillyTavern extension entry point.
 *
 * Save favourite scenes from chats, refine them with AI or by hand, review
 * diffs with reasons, keep a full version history and export the result.
 */

import { SETTINGS_KEY } from './src/util.js';
import { SceneStore, ServerFileBackend, BrowserBackend } from './src/storage.js';
import { createSceneFromChat } from './src/model.js';
import { DEFAULT_SYSTEM_PROMPT, DEFAULT_AUTO_GUIDE } from './src/ai.js';
import { SceneVaultApp } from './src/ui/app.js';
import { ChatSelection } from './src/ui/selection.js';
import { h, icon, toast, openDialog, tagInput, applyThemeClass } from './src/ui/dom.js';
import { formatDate, parseTags, truncate } from './src/util.js';
import { listProfiles, listPresetNames, PRESET_CURRENT, PRESET_NONE, CONNECTION_CURRENT } from './src/connection.js';

const VERSION = '1.7.7';

const DEFAULT_SETTINGS = Object.freeze({
    storage: 'server',
    theme: 'auto',
    responseLength: 0,
    connectionProfile: '__current__',
    preset: '__current__',
    promptLayout: 'standard',
    stream: 'on',
    reasoningEffort: '',
    notifyExtensions: false,
    autoContinue: true,
    applyRegex: true,
    sceneFormat: 'history',
    batchChars: 0,
    systemPrompt: '',
    autoGuide: '',
    diffDefault: true,
    diffBase: 'prev',
    recentInstructions: [],
    exportPrefs: null,
});

const state = {
    store: null,
    app: null,
    selection: null,
    initPromise: null,
    storageError: null,
};

function ctx() {
    return globalThis.SillyTavern.getContext();
}

function settings() {
    const ext = ctx().extensionSettings;
    if (!ext[SETTINGS_KEY]) ext[SETTINGS_KEY] = {};
    const s = ext[SETTINGS_KEY];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (s[k] === undefined) s[k] = Array.isArray(v) ? [...v] : v;
    }
    // v1.7: edits-only replies are short, and every extra request resends the
    // whole scene, so splitting is off unless the user chose a size.
    if (!s.batchDefaultMigrated) {
        if (s.batchChars === 4000) s.batchChars = 0;
        s.batchDefaultMigrated = true;
    }
    // v1.5: streaming became the default (long refinements time out without it,
    // e.g. Cloudflare's 100 s limit). Move the old default "auto" to "on" once.
    if (!s.streamDefaultMigrated) {
        if (s.stream === 'auto') s.stream = 'on';
        s.streamDefaultMigrated = true;
    }
    return s;
}

function saveSettings() {
    ctx().saveSettingsDebounced();
}

/* ------------------------------------------------------------------------ */
/* Theme                                                                     */
/* ------------------------------------------------------------------------ */

function luminanceOf(color) {
    const m = String(color).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(',').map((x) => parseFloat(x));
    if (a === 0) return null;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function resolvedTheme() {
    const pref = settings().theme;
    if (pref === 'light' || pref === 'dark') return pref;
    try {
        const probe = document.createElement('div');
        probe.style.color = 'var(--SmartThemeBlurTintColor)';
        probe.style.display = 'none';
        document.body.appendChild(probe);
        const tint = getComputedStyle(probe).color;
        probe.remove();
        const lum = luminanceOf(tint) ?? luminanceOf(getComputedStyle(document.body).backgroundColor);
        if (lum !== null) return lum > 0.6 ? 'light' : 'dark';
    } catch { /* ignore */ }
    return 'dark';
}

function refreshTheme() {
    const theme = resolvedTheme();
    applyThemeClass(theme);
    return theme;
}

/* ------------------------------------------------------------------------ */
/* Storage                                                                   */
/* ------------------------------------------------------------------------ */

async function initStore() {
    const pref = settings().storage;
    const server = new ServerFileBackend(() => ctx().getRequestHeaders());
    const browser = new BrowserBackend();
    const backend = pref === 'browser' ? browser : server;
    try {
        const store = new SceneStore(backend);
        await store.init();
        state.storageError = null;
        return store;
    } catch (err) {
        console.error('[SceneVault] storage init failed', err);
        if (backend === server) {
            state.storageError = err;
            const store = new SceneStore(browser);
            await store.init();
            toast('warning', 'サーバーへの保存を利用できないため、ブラウザ内（IndexedDB）に保存します。設定から保存先を確認してください。', { title: 'SceneVault' });
            return store;
        }
        throw err;
    }
}

async function ready() {
    if (!state.initPromise) {
        state.initPromise = (async () => {
            state.store = await initStore();
            state.app = new SceneVaultApp({
                store: state.store,
                settings: settings(),
                saveSettings,
                startSelection: () => state.selection.start(),
                getTheme: refreshTheme,
            });
            return state;
        })().catch((err) => {
            state.initPromise = null;
            throw err;
        });
    }
    return state.initPromise;
}

async function withApp(fn) {
    try {
        await ready();
        refreshTheme();
        return await fn(state.app);
    } catch (err) {
        console.error('[SceneVault]', err);
        toast('error', `SceneVault を開けませんでした: ${err.message}`);
    }
}

export const openLibrary = () => withApp((app) => app.openLibrary());

/* ------------------------------------------------------------------------ */
/* Saving a selection from the chat                                          */
/* ------------------------------------------------------------------------ */

function describeIndices(indices) {
    const ranges = [];
    let start = indices[0];
    let prev = indices[0];
    for (let i = 1; i <= indices.length; i++) {
        const cur = indices[i];
        if (cur !== prev + 1) {
            ranges.push(start === prev ? `#${start}` : `#${start}–#${prev}`);
            start = cur;
        }
        prev = cur;
    }
    return ranges.length > 4 ? `${ranges.slice(0, 4).join(', ')} ほか` : ranges.join(', ');
}

function sourceInfo() {
    const c = ctx();
    const group = c.groupId ? c.groups?.find((g) => g.id === c.groupId) : null;
    const character = c.characterId !== undefined ? c.characters?.[c.characterId] : null;
    return {
        chatId: c.getCurrentChatId?.() ?? c.chatId ?? null,
        characterName: group?.name ?? character?.name ?? c.name2 ?? '',
        characterAvatar: character?.avatar ?? null,
        groupId: c.groupId ?? null,
        userName: c.name1 ?? '',
    };
}

async function saveSelection(indices) {
    await ready();
    const c = ctx();
    const chat = c.chat;
    const src = sourceInfo();
    const firstAi = indices.map((i) => chat[i]).find((m) => m && !m.is_user) ?? chat[indices[0]];
    const snippet = truncate(String(firstAi?.mes ?? '').replace(/[*_#>`~]/g, '').replace(/\s+/g, ' ').trim(), 24);
    const defaultTitle = `${src.characterName || 'シーン'}${snippet ? `「${snippet}」` : ''}`;

    const titleInput = h('input.sv-input', { type: 'text', value: defaultTitle, autofocus: true, maxlength: 200 });
    const tags = tagInput([], state.store.allTags());
    const userCount = indices.filter((i) => chat[i]?.is_user).length;
    const body = h('div.sv-form', null,
        h('div.sv-savesummary', null,
            icon('fa-comments'),
            h('div', null,
                h('div', null, h('b', null, `${indices.length}件`), `のメッセージ（ユーザー ${userCount} / AI ${indices.length - userCount}）`),
                h('div.sv-muted.sv-small', null, `${src.characterName} · ${describeIndices(indices)} · 元の順序で保存されます`))),
        h('label.sv-field', null, h('span.sv-field__label', null, 'タイトル'), titleInput),
        h('div.sv-field', null, h('span.sv-field__label', null, 'タグ（任意）'), tags),
        h('p.sv-muted.sv-small', null, 'SillyTavern のチャット履歴は変更されません。'),
    );

    const doSave = async (openAfter) => {
        try {
            const { scene, texts } = createSceneFromChat({
                chat,
                indices,
                title: titleInput.value.trim() || defaultTitle,
                tags: parseTags(tags.getTags()),
                source: { ...src, chatName: src.chatId, savedFrom: formatDate(Date.now()) },
            });
            await state.store.putVersionTexts(scene.id, scene.headVersionId, texts);
            await state.store.saveScene(scene, { immediateIndex: true });
            toast('success', `「${scene.title}」を保存しました。`, {
                action: openAfter ? undefined : { label: 'エディターで開く', onClick: () => withApp((app) => app.openScene(scene.id)) },
            });
            if (openAfter) withApp((app) => app.openScene(scene.id));
            return true;
        } catch (err) {
            console.error('[SceneVault] save failed', err);
            toast('error', `保存に失敗しました: ${err.message}`);
            return false;
        }
    };

    const dlg = openDialog({
        title: 'シーンを保存',
        body,
        width: '520px',
        actions: [
            { label: 'キャンセル', value: false },
            { label: '保存', icon: 'fa-bookmark', onClick: async (close) => close(await doSave(false)) },
            { label: '保存して編集', icon: 'fa-pen-to-square', variant: 'primary', onClick: async (close) => close(await doSave(true)) },
        ],
    });
    titleInput.addEventListener('keydown', async (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
            e.preventDefault();
            dlg.close(await doSave(false));
        }
    });
    return Boolean(await dlg.result);
}

/* ------------------------------------------------------------------------ */
/* SillyTavern integration                                                   */
/* ------------------------------------------------------------------------ */

function addWandMenu() {
    const menu = document.getElementById('extensionsMenu');
    if (!menu || document.getElementById('sv-wand-save')) return;
    const item = (id, ic, label, onClick) => {
        const el = h(`div#${id}.list-group-item.flex-container.flexGap5`, { title: label },
            h(`div.fa-solid.${ic}.extensionsMenuExtensionButton`),
            h('span', null, label));
        el.addEventListener('click', onClick);
        return el;
    };
    menu.append(
        item('sv-wand-save', 'fa-bookmark', 'SceneVault: シーンを保存', () => state.selection.start()),
        item('sv-wand-library', 'fa-film', 'SceneVault: ライブラリ', () => openLibrary()),
    );
}

function addSettingsPanel() {
    const container = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    if (!container || document.getElementById('sv-settings')) return;
    const s = settings();

    const field = (label, control, hint) => h('div.sv-st-field', null,
        h('label', null, label), control, hint ? h('small.sv-st-hint', null, hint) : null);

    const storageSel = h('select.text_pole', null,
        h('option', { value: 'server' }, 'SillyTavern サーバー（推奨）'),
        h('option', { value: 'browser' }, 'このブラウザ（IndexedDB）'));
    storageSel.value = s.storage;
    storageSel.addEventListener('change', () => {
        s.storage = storageSel.value;
        saveSettings();
        toast('info', '保存先を変更しました。ページを再読み込みすると反映されます。既存のシーンはバックアップ／インポートで移行できます。');
    });

    const themeSel = h('select.text_pole', null,
        h('option', { value: 'auto' }, '自動（SillyTavernのテーマに合わせる）'),
        h('option', { value: 'dark' }, 'ダーク'),
        h('option', { value: 'light' }, 'ライト'));
    themeSel.value = s.theme;
    themeSel.addEventListener('change', () => {
        s.theme = themeSel.value;
        saveSettings();
        refreshTheme();
    });

    const batchInput = h('input.text_pole', { type: 'number', min: 0, step: 500, value: s.batchChars });
    batchInput.addEventListener('change', () => {
        s.batchChars = Math.max(0, parseInt(batchInput.value, 10) || 0);
        batchInput.value = s.batchChars;
        saveSettings();
    });
    const lenInput = h('input.text_pole', { type: 'number', min: 0, step: 256, value: s.responseLength });
    lenInput.addEventListener('change', () => {
        s.responseLength = Math.max(0, parseInt(lenInput.value, 10) || 0);
        saveSettings();
    });
    // Connection profile + preset (lists are refreshed whenever opened).
    const profileSel = h('select.text_pole');
    const presetSel = h('select.text_pole');
    const fillSelect = (sel, options, value) => {
        sel.replaceChildren(...options.map(([v, label]) => h('option', { value: v }, label)));
        if (!options.some(([v]) => v === value)) sel.appendChild(h('option', { value }, `（見つかりません: ${value}）`));
        sel.value = value;
    };
    const refreshLists = () => {
        fillSelect(profileSel, [[CONNECTION_CURRENT, '現在の接続（SillyTavern で選択中のAPI）'], ...listProfiles().map((p) => [p.id, `プロファイル: ${p.name}`])], s.connectionProfile);
        fillSelect(presetSel, [
            [PRESET_CURRENT, '現在のプリセット'],
            [PRESET_NONE, '使用しない'],
            ...listPresetNames().map((n) => [n, n]),
        ], s.preset);
    };
    for (const sel of [profileSel, presetSel]) sel.addEventListener('focus', refreshLists);
    profileSel.addEventListener('change', () => {
        s.connectionProfile = profileSel.value;
        saveSettings();
    });
    presetSel.addEventListener('change', () => {
        s.preset = presetSel.value;
        saveSettings();
    });
    setTimeout(refreshLists, 1500);

    const formatSel = h('select.text_pole',
        null,
        h('option', { value: 'history' }, 'チャット履歴として送る（通常チャットと同じ）'),
        h('option', { value: 'single' }, '1つのメッセージにまとめて送る'));
    formatSel.value = s.sceneFormat || 'history';
    formatSel.addEventListener('change', () => {
        s.sceneFormat = formatSel.value;
        saveSettings();
    });
    const layoutSel = h('select.text_pole',
        null,
        h('option', { value: 'standard' }, '通常チャットと同じ（履歴後のプロンプトは推敲依頼の後）'),
        h('option', { value: 'taskLast' }, '推敲依頼を必ず最後に置く'));
    layoutSel.value = s.promptLayout;
    layoutSel.addEventListener('change', () => {
        s.promptLayout = layoutSel.value;
        saveSettings();
    });
    const streamSel = h('select.text_pole',
        null,
        h('option', { value: 'on' }, 'オン（推奨）'),
        h('option', { value: 'auto' }, 'SillyTavern の設定に従う'),
        h('option', { value: 'off' }, 'オフ'));
    streamSel.value = s.stream;
    const regexBox = h('input', { type: 'checkbox' });
    regexBox.checked = s.applyRegex !== false;
    regexBox.addEventListener('change', () => {
        s.applyRegex = regexBox.checked;
        saveSettings();
    });
    const notifyBox = h('input', { type: 'checkbox' });
    notifyBox.checked = Boolean(s.notifyExtensions);
    notifyBox.addEventListener('change', () => {
        s.notifyExtensions = notifyBox.checked;
        saveSettings();
    });
    const contBox = h('input', { type: 'checkbox' });
    contBox.checked = s.autoContinue !== false;
    contBox.addEventListener('change', () => {
        s.autoContinue = contBox.checked;
        saveSettings();
    });
    streamSel.addEventListener('change', () => {
        s.stream = streamSel.value;
        saveSettings();
    });
    const effortSel = h('select.text_pole',
        null,
        h('option', { value: '' }, '指定しない（接続先の既定）'),
        h('option', { value: 'low' }, '少なめ（low）'),
        h('option', { value: 'medium' }, '普通（medium）'),
        h('option', { value: 'high' }, '多め（high）'));
    effortSel.value = s.reasoningEffort || '';
    effortSel.addEventListener('change', () => {
        s.reasoningEffort = effortSel.value;
        saveSettings();
    });

    const promptArea = h('textarea.text_pole.textarea_compact', { rows: 6, placeholder: DEFAULT_SYSTEM_PROMPT });
    promptArea.value = s.systemPrompt;
    promptArea.addEventListener('input', () => {
        s.systemPrompt = promptArea.value;
        saveSettings();
    });
    const guideArea = h('textarea.text_pole.textarea_compact', { rows: 3, placeholder: DEFAULT_AUTO_GUIDE });
    guideArea.value = s.autoGuide;
    guideArea.addEventListener('input', () => {
        s.autoGuide = guideArea.value;
        saveSettings();
    });

    const resetBtn = h('div.menu_button.menu_button_icon', { title: '既定のプロンプトに戻す' }, h('i.fa-solid.fa-rotate-left'), h('span', null, 'プロンプトを既定に戻す'));
    resetBtn.addEventListener('click', () => {
        s.systemPrompt = '';
        s.autoGuide = '';
        promptArea.value = '';
        guideArea.value = '';
        saveSettings();
    });

    const openBtn = h('div.menu_button.menu_button_icon', null, h('i.fa-solid.fa-film'), h('span', null, 'ライブラリを開く'));
    openBtn.addEventListener('click', () => openLibrary());
    const selectBtn = h('div.menu_button.menu_button_icon', null, h('i.fa-solid.fa-bookmark'), h('span', null, 'チャットからシーンを保存'));
    selectBtn.addEventListener('click', () => state.selection.start());

    const statusEl = h('small.sv-st-hint#sv-st-status');

    const panel = h('div#sv-settings.sv-st', null,
        h('div.inline-drawer', null,
            h('div.inline-drawer-toggle.inline-drawer-header', null,
                h('b', null, `SceneVault v${VERSION}`),
                h('div.inline-drawer-icon.fa-solid.fa-circle-chevron-down.down')),
            h('div.inline-drawer-content', null,
                h('div.sv-st-buttons', null, openBtn, selectBtn),
                statusEl,
                h('hr.sysHR'),
                field('保存先', storageSel, 'サーバー保存では data/<ユーザー>/user/files に JSON として保存され、再起動後や別のブラウザからも利用できます。'),
                field('配色', themeSel),
                h('hr.sysHR'),
                field('推敲に使う接続', profileSel, '接続プロファイル（Connection Manager）を選ぶと、そのAPI・モデル・プリセットで推敲します。'),
                field('推敲に使うプリセット', presetSel, '通常のチャットと同じく、プリセットの有効なプロンプトを順番どおりに送ります。キャラクター説明・性格・シナリオ・ペルソナの欄はシーンのキャラクターの内容で埋まります。「現在のプリセット」はプロファイル選択時、そのプロファイルのプリセットになります。'),
                field('シーンの送り方', formatSel, '「チャット履歴として送る」: シーンのユーザー発言をユーザー、キャラクターの発言をアシスタントのメッセージとして、通常のチャット履歴と同じ形で送り、その後に推敲の依頼を送ります。各メッセージの先頭には番号の見出し（[#1 名前] など）が付きます。'),
                field('プロンプトの並び', layoutSel, '「通常チャットと同じ」: シーンの後に推敲依頼（ユーザーメッセージ）を入れ、その後ろに履歴後のプロンプトが続きます。「必ず最後」: 推敲依頼を最後のユーザーメッセージにします。編集画面の「送信内容を確認」で実際の内容を確認できます。'),
                field('ストリーミング', streamSel, '推敲ではシーン全体を書き直すため応答が長く、ストリーミングなしでは途中の中継サーバー（Cloudflare など）が約100秒でタイムアウトすることがあります（エラー 524）。接続先がストリーミングに対応していない場合だけオフにしてください。'),
                field('推敲時のAIの推論（思考）の量', effortSel, '推敲のリクエストにだけ reasoning_effort を付けて送ります。推論はAIが書き始める前に行われ、出力トークンとして課金されることが多いため、「少なめ」にすると応答開始が早くなり（Cloudflare 524 の回避）、料金も下がります。接続先が対応していない場合はエラーになるか無視されるので、その場合は「指定しない」に戻してください。Custom（OpenAI互換）接続では「追加のボディパラメーター」に足して送ります（通常のチャットの設定は変わりません）。'),
                h('label.checkbox_label', null, contBox, h('span', null, '応答が途切れたら自動で続きを要求する')),
                h('small.sv-st-hint', null, '応答が長く、応答トークン数の上限や接続切れで途中で終わった場合に、受信済みの修正を保存したうえで、その続きだけを自動で出力させます（新しい修正が届かなくなったら止まります）。「中断」ボタンで止めた場合は自動では再開しません。'),
                h('label.checkbox_label', null, regexBox, h('span', null, '正規表現（Regex 拡張機能）を適用する')),
                h('small.sv-st-hint', null, '通常のチャットと同じく、「送信プロンプトを変更」などの正規表現を各メッセージに適用してから送ります。正規表現で取り除いた部分（ステータス欄など）は、推敲後の本文に自動で戻されます。'),
                h('label.checkbox_label', null, notifyBox, h('span', null, '他の拡張機能にリクエストを渡す（上級者向け）')),
                h('small.sv-st-hint', null, '送信内容を書き換える拡張機能を通常チャットで使っている場合だけオンにしてください。オフの方が SillyTavern や他の拡張機能への影響がありません。'),
                field('一度に推敲する量（文字数の目安、0 = 分割しない）', batchInput, '通常は 0（分割しない）のままで構いません。推敲対象がこれより長いときは、メッセージ単位で何回かに分けて送り、結果を1つのバージョンにまとめます。シーン全体を毎回文脈として送るため、分けるほど入力トークン（料金）が増えます。AIが書き始めるまでに時間がかかりすぎて「524」になる場合だけ使ってください。'),
                field('応答トークン数（0 = プリセット／SillyTavern の設定に従う）', lenInput, 'SceneVault 側では上限を設けません。0 以外を入れたときだけその値を使います。'),
                field('推敲の方針（空欄 = 既定）', promptArea, '最後のユーザーメッセージ内に含めて送ります。出力形式の指定は自動で付加されます。'),
                field('「自動改善」の方針（空欄 = 既定）', guideArea),
                resetBtn,
            )),
    );
    container.appendChild(panel);
}

function updateSettingsStatus() {
    const el = document.getElementById('sv-st-status');
    if (!el || !state.store) return;
    const where = state.store.backendName === 'server' ? 'SillyTavern サーバー' : 'ブラウザ（IndexedDB）';
    el.textContent = `保存先: ${where} · ${state.store.listScenes().length} シーン${state.storageError ? '（サーバー保存に失敗したためブラウザを使用中）' : ''}`;
}

function registerSlashCommand() {
    try {
        const c = ctx();
        const { SlashCommandParser, SlashCommand } = c;
        if (!SlashCommandParser?.addCommandObject || !SlashCommand?.fromProps) return;
        SlashCommandParser.addCommandObject(SlashCommand.fromProps({
            name: 'scenevault',
            aliases: ['sv'],
            callback: async (_args, value) => {
                const v = String(value ?? '').trim();
                if (v === 'save' || v === 'select') state.selection.start();
                else await openLibrary();
                return '';
            },
            helpString: 'SceneVault を開きます。<code>/scenevault save</code> でチャットからシーンを選択して保存します。',
        }));
    } catch (err) {
        console.warn('[SceneVault] slash command registration failed', err);
    }
}

function bindEvents() {
    const c = ctx();
    const types = c.eventTypes ?? c.event_types;
    if (!c.eventSource || !types) return;
    c.eventSource.on(types.CHAT_CHANGED, () => state.selection?.stop());
    if (types.MORE_MESSAGES_LOADED) c.eventSource.on(types.MORE_MESSAGES_LOADED, () => state.selection?.syncWithChat());
    if (types.SETTINGS_UPDATED) c.eventSource.on(types.SETTINGS_UPDATED, () => refreshTheme());
}

async function init() {
    settings();
    state.selection = new ChatSelection({
        onSave: (indices) => saveSelection(indices),
        getTheme: refreshTheme,
    });
    addWandMenu();
    addSettingsPanel();
    registerSlashCommand();
    bindEvents();
    refreshTheme();
    try {
        await ready();
        state.store.onChange(updateSettingsStatus);
        updateSettingsStatus();
    } catch (err) {
        console.error('[SceneVault] init failed', err);
        const el = document.getElementById('sv-st-status');
        if (el) el.textContent = `初期化エラー: ${err.message}`;
    }
    globalThis.SceneVault = { version: VERSION, open: openLibrary, select: () => state.selection.start() };
}

// Third-party extensions are loaded after the app is ready; still guard for early loads.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => init());
} else {
    init();
}
