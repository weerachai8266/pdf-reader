// Floating style bar for fillable PDF form fields: lets the user pick any
// installed/bundled font for the whole form, and tweak font size or alignment
// of the active field. Appears above the focused text/choice field so the top
// toolbar stays a single row.

import { state, setDirty } from './docstate.js';
import { on } from './bus.js';
import { allViews } from './viewer.js';
import { loadCssFont } from './formfont.js';
import { icon } from './icons.js';

let bar = null;
let fontSelect = null;
let sizeInput = null;
let alignBtns = [];
let activeEl = null;
let activeSrc = null;
let fontsPromise = null;

function ensureFormStyle(src) {
    src.formStyle ??= { font: 'auto', fields: new Map() };
    return src.formStyle;
}

function isEditableFormControl(el) {
    if (!el || !el.closest('.annotationLayer')) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
    if (el.tagName === 'INPUT') {
        const t = (el.type || 'text').toLowerCase();
        return t === 'text' || t === 'password' || t === 'search';
    }
    return false;
}

function srcOfElement(el) {
    const pageDiv = el?.closest('.page');
    if (!pageDiv) return null;
    const entry = state.pages.find((p) => p.key === pageDiv.dataset.key);
    return entry ? state.sources.get(entry.srcId) : null;
}

async function applyFontToElement(el, fontKey, { explicit = false } = {}) {
    if (!fontKey || fontKey === 'auto') {
        const autoFont = el.dataset.autoFont || '';
        const resolved = autoFont ? await loadCssFont(autoFont) : null;
        if (resolved) {
            el.style.fontFamily = resolved.family;
            el.style.fontWeight = resolved.bold ? 'bold' : '';
            el.dataset.isLaksaman = resolved.isLaksaman ? '1' : '';
        } else {
            el.style.fontFamily = '';
            el.style.fontWeight = '';
            el.dataset.isLaksaman = '';
        }
    } else {
        const resolved = await loadCssFont(fontKey, { explicit });
        if (resolved) {
            el.style.fontFamily = resolved.family;
            el.style.fontWeight = resolved.bold ? 'bold' : '';
            el.dataset.isLaksaman = resolved.isLaksaman ? '1' : '';
        }
    }
    const pt = Number(el.dataset.formPtSize);
    if (pt > 0) {
        const scaled = el.dataset.isLaksaman ? pt * 0.67 : pt;
        el.style.fontSize = `calc(${Math.round(scaled * 10) / 10}px * var(--total-scale-factor))`;
    }
}

async function applyFontToSource(src, fontKey) {
    const explicit = Boolean(fontKey && fontKey !== 'auto');
    for (const view of allViews()) {
        if (view.entry.srcId !== src.id) continue;
        const controls = view.formLayerDiv.querySelectorAll(
            '.textWidgetAnnotation input, .textWidgetAnnotation textarea, .choiceWidgetAnnotation select',
        );
        for (const el of controls) {
            await applyFontToElement(el, fontKey, { explicit });
        }
    }
}

function buildBar() {
    if (bar) return bar;
    bar = document.createElement('div');
    bar.className = 'form-bar';
    bar.hidden = true;
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Form field formatting');

    fontSelect = document.createElement('select');
    fontSelect.className = 'form-bar-font';
    fontSelect.title = 'Font (ใช้กับทุกช่องฟอร์ม)';
    fontSelect.setAttribute('aria-label', 'Form font');
    fontSelect.append(new Option('Auto (ตามเอกสาร)', 'auto'));

    sizeInput = document.createElement('input');
    sizeInput.type = 'number';
    sizeInput.className = 'form-bar-size';
    sizeInput.min = '6';
    sizeInput.max = '72';
    sizeInput.step = '0.5';
    sizeInput.title = 'Font size (pt)';
    sizeInput.setAttribute('aria-label', 'Font size');

    alignBtns = [
        ['left', 'Align Left', 'align-left'],
        ['center', 'Align Center', 'align-center'],
        ['right', 'Align Right', 'align-right'],
    ].map(([val, title, ic]) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.align = val;
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.setAttribute('aria-pressed', 'false');
        btn.append(icon(ic));
        btn.addEventListener('mousedown', (e) => e.preventDefault());
        btn.addEventListener('click', () => setActiveAlign(val));
        return btn;
    });

    fontSelect.addEventListener('change', async () => {
        if (!activeSrc) return;
        const st = ensureFormStyle(activeSrc);
        st.font = fontSelect.value;
        setDirty(true);
        await applyFontToSource(activeSrc, st.font);
        activeEl?.focus();
    });

    sizeInput.addEventListener('change', () => {
        if (!activeEl || !activeSrc) return;
        const pt = Math.min(72, Math.max(6, Number(sizeInput.value) || 12));
        sizeInput.value = String(pt);
        const st = ensureFormStyle(activeSrc);
        const name = activeEl.name || activeEl.dataset.elementId;
        const prev = st.fields.get(name) || {};
        st.fields.set(name, { ...prev, size: pt });
        activeEl.dataset.formPtSize = String(pt);
        const scaled = activeEl.dataset.isLaksaman ? pt * 0.67 : pt;
        activeEl.style.fontSize = `calc(${Math.round(scaled * 10) / 10}px * var(--total-scale-factor))`;
        setDirty(true);
    });

    bar.append(fontSelect, sizeInput, ...alignBtns);
    document.body.append(bar);
    return bar;
}

