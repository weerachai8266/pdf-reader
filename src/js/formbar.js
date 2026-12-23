// Form field font, size and alignment controls — synced in TWO places:
// 1. Top toolbar (#toolbar-form): lets users pick a font/size/alignment BEFORE
//    clicking a field to type.
// 2. Floating bar (.form-bar): pops up right above the active field while typing.

import { state, setDirty } from './docstate.js';
import { on } from './bus.js';
import { allViews } from './viewer.js';
import { loadCssFont } from './formfont.js';
import { icon } from './icons.js';

let bar = null;
let fontSelect = null;
let sizeInput = null;
let alignBtns = [];
let tbFont = null;
let tbSize = null;
let tbAlignBtns = [];
let activeEl = null;
let activeSrc = null;
let fontsPromise = null;

function ensureFormStyle(src) {
    src.formStyle ??= { font: 'auto', defaultSize: 0, defaultAlign: '', fields: new Map() };
    return src.formStyle;
}

function primarySource() {
    if (activeSrc) return activeSrc;
    const first = state.sources.values().next().value;
    return first || null;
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

function allFormControlsOf(src) {
    const out = [];
    for (const view of allViews()) {
        if (view.entry.srcId !== src.id) continue;
        out.push(...view.formLayerDiv.querySelectorAll(
            '.textWidgetAnnotation input, .textWidgetAnnotation textarea, .choiceWidgetAnnotation select',
        ));
    }
    return out;
}

async function applyFontToSource(src, fontKey) {
    const explicit = Boolean(fontKey && fontKey !== 'auto');
    for (const el of allFormControlsOf(src)) {
        await applyFontToElement(el, fontKey, { explicit });
    }
}

function syncToolbar() {
    if (!tbFont) return;
    const src = primarySource();
    const st = src?.formStyle;
    const fontVal = st?.font || 'auto';
    tbFont.value = fontVal;
    if (tbFont.selectedIndex < 0) tbFont.value = 'auto';
    if (fontSelect) {
        fontSelect.value = fontVal;
        if (fontSelect.selectedIndex < 0) fontSelect.value = 'auto';
    }

    let pt = 0;
    let align = '';
    if (activeEl) {
        const name = activeEl.name || activeEl.dataset.elementId;
        const ov = st?.fields?.get(name);
        pt = ov?.size || Number(activeEl.dataset.formPtSize) || st?.defaultSize || 12;
        align = ov?.align || activeEl.style.textAlign || st?.defaultAlign || 'left';
    } else {
        pt = st?.defaultSize || 0;
        align = st?.defaultAlign || '';
    }
    tbSize.value = pt > 0 ? String(Math.round(pt * 2) / 2) : '';
    if (sizeInput && activeEl) sizeInput.value = String(Math.round((pt || 12) * 2) / 2);
    for (const b of tbAlignBtns) b.setAttribute('aria-pressed', String(b.dataset.formAlign === align));
    for (const b of alignBtns) b.setAttribute('aria-pressed', String(b.dataset.align === align));
}

async function setFontChoice(fontKey, refocus = false) {
    const src = primarySource();
    if (!src) return;
    const st = ensureFormStyle(src);
    st.font = fontKey;
    setDirty(true);
    syncToolbar();
    await applyFontToSource(src, st.font);
    if (refocus) activeEl?.focus();
}

function setSizeChoice(rawVal) {
    const src = primarySource();
    if (!src) return;
    const pt = Math.min(72, Math.max(6, Number(rawVal) || 12));
    const st = ensureFormStyle(src);
    if (activeEl) {
        const name = activeEl.name || activeEl.dataset.elementId;
        const prev = st.fields.get(name) || {};
        st.fields.set(name, { ...prev, size: pt });
        activeEl.dataset.formPtSize = String(pt);
        const scaled = activeEl.dataset.isLaksaman ? pt * 0.67 : pt;
        activeEl.style.fontSize = `calc(${Math.round(scaled * 10) / 10}px * var(--total-scale-factor))`;
    } else {
        // Chosen before clicking a field: apply as default for all fields.
        st.defaultSize = pt;
        for (const el of allFormControlsOf(src)) {
            const name = el.name || el.dataset.elementId;
            if (st.fields.get(name)?.size) continue;
            el.dataset.formPtSize = String(pt);
            const scaled = el.dataset.isLaksaman ? pt * 0.67 : pt;
            el.style.fontSize = `calc(${Math.round(scaled * 10) / 10}px * var(--total-scale-factor))`;
        }
    }
    setDirty(true);
    syncToolbar();
}

function setAlignChoice(val, refocus = false) {
    const src = primarySource();
    if (!src) return;
    const st = ensureFormStyle(src);
    if (activeEl) {
        const name = activeEl.name || activeEl.dataset.elementId;
        const prev = st.fields.get(name) || {};
        st.fields.set(name, { ...prev, align: val });
        activeEl.style.textAlign = val;
    } else {
        // Chosen before clicking a field: apply as default for all fields.
        st.defaultAlign = val;
        for (const el of allFormControlsOf(src)) {
            const name = el.name || el.dataset.elementId;
            if (st.fields.get(name)?.align) continue;
            el.style.textAlign = val;
        }
    }
    setDirty(true);
    syncToolbar();
    if (refocus) activeEl?.focus();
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
        btn.addEventListener('click', () => setAlignChoice(val, true));
        return btn;
    });

    fontSelect.addEventListener('change', () => setFontChoice(fontSelect.value, true));
    sizeInput.addEventListener('change', () => setSizeChoice(sizeInput.value));

    bar.append(fontSelect, sizeInput, ...alignBtns);
    document.body.append(bar);
    return bar;
}

