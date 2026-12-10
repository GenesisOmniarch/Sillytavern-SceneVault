/**
 * SceneVault — in-chat message selection mode.
 *
 * Adds a checkbox to every rendered message and a floating action bar. The
 * SillyTavern chat array and message DOM content are never modified; the
 * checkboxes are removed when the mode ends.
 */

import { h, button, toast, stopKeyLeaks, checkControl } from './dom.js';
import { isToolCallRecord } from '../model.js';

export class ChatSelection {
    /**
     * @param {{onSave: (indices: number[]) => Promise<boolean>|boolean, getTheme: () => string}} opts
     */
    constructor(opts) {
        this.opts = opts;
        this.active = false;
        this.selected = new Set();
        this.known = 0;
        this.lastClicked = null;
        this.observer = null;
        this.bar = null;
    }

    get chat() {
        return globalThis.SillyTavern.getContext().chat ?? [];
    }

    /** Messages that can be saved: everything except tool call records. */
    selectable(i) {
        const msg = this.chat[i];
        return Boolean(msg) && !isToolCallRecord(msg);
    }

    selectableIndices() {
        return this.chat.map((_, i) => i).filter((i) => this.selectable(i));
    }

    start() {
        if (this.active) {
            this.bar?.querySelector('.sv-selbar__save')?.focus();
            return;
        }
        const ctx = globalThis.SillyTavern.getContext();
        if (ctx.characterId === undefined && !ctx.groupId) {
            toast('warning', 'キャラクターまたはグループのチャットを開いてから実行してください。');
            return;
        }
        if (!this.chat.length) {
            toast('warning', 'このチャットにはメッセージがありません。');
            return;
        }
        this.active = true;
        this.selected = new Set(this.selectableIndices());
        this.known = this.chat.length;
        this.lastClicked = null;
        document.body.classList.add('sv-selecting');
        this.decorateAll();

        const chatEl = document.getElementById('chat');
        if (chatEl) {
            this.observer = new MutationObserver(() => this.syncWithChat());
            this.observer.observe(chatEl, { childList: true, subtree: false });
        }
        this.renderBar();
    }

    stop() {
        if (!this.active) return;
        this.active = false;
        this.observer?.disconnect();
        this.observer = null;
        document.body.classList.remove('sv-selecting');
        document.querySelectorAll('#chat .sv-mes-check').forEach((el) => el.remove());
        document.querySelectorAll('#chat .mes.sv-mes-selected').forEach((el) => el.classList.remove('sv-mes-selected'));
        this.bar?.remove();
        this.bar = null;
    }

    syncWithChat() {
        if (!this.active) return;
        const len = this.chat.length;
        // Newly arrived messages follow the "selected by default" rule.
        for (let i = this.known; i < len; i++) if (this.selectable(i)) this.selected.add(i);
        for (const i of [...this.selected]) if (i >= len) this.selected.delete(i);
        this.known = len;
        this.decorateAll();
        this.updateBar();
    }

    decorateAll() {
        document.querySelectorAll('#chat .mes[mesid]').forEach((el) => this.decorate(el));
    }

    decorate(mes) {
        const idx = Number(mes.getAttribute('mesid'));
        if (!Number.isInteger(idx)) return;
        let box = mes.querySelector(':scope > .sv-mes-check');
        if (!this.selectable(idx)) {
            // Tool call records have no checkbox: they are never saved.
            box?.remove();
            this.selected.delete(idx);
            mes.classList.remove('sv-mes-selected');
            return;
        }
        if (!box) {
            box = checkControl({
                className: 'sv-mes-check',
                boxClass: 'sv-mes-check__box',
                title: 'クリックで選択 / Shift+クリックで範囲選択',
                ariaLabel: `メッセージ #${idx} を選択`,
                onToggle: (checked, shift) => this.toggle(idx, checked, shift),
            });
            mes.prepend(box);
        }
        const checked = this.selected.has(idx);
        box.querySelector('input').checked = checked;
        mes.classList.toggle('sv-mes-selected', checked);
    }

    toggle(idx, checked, shift) {
        if (shift && this.lastClicked !== null && this.lastClicked !== idx) {
            const [a, b] = [Math.min(this.lastClicked, idx), Math.max(this.lastClicked, idx)];
            for (let i = a; i <= b; i++) {
                if (checked && this.selectable(i)) this.selected.add(i);
                else this.selected.delete(i);
            }
        } else if (checked) {
            this.selected.add(idx);
        } else {
            this.selected.delete(idx);
        }
        this.lastClicked = idx;
        this.decorateAll();
        this.updateBar();
    }

    setAll(on) {
        this.selected = on ? new Set(this.selectableIndices()) : new Set();
        this.decorateAll();
        this.updateBar();
    }

