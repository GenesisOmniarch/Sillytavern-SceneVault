/**
 * SceneVault — tiny DOM toolkit and shared UI primitives (dialogs, popovers,
 * toasts). Everything is scoped under the `sv-` prefix.
 */

import { escapeHtml } from '../util.js';

/**
 * Hyperscript helper.
 * @param {string} tag   e.g. 'div.sv-card#id'
 * @param {object|null} [props]
 * @param {...any} children
 * @returns {HTMLElement}
 */
export function h(tag, props, ...children) {
    const [, name = 'div', rest = ''] = tag.match(/^([a-z0-9-]*)(.*)$/i);
    const el = document.createElement(name || 'div');
    for (const part of rest.match(/[.#][^.#]+/g) ?? []) {
        if (part[0] === '.') el.classList.add(part.slice(1));
        else el.id = part.slice(1);
    }
    if (props) {
        for (const [key, value] of Object.entries(props)) {
            if (value === undefined || value === null || value === false) continue;
            if (key === 'class') el.className += ` ${value}`;
            else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
            else if (key === 'dataset') Object.assign(el.dataset, value);
            else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
            else if (key === 'html') el.innerHTML = value;
            else if (key === 'value' && 'value' in el) el.value = value;
            else if (key in el && typeof value !== 'string') el[key] = value;
            else if (value === true) el.setAttribute(key, '');
            else el.setAttribute(key, value);
        }
    }
    append(el, children);
    return el;
}

function append(el, children) {
    for (const child of children.flat(Infinity)) {
        if (child === null || child === undefined || child === false) continue;
        el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
    }
}

export function icon(name, extra = '') {
    return h(`i.fa-solid.${name}.sv-icon`, { class: extra || undefined, 'aria-hidden': 'true' });
}

export function button(label, { icon: ic, variant = 'ghost', title, onClick, disabled, size, cls } = {}) {
    const b = h('button.sv-btn', {
        type: 'button',
        class: [`sv-btn--${variant}`, size ? `sv-btn--${size}` : '', cls ?? ''].join(' '),
        title: title ?? (label ? undefined : undefined),
        'aria-label': title ?? undefined,
        disabled: disabled ? true : undefined,
        onclick: onClick,
    });
    if (ic) b.appendChild(icon(ic));
    if (label) b.appendChild(h('span', null, label));
    return b;
}

export function iconButton(ic, title, onClick, cls = '') {
    return h('button.sv-icon-btn', { type: 'button', title, 'aria-label': title, onclick: onClick, class: cls || undefined }, icon(ic));
}

/**
 * Segmented control.
 * @param {Array<{value:string,label:string,icon?:string,title?:string}>} options
 */
export function segmented(options, value, onChange, { size } = {}) {
    const wrap = h('div.sv-seg', { role: 'radiogroup', class: size ? `sv-seg--${size}` : undefined });
    const render = (v) => {
        for (const b of wrap.children) b.classList.toggle('is-active', b.dataset.value === v);
        for (const b of wrap.children) b.setAttribute('aria-checked', String(b.dataset.value === v));
    };
    for (const opt of options) {
        wrap.appendChild(h('button.sv-seg__item', {
            type: 'button', role: 'radio', title: opt.title, dataset: { value: opt.value },
            onclick: () => {
                render(opt.value);
                onChange(opt.value);
            },
        }, opt.icon ? icon(opt.icon) : null, h('span', null, opt.label)));
    }
    render(value);
    wrap.setValue = render;
    return wrap;
}

export function toggleSwitch(label, checked, onChange, title) {
    const input = h('input', { type: 'checkbox', checked: Boolean(checked) });
    input.addEventListener('change', () => onChange(input.checked));
    const el = h('label.sv-switch', { title }, input, h('span.sv-switch__track', null, h('span.sv-switch__thumb')), label ? h('span.sv-switch__label', null, label) : null);
    el.input = input;
    return el;
}

/**
 * Custom checkbox that reports Shift-clicks reliably (a click on a <label> is
 * forwarded to its input without modifier keys, so pointer clicks are handled
 * on the label itself).
 * @param {{className?: string, title?: string, ariaLabel?: string, onToggle: (checked: boolean, shift: boolean) => void}} opts
 */
export function checkControl({ className = 'sv-check', boxClass = 'sv-check__box', title, ariaLabel, onToggle }) {
    const input = h('input', { type: 'checkbox', 'aria-label': ariaLabel });
    const label = h(`label.${className}`, { title }, input, h(`span.${boxClass}`, null, icon('fa-check')));
    label.addEventListener('click', (e) => {
        e.stopPropagation();
        if (input.disabled) {
            e.preventDefault();
            return;
        }
        if (e.target === input) {
            // keyboard activation (Space) or programmatic click
            onToggle(input.checked, e.shiftKey);
            return;
        }
        e.preventDefault();
        input.checked = !input.checked;
        onToggle(input.checked, e.shiftKey);
    });
    label.input = input;
    return label;
}

/* ------------------------------------------------------------------------ */
/* Layer host                                                                */
/* ------------------------------------------------------------------------ */

let layerHost = null;

/** Container for dialogs / toasts / popovers, always above the app. */
export function getLayerHost() {
    if (!layerHost || !layerHost.isConnected) {
        layerHost = h('div.sv-layer-host.sv-theme');
        stopKeyLeaks(layerHost);
        document.body.appendChild(layerHost);
    }
    return layerHost;
}

export function applyThemeClass(theme) {
    const host = getLayerHost();
    for (const el of [host, ...document.querySelectorAll('.sv-theme')]) {
        el.classList.toggle('sv-light', theme === 'light');
    }
}

/** Prevents keyboard events from reaching SillyTavern's global shortcuts. */
export function stopKeyLeaks(el) {
    for (const type of ['keydown', 'keyup', 'keypress']) {
        el.addEventListener(type, (e) => e.stopPropagation());
    }
}

/* ------------------------------------------------------------------------ */
/* Toasts                                                                    */
/* ------------------------------------------------------------------------ */

let toastWrap = null;

/**
 * @param {'info'|'success'|'warning'|'error'} type
 * @param {string} message
 * @param {{title?: string, timeout?: number, action?: {label:string, onClick: () => void}}} [opts]
 */
export function toast(type, message, opts = {}) {
    const host = getLayerHost();
    if (!toastWrap || !toastWrap.isConnected) {
        toastWrap = h('div.sv-toasts', { 'aria-live': 'polite' });
        host.appendChild(toastWrap);
    }
    const icons = { info: 'fa-circle-info', success: 'fa-circle-check', warning: 'fa-triangle-exclamation', error: 'fa-circle-xmark' };
    const close = () => {
        el.classList.add('is-leaving');
        setTimeout(() => el.remove(), 200);
    };
    const el = h(`div.sv-toast.sv-toast--${type}`, { role: type === 'error' ? 'alert' : 'status' },
        icon(icons[type] ?? icons.info, 'sv-toast__icon'),
        h('div.sv-toast__body', null,
            opts.title ? h('div.sv-toast__title', null, opts.title) : null,
            h('div.sv-toast__msg', null, message),
            opts.action ? h('button.sv-toast__action', { type: 'button', onclick: () => { opts.action.onClick(); close(); } }, opts.action.label) : null,
        ),
        h('button.sv-toast__close', { type: 'button', 'aria-label': '閉じる', onclick: close }, icon('fa-xmark')),
    );
    toastWrap.appendChild(el);
    const timeout = opts.timeout ?? (type === 'error' ? 9000 : type === 'warning' ? 7000 : 3500);
    if (timeout > 0) setTimeout(close, timeout);
    return close;
}

/* ------------------------------------------------------------------------ */
/* Dialogs                                                                   */
/* ------------------------------------------------------------------------ */

/**
 * Opens a modal dialog.
 * @param {{title: string, body: Node|Node[], actions?: Array<{label:string, variant?:string, icon?: string, value?: any, onClick?: (close: (v:any)=>void) => any, disabled?: boolean}>, width?: string, dismissable?: boolean, className?: string}} opts
 * @returns {{el: HTMLElement, close: (value?: any) => void, result: Promise<any>}}
 */
export function openDialog(opts) {
    const host = getLayerHost();
    const previouslyFocused = document.activeElement;
    let resolveFn;
    const result = new Promise((r) => (resolveFn = r));
    const close = (value) => {
        backdrop.classList.add('is-leaving');
        setTimeout(() => backdrop.remove(), 160);
        document.removeEventListener('keydown', onKey, true);
        if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus?.({ preventScroll: true });
        resolveFn(value);
    };
    const actions = (opts.actions ?? []).map((a) => {
        const b = button(a.label, {
            variant: a.variant ?? 'ghost',
            icon: a.icon,
            disabled: a.disabled,
            onClick: async () => {
                if (a.onClick) {
                    const r = await a.onClick(close);
                    if (r === false) return;
                    if (r !== undefined) return;
                    return;
                }
                close(a.value);
            },
        });
        if (a.id) b.dataset.action = a.id;
        return b;
    });
    const dialog = h('div.sv-dialog', {
        role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.title,
        class: opts.className, style: opts.width ? { width: opts.width } : undefined,
    },
    h('div.sv-dialog__head', null,
        h('h3.sv-dialog__title', null, opts.title),
        opts.dismissable === false ? null : iconButton('fa-xmark', '閉じる', () => close(undefined)),
    ),
    h('div.sv-dialog__body', null, opts.body),
    actions.length ? h('div.sv-dialog__foot', null, actions) : null,
    );
    const backdrop = h('div.sv-backdrop', {
        onmousedown: (e) => {
            if (e.target === backdrop && opts.dismissable !== false) close(undefined);
        },
    }, dialog);
    const onKey = (e) => {
        if (e.key === 'Escape' && opts.dismissable !== false && host.lastElementChild === backdrop) {
            e.stopPropagation();
            e.preventDefault();
            close(undefined);
        }
    };
    document.addEventListener('keydown', onKey, true);
    host.appendChild(backdrop);
    requestAnimationFrame(() => {
        const focusable = dialog.querySelector('[autofocus], input, textarea, select') ?? dialog.querySelector('.sv-btn--primary');
        focusable?.focus?.();
    });
    return { el: dialog, close, result };
}

export async function confirmDialog({ title, message, confirmLabel = 'OK', danger = false, cancelLabel = 'キャンセル' }) {
    const { result } = openDialog({
        title,
        body: h('p.sv-dialog__text', null, message),
        actions: [
            { label: cancelLabel, value: false },
            { label: confirmLabel, value: true, variant: danger ? 'danger' : 'primary' },
        ],
        width: '420px',
    });
    return Boolean(await result);
}

export async function promptDialog({ title, label, value = '', placeholder = '', confirmLabel = '保存', multiline = false }) {
    const input = multiline
        ? h('textarea.sv-input.sv-textarea', { rows: 4, placeholder, autofocus: true })
        : h('input.sv-input', { type: 'text', placeholder, autofocus: true });
    input.value = value;
    const dlg = openDialog({
        title,
        body: h('label.sv-field', null, label ? h('span.sv-field__label', null, label) : null, input),
        actions: [
            { label: 'キャンセル', value: null },
            { label: confirmLabel, variant: 'primary', onClick: (close) => close(input.value) },
        ],
        width: '440px',
    });
    input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !multiline && !e.isComposing) {
            e.preventDefault();
            dlg.close(input.value);
        }
    });
    return dlg.result;
}