async function populateFonts() {
    fontsPromise ??= window.host.formFonts().catch(() => []);
    const list = await fontsPromise;
    buildBar();
    if (fontSelect.options.length > 1) return;
    for (const f of list) fontSelect.append(new Option(f.label, f.key));
}

function setActiveAlign(val) {
    if (!activeEl || !activeSrc) return;
    const st = ensureFormStyle(activeSrc);
    const name = activeEl.name || activeEl.dataset.elementId;
    const prev = st.fields.get(name) || {};
    st.fields.set(name, { ...prev, align: val });
    activeEl.style.textAlign = val;
    for (const b of alignBtns) b.setAttribute('aria-pressed', String(b.dataset.align === val));
    setDirty(true);
    activeEl.focus();
}

function positionBar() {
    if (!bar || bar.hidden || !activeEl || !activeEl.isConnected) return;
    const r = activeEl.getBoundingClientRect();
    if (!r.width && !r.height) {
        hideBar();
        return;
    }
    const barRect = bar.getBoundingClientRect();
    const topAbove = r.top - barRect.height - 6;
    const top = topAbove >= 48 ? topAbove : r.bottom + 6;
    const maxLeft = Math.max(8, window.innerWidth - barRect.width - 8);
    const left = Math.min(maxLeft, Math.max(8, r.left));
    bar.style.top = `${Math.round(top)}px`;
    bar.style.left = `${Math.round(left)}px`;
}

function hideBar() {
    if (bar) bar.hidden = true;
    activeEl = null;
    activeSrc = null;
}

async function showBarFor(el) {
    const src = srcOfElement(el);
    if (!src) return;
    await populateFonts();
    activeEl = el;
    activeSrc = src;

    const st = src.formStyle;
    fontSelect.value = st?.font || 'auto';
    if (fontSelect.selectedIndex < 0) fontSelect.value = 'auto';

    const name = el.name || el.dataset.elementId;
    const ov = st?.fields?.get(name);
    const pt = ov?.size || Number(el.dataset.formPtSize) || 12;
    sizeInput.value = String(Math.round(pt * 2) / 2);

    const align = ov?.align || el.style.textAlign || 'left';
    for (const b of alignBtns) b.setAttribute('aria-pressed', String(b.dataset.align === align));

    bar.hidden = false;
    positionBar();
}

export function initFormBar(scroller) {
    scroller.addEventListener('focusin', (e) => {
        if (isEditableFormControl(e.target)) showBarFor(e.target);
    });
    document.addEventListener('focusout', () => {
        requestAnimationFrame(() => {
            const focused = document.activeElement;
            if (bar && !bar.hidden && focused && (bar.contains(focused) || isEditableFormControl(focused))) return;
            hideBar();
        });
    });
    scroller.addEventListener('scroll', positionBar, { passive: true });
    window.addEventListener('resize', positionBar);
    on('zoom-changed', () => requestAnimationFrame(positionBar));
    on('layout-changed', hideBar);
    on('tool-changed', (tool) => { if (tool !== 'select') hideBar(); });
}
