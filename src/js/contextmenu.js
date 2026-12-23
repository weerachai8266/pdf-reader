// Context-aware native right-click menus: editable inputs (Cut/Copy/Paste),
// selected PDF text, annotations, page thumbnails, and the page canvas.

import { state, hasDocument, rotatePage, deletePage, removeAnnot } from './docstate.js';
import { getTool } from './annotate.js';
import { setZoom } from './viewer.js';
import { cleanCopiedText } from './thai.js';
import { toast } from './dialog.js';

const ANNOT_SEL = '.annot-highlight, .annot-note, .annot-textbox, .annot-image, .annot-mark, .annot-shape, .annot-redact';

function isEditableInput(el) {
    if (!el) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA') return !el.disabled;
    if (el.tagName === 'INPUT') {
        const t = (el.type || 'text').toLowerCase();
        return !el.disabled && !['checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'range', 'file'].includes(t);
    }
    return false;
}

function editableMenu(el) {
    const readOnly = Boolean(el.readOnly);
    const hasSel = el.selectionStart !== el.selectionEnd;
    return [
        { role: 'undo', label: 'Undo', enabled: !readOnly },
        { role: 'redo', label: 'Redo', enabled: !readOnly },
        { type: 'separator' },
        { role: 'cut', label: 'Cut', enabled: !readOnly && hasSel },
        { role: 'copy', label: 'Copy', enabled: hasSel },
        { role: 'paste', label: 'Paste', enabled: !readOnly },
        { role: 'delete', label: 'Delete', enabled: !readOnly && hasSel },
        { type: 'separator' },
        { role: 'selectAll', label: 'Select All' },
    ];
}

function selectedTextMenu() {
    return [
        { id: 'ctx:copy', label: 'Copy' },
        { id: 'ctx:find-sel', label: 'Find Selected Text' },
        { type: 'separator' },
        { id: 'print', label: 'Print…' },
        { id: 'save', label: 'Save' },
    ];
}

function thumbMenu(canDelete) {
    return [
        { id: 'thumb:rotate-right', label: 'Rotate Clockwise' },
        { id: 'thumb:rotate-left', label: 'Rotate Counterclockwise' },
        { type: 'separator' },
        { id: 'insert-blank', label: 'Insert Blank Page…' },
        { id: 'extract', label: 'Extract Pages…' },
        { type: 'separator' },
        { id: 'thumb:delete', label: 'Delete Page', enabled: canDelete },
    ];
}

function annotMenu() {
    return [
        { id: 'annot:delete', label: 'Delete Annotation' },
    ];
}

function pageMenu(tool) {
    return [
        { id: 'tool-select', label: 'Select Text', checked: tool === 'select' },
        { id: 'tool-edit', label: 'Edit Text & Images', checked: tool === 'edit' },
        { id: 'tool-addtext', label: 'Add Text', checked: tool === 'addtext' },
        { id: 'tool-note', label: 'Add Note', checked: tool === 'note' },
        { id: 'tool-textbox', label: 'Text Box', checked: tool === 'textbox' },
        { id: 'tool-areatext', label: 'Copy Text from Area', checked: tool === 'areatext' },
        { type: 'separator' },
        { id: 'page:rotate-right', label: 'Rotate Page Clockwise' },
        { id: 'page:rotate-left', label: 'Rotate Page Counterclockwise' },
        { id: 'detect-forms', label: 'Detect Form Fields' },
        { type: 'separator' },
        { id: 'fit-width', label: 'Fit Width' },
        { id: 'fit-page', label: 'Fit Page' },
        { id: 'ctx:zoom-100', label: 'Actual Size (100%)' },
        { type: 'separator' },
        { id: 'find', label: 'Find…' },
        { id: 'print', label: 'Print…' },
        { id: 'save', label: 'Save' },
    ];
}

export function initContextMenu({ runCommand }) {
    document.addEventListener('contextmenu', async (e) => {
        const target = e.target;

        // 1. Editable input / textarea (form fields, search, edit box, dialogs).
        const input = target.closest('input, textarea, [contenteditable="true"]');
        if (isEditableInput(input)) {
            e.preventDefault();
            await window.host.showContextMenu(editableMenu(input));
            return;
        }

        if (!hasDocument()) return;

        // 2. Page thumbnail in the sidebar.
        const thumb = target.closest('#thumbs .thumb');
        if (thumb) {
            e.preventDefault();
            const idx = state.pages.findIndex((p) => p.key === thumb.dataset.key);
            if (idx < 0) return;
            const picked = await window.host.showContextMenu(thumbMenu(state.pages.length > 1));
            if (!picked) return;
            if (picked === 'thumb:rotate-right') rotatePage(idx, 90);
            else if (picked === 'thumb:rotate-left') rotatePage(idx, -90);
            else if (picked === 'thumb:delete') deletePage(idx);
            else runCommand(picked);
            return;
        }

        // 3. Annotation inside a page.
        const annotEl = target.closest(ANNOT_SEL);
        const pageDiv = target.closest('.page');
        if (annotEl && pageDiv && annotEl.dataset.id) {
            e.preventDefault();
            const picked = await window.host.showContextMenu(annotMenu());
            if (picked === 'annot:delete') removeAnnot(pageDiv.dataset.key, annotEl.dataset.id);
            return;
        }

        // 4. Selected text on the PDF page.
        const selText = window.getSelection()?.toString() || '';
        if (selText.trim() && target.closest('#viewer')) {
            e.preventDefault();
            const picked = await window.host.showContextMenu(selectedTextMenu());
            if (!picked) return;
            if (picked === 'ctx:copy') {
                await window.host.copyText(cleanCopiedText(selText));
                toast('คัดลอกข้อความแล้ว');
            } else if (picked === 'ctx:find-sel') {
                runCommand('find');
                const box = document.getElementById('search-input');
                if (box) {
                    box.value = cleanCopiedText(selText).trim();
                    box.dispatchEvent(new Event('input', { bubbles: true }));
                }
            } else {
                runCommand(picked);
            }
            return;
        }

        // 5. PDF page background.
        if (pageDiv) {
            e.preventDefault();
            const idx = state.pages.findIndex((p) => p.key === pageDiv.dataset.key);
            const picked = await window.host.showContextMenu(pageMenu(getTool()));
            if (!picked) return;
            if (picked === 'page:rotate-right' && idx >= 0) rotatePage(idx, 90);
            else if (picked === 'page:rotate-left' && idx >= 0) rotatePage(idx, -90);
            else if (picked === 'ctx:zoom-100') setZoom(1);
            else runCommand(picked);
        }
    });
}