    invert() {
        const next = new Set();
        for (const i of this.selectableIndices()) {
            if (!this.selected.has(i)) next.add(i);
        }
        this.selected = next;
        this.decorateAll();
        this.updateBar();
    }

    selectRange(from, to, mode) {
        const len = this.chat.length;
        if (!Number.isInteger(from) || !Number.isInteger(to)) {
            toast('warning', '範囲は数字で指定してください。');
            return;
        }
        const a = Math.max(0, Math.min(from, to));
        const b = Math.min(len - 1, Math.max(from, to));
        if (a > b) {
            toast('warning', `範囲は #0〜#${len - 1} の間で指定してください。`);
            return;
        }
        if (mode === 'only') this.selected = new Set();
        for (let i = a; i <= b; i++) {
            if (mode === 'remove') this.selected.delete(i);
            else if (this.selectable(i)) this.selected.add(i);
        }
        this.decorateAll();
        this.updateBar();
    }

    renderBar() {
        this.bar?.remove();
        const len = this.chat.length;
        const fromInput = h('input.sv-input.sv-input--num', { type: 'number', min: 0, max: len - 1, value: 0, 'aria-label': '範囲の開始番号' });
        const toInput = h('input.sv-input.sv-input--num', { type: 'number', min: 0, max: len - 1, value: len - 1, 'aria-label': '範囲の終了番号' });
        const range = (mode) => this.selectRange(parseInt(fromInput.value, 10), parseInt(toInput.value, 10), mode);

        this.counter = h('div.sv-selbar__count');
        this.hidden = h('div.sv-selbar__hint');
        const saveBtn = button('保存…', {
            icon: 'fa-bookmark', variant: 'primary', cls: 'sv-selbar__save',
            onClick: async () => {
                const indices = [...this.selected].sort((a, b) => a - b);
                if (!indices.length) {
                    toast('warning', '保存するメッセージを1件以上選択してください。');
                    return;
                }
                const saved = await this.opts.onSave(indices);
                if (saved) this.stop();
            },
        });
        this.saveBtn = saveBtn;
        this.bar = h('div.sv-selbar.sv-theme', { class: this.opts.getTheme() === 'light' ? 'sv-light' : undefined, role: 'toolbar', 'aria-label': 'SceneVault シーン選択' },
            h('div.sv-selbar__main', null,
                h('div.sv-selbar__title', null, h('span.sv-logo-dot'), 'シーンを選択'),
                this.counter,
                h('div.sv-selbar__group', null,
                    button('全選択', { icon: 'fa-check-double', size: 'sm', onClick: () => this.setAll(true) }),
                    button('全解除', { icon: 'fa-square', size: 'sm', onClick: () => this.setAll(false) }),
                    button('反転', { icon: 'fa-arrow-right-arrow-left', size: 'sm', onClick: () => this.invert() }),
                ),
                h('div.sv-selbar__group.sv-selbar__range', null,
                    h('span.sv-selbar__label', null, '範囲 #'), fromInput, h('span.sv-selbar__label', null, '〜 #'), toInput,
                    button('のみ選択', { size: 'sm', title: '指定範囲だけを選択', onClick: () => range('only') }),
                    button('追加', { size: 'sm', title: '指定範囲を選択に追加', onClick: () => range('add') }),
                    button('除外', { size: 'sm', title: '指定範囲を選択から除外', onClick: () => range('remove') }),
                ),
                h('div.sv-selbar__actions', null,
                    button('キャンセル', { onClick: () => this.stop() }),
                    saveBtn,
                ),
            ),
            this.hidden,
        );
        stopKeyLeaks(this.bar);
        document.body.appendChild(this.bar);
        this.updateBar();
    }

    updateBar() {
        if (!this.bar) return;
        const len = this.chat.length;
        const n = this.selected.size;
        this.counter.replaceChildren(h('b', null, String(n)), ` / ${len} 件`);
        this.saveBtn.disabled = n === 0;
        const rendered = new Set([...document.querySelectorAll('#chat .mes[mesid]')].map((el) => Number(el.getAttribute('mesid'))));
        const hiddenSelected = [...this.selected].filter((i) => !rendered.has(i)).length;
        const tips = ['チェックで選択／Shift+クリックで範囲選択。保存時は元の順序が維持され、チャット自体は変更されません。'];
        const toolRecords = len - this.selectableIndices().length;
        if (toolRecords) tips.push(`ツール呼び出しの記録（Tool calls）${toolRecords} 件は物語の本文ではないため、選択・保存の対象外です。`);
        if (hiddenSelected) tips.push(`画面に読み込まれていない ${hiddenSelected} 件も選択中です（「範囲」で調整できます）。`);
        this.hidden.textContent = tips.join(' ');
    }
}