/* ------------------------------------------------------------------------ */
/* Tag input                                                                 */
/* ------------------------------------------------------------------------ */

/**
 * Chip-style tag editor with suggestions.
 * @param {string[]} initial
 * @param {string[]} suggestions
 */
export function tagInput(initial, suggestions = [], onChange = () => { }) {
    let tags = [...initial];
    const chips = h('div.sv-taginput__chips');
    const input = h('input.sv-taginput__input', { type: 'text', placeholder: tags.length ? '' : 'タグを入力して Enter' });
    const sugg = h('div.sv-taginput__sugg');
    const wrap = h('div.sv-taginput', { onclick: () => input.focus() }, chips, input);
    const outer = h('div', null, wrap, sugg);

    const add = (t) => {
        t = t.trim().replace(/^#/, '').slice(0, 40);
        if (!t || tags.some((x) => x.toLowerCase() === t.toLowerCase())) return;
        tags.push(t);
        render();
    };
    const render = () => {
        chips.replaceChildren(...tags.map((t, i) => h('span.sv-chip.sv-chip--tag', null, `#${t}`,
            h('button.sv-chip__x', { type: 'button', 'aria-label': `${t} を削除`, onclick: (e) => { e.stopPropagation(); tags.splice(i, 1); render(); } }, icon('fa-xmark')))));
        input.placeholder = tags.length ? '' : 'タグを入力して Enter';
        const q = input.value.trim().toLowerCase();
        const avail = suggestions.filter((s) => !tags.some((t) => t.toLowerCase() === s.toLowerCase()) && (!q || s.toLowerCase().includes(q))).slice(0, 12);
        sugg.replaceChildren(...avail.map((s) => h('button.sv-chip.sv-chip--suggest', { type: 'button', onclick: () => { add(s); input.value = ''; render(); input.focus(); } }, `+ ${s}`)));
        onChange(tags);
    };
    input.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if ((e.key === 'Enter' || e.key === ',' || e.key === '、') && input.value.trim()) {
            e.preventDefault();
            add(input.value);
            input.value = '';
            render();
        } else if (e.key === 'Backspace' && !input.value && tags.length) {
            tags.pop();
            render();
        }
    });
    input.addEventListener('input', render);
    input.addEventListener('blur', () => {
        if (input.value.trim()) {
            add(input.value);
            input.value = '';
            render();
        }
    });
    render();
    outer.getTags = () => {
        if (input.value.trim()) {
            add(input.value);
            input.value = '';
        }
        return [...tags];
    };
    return outer;
}