async function populateFonts() {
    fontsPromise ??= window.host.formFonts().catch(() => []);
    const list = await fontsPromise;
    buildBar();
    for (const sel of [fontSelect, tbFont]) {
        if (!sel || sel.options.length > 1) continue;
        for (const f of list) sel.append(new Option(f.label, f.key));
    }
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
    syncToolbar();
}

async function showBarFor(el) {
    const src = srcOfElement(el);
    if (!src) return;
    await populateFonts();
    activeEl = el;
    activeSrc = src;
    syncToolbar();
    bar.hidden = false;
    positionBar();
}

export function initFormBar(scroller) {
    tbFont = document.getElementById('toolbar-form-font');
    tbSize = document.getElementById('toolbar-form-size');
    tbAlignBtns = [...document.querySelectorAll('#toolbar-form [data-form-align]')];

    populateFonts();

    tbFont?.addEventListener('change', () => setFontChoice(tbFont.value, Boolean(activeEl)));
    tbSize?.addEventListener('change', () => setSizeChoice(tbSize.value));
    for (const btn of tbAlignBtns) {
        btn.addEventListener('mousedown', (e) => e.preventDefault());
        btn.addEventListener('click', () => setAlignChoice(btn.dataset.formAlign, Boolean(activeEl)));
    }

    scroller.addEventListener('focusin', (e) => {
        if (isEditableFormControl(e.target)) showBarFor(e.target);
    });
    document.addEventListener('focusout', () => {
        requestAnimationFrame(() => {
            const focused = document.activeElement;
            const tb = document.getElementById('toolbar-form');
            if (bar && !bar.hidden && focused && (bar.contains(focused) || tb?.contains(focused) || isEditableFormControl(focused))) return;
            hideBar();
        });
    });
    scroller.addEventListener('scroll', positionBar, { passive: true });
    window.addEventListener('resize', positionBar);
    on('zoom-changed', () => requestAnimationFrame(positionBar));
    on('layout-changed', hideBar);
    on('pages-changed', syncToolbar);
    on('tool-changed', (tool) => { if (tool !== 'select') hideBar(); });
}