/* ------------------------------------------------------------------------ */
/* Popover                                                                   */
/* ------------------------------------------------------------------------ */

let activePopover = null;

export function closePopover() {
    if (activePopover) {
        activePopover.cleanup();
        activePopover = null;
    }
}

/**
 * Shows a floating card anchored to an element.
 * @param {HTMLElement} anchor
 * @param {Node} content
 * @param {{className?: string, onClose?: () => void}} [opts]
 */
export function openPopover(anchor, content, opts = {}) {
    closePopover();
    const host = getLayerHost();
    const el = h('div.sv-popover', { class: opts.className, role: 'dialog' }, content);
    host.appendChild(el);

    const place = () => {
        const r = anchor.getBoundingClientRect();
        const pw = el.offsetWidth;
        const ph = el.offsetHeight;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        let left = Math.min(Math.max(8, r.left + r.width / 2 - pw / 2), vw - pw - 8);
        let top = r.bottom + 8;
        let below = true;
        if (top + ph > vh - 8 && r.top - ph - 8 > 8) {
            top = r.top - ph - 8;
            below = false;
        }
        top = Math.max(8, Math.min(top, vh - ph - 8));
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
        el.classList.toggle('is-above', !below);
    };
    place();

    const onDown = (e) => {
        if (!el.contains(e.target) && !anchor.contains(e.target)) closePopover();
    };
    const onKey = (e) => {
        if (e.key === 'Escape') {
            e.stopPropagation();
            closePopover();
        }
    };
    const onScroll = () => place();
    setTimeout(() => document.addEventListener('mousedown', onDown, true), 0);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onScroll);
    const scrollParents = [];
    let p = anchor.parentElement;
    while (p) {
        if (p.scrollHeight > p.clientHeight) {
            p.addEventListener('scroll', onScroll, { passive: true });
            scrollParents.push(p);
        }
        p = p.parentElement;
    }
    activePopover = {
        el,
        cleanup: () => {
            document.removeEventListener('mousedown', onDown, true);
            document.removeEventListener('keydown', onKey, true);
            window.removeEventListener('resize', onScroll);
            for (const sp of scrollParents) sp.removeEventListener('scroll', onScroll);
            el.remove();
            opts.onClose?.();
        },
    };
    return { el, close: closePopover, reposition: place };
}

/** Simple dropdown menu built on the popover. */
export function openMenu(anchor, items) {
    const list = h('div.sv-menu', { role: 'menu' }, items.filter(Boolean).map((it) => it === '-' ? h('div.sv-menu__sep') : h('button.sv-menu__item', {
        type: 'button', role: 'menuitem', class: it.danger ? 'is-danger' : undefined, disabled: it.disabled ? true : undefined,
        onclick: () => {
            closePopover();
            it.onClick();
        },
    }, it.icon ? icon(it.icon) : null, h('span', null, it.label), it.hint ? h('span.sv-menu__hint', null, it.hint) : null)));
    return openPopover(anchor, list, { className: 'sv-popover--menu' });
}

export function emptyState(ic, title, text, action) {
    return h('div.sv-empty', null,
        h('div.sv-empty__icon', null, icon(ic)),
        h('div.sv-empty__title', null, title),
        text ? h('div.sv-empty__text', null, text) : null,
        action ?? null,
    );
}

export { escapeHtml };
