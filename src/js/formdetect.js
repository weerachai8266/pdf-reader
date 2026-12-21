// Tools > Detect Form Fields: scans flat PDF forms for dotted/underscored
// fill-in lines and checkbox squares (Unicode, Wingdings/Symbol PUA glyphs,
// or small drawn vector boxes) and turns them into real interactive AcroForm
// fields — just like macOS Preview's AutoFill Form.

import { pdfjsLib, loadPdf } from './pdfjs.js';
import { state, getPdfPage, replaceSource } from './docstate.js';
import { loadSourceDoc } from './save.js';
import { progressDialog, toast } from './dialog.js';

// Unicode & Wingdings/Symbol PUA square glyphs used as checkboxes in Word/PDF.
const CHECKBOX_CPS = new Set([
    0x2610, // BALLOT BOX ☐
    0x25a1, // WHITE SQUARE □
    0x25a2, // WHITE SQUARE WITH ROUNDED CORNERS ▢
    0x25fb, // WHITE MEDIUM SQUARE ◻
    0x2b1c, // WHITE LARGE SQUARE ⬜
    0x274f, // LOWER RIGHT DROP-SHADOWED WHITE SQUARE ❏
    0x2750, // UPPER RIGHT DROP-SHADOWED WHITE SQUARE ❐
    0x2751, // LOWER RIGHT SHADOWED WHITE SQUARE ❑
    0x2752, // UPPER RIGHT SHADOWED WHITE SQUARE ❒
    0xf06f, // Wingdings empty box 
    0xf070, // Wingdings box variant
    0xf071, // Wingdings shadowed box 
    0xf072, // Wingdings shadowed box 2
    0xf0a3, // Symbol/Wingdings square 
    0xf0a8, // Wingdings empty square 
    0xf0fe, // Wingdings ballot box
]);

// Thai combining marks have zero advance width.
function isThaiCombining(cp) {
    return cp === 0x0e31 || (cp >= 0x0e34 && cp <= 0x0e3a) || (cp >= 0x0e47 && cp <= 0x0e4e);
}

// Blank-line filler unit weight (4+ units = fillable blank).
function fillerUnits(cp) {
    if (cp === 0x2026) return 3; // HORIZONTAL ELLIPSIS …
    if (cp === 0x005f) return 1.5; // UNDERSCORE _
    if (cp === 0x002e || cp === 0x00b7 || cp === 0x2024) return 1; // . · ․
    return 0;
}

// Rough relative horizontal advance for splitting mixed runs like "บริษัท......ขอรับรองว่า".
function charWeight(cp) {
    if (isThaiCombining(cp)) return 0;
    if (cp === 0x2026) return 1.35;
    if (cp === 0x002e || cp === 0x00b7 || cp === 0x2024) return 0.45;
    if (cp === 0x0020 || cp === 0x00a0) return 0.4;
    return 1;
}

function mulMatrix(m1, m2) {
    return [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ];
}

function applyPoint(m, x, y) {
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function rectsOverlap(a, b, pad = 0) {
    const ax1 = Math.min(a[0], a[2]) - pad;
    const ay1 = Math.min(a[1], a[3]) - pad;
    const ax2 = Math.max(a[0], a[2]) + pad;
    const ay2 = Math.max(a[1], a[3]) + pad;
    const bx1 = Math.min(b[0], b[2]);
    const by1 = Math.min(b[1], b[3]);
    const bx2 = Math.max(b[0], b[2]);
    const by2 = Math.max(b[1], b[3]);
    const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
    const iy = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
    if (!ix || !iy) return false;
    const areaA = Math.max(1, (ax2 - ax1) * (ay2 - ay1));
    const areaB = Math.max(1, (bx2 - bx1) * (by2 - by1));
    return (ix * iy) / Math.min(areaA, areaB) > 0.25;
}

// Finds small stroked square rectangles in the page's vector content.
async function detectVectorCheckboxes(page) {
    const { OPS } = pdfjsLib;
    const out = [];
    let list;
    try {
        list = await page.getOperatorList();
    } catch {
        return out;
    }
    const stack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    let pendingRects = [];
    const STROKE_OPS = new Set([
        OPS.stroke, OPS.closeStroke, OPS.fillStroke,
        OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
    ]);
    for (let i = 0; i < list.fnArray.length; i++) {
        const fn = list.fnArray[i];
        const args = list.argsArray[i];
        if (fn === OPS.save) {
            stack.push(ctm);
        } else if (fn === OPS.restore) {
            ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
        } else if (fn === OPS.transform) {
            ctm = mulMatrix(ctm, args);
        } else if (fn === OPS.rectangle) {
            pendingRects.push(args);
        } else if (fn === OPS.constructPath) {
            // pdf.js v6: args = [paintOp, [pathData], minMax] where minMax is [x1, y1, x2, y2].
            const paintOp = args?.[0];
            const minMax = args?.[2];
            if (STROKE_OPS.has(paintOp) && minMax && minMax.length >= 4) {
                const p1 = applyPoint(ctm, minMax[0], minMax[1]);
                const p2 = applyPoint(ctm, minMax[2], minMax[3]);
                const x1 = Math.min(p1[0], p2[0]);
                const y1 = Math.min(p1[1], p2[1]);
                const x2 = Math.max(p1[0], p2[0]);
                const y2 = Math.max(p1[1], p2[1]);
                const bw = x2 - x1;
                const bh = y2 - y1;
                if (bw >= 7 && bw <= 20 && bh >= 7 && bh <= 20 && bw / bh >= 0.75 && bw / bh <= 1.33) {
                    out.push({ x: x1, y: y1, width: bw, height: bh });
                }
            }
        } else if (STROKE_OPS.has(fn)) {
            for (const [x, y, w, h] of pendingRects) {
                const p1 = applyPoint(ctm, x, y);
                const p2 = applyPoint(ctm, x + w, y + h);
                const x1 = Math.min(p1[0], p2[0]);
                const y1 = Math.min(p1[1], p2[1]);
                const x2 = Math.max(p1[0], p2[0]);
                const y2 = Math.max(p1[1], p2[1]);
                const bw = x2 - x1;
                const bh = y2 - y1;
                if (bw >= 7 && bw <= 20 && bh >= 7 && bh <= 20 && bw / bh >= 0.75 && bw / bh <= 1.33) {
                    out.push({ x: x1, y: y1, width: bw, height: bh });
                }
            }
            pendingRects = [];
        } else if (fn === OPS.endPath || fn === OPS.fill || fn === OPS.eoFill) {
            pendingRects = [];
        }
    }
    return out;
}

// Scans one pdf.js page and returns { texts: [...], checkboxes: [...] }
// skipping anything that overlaps existing AcroForm widgets.
async function detectOnPage(page) {
    const [tc, annots, vecBoxes] = await Promise.all([
        page.getTextContent(),
        page.getAnnotations({ intent: 'display' }).catch(() => []),
        detectVectorCheckboxes(page),
    ]);
    const existing = annots
        .filter((a) => a.fieldType === 'Tx' || a.fieldType === 'Btn' || a.fieldType === 'Ch')
        .map((a) => a.rect)
        .filter(Boolean);

    const checkboxes = [];
    const rawBlanks = [];

    for (const it of tc.items || []) {
        const str = it.str || '';
        if (!str || !it.transform) continue;
        // Skip rotated/vertical text for now.
        if (Math.abs(it.transform[1]) > 0.5 || Math.abs(it.transform[2]) > 0.5) continue;

        const fontSize = Math.hypot(it.transform[0], it.transform[1]) || it.height || 12;
        const itemX = it.transform[4];
        const baselineY = it.transform[5];
        const itemW = it.width || 0;
        if (itemW <= 0) continue;

        // Precompute cumulative weights for sub-span positioning.
        const cps = [...str].map((ch) => ch.codePointAt(0));
        const cum = new Array(cps.length + 1);
        cum[0] = 0;
        for (let i = 0; i < cps.length; i++) cum[i + 1] = cum[i] + charWeight(cps[i]);
        const totalW = cum[cps.length] || 1;
        const xAt = (idx) => itemX + itemW * (cum[idx] / totalW);

        // 1. Checkbox glyphs (standalone or leading a label).
        for (let i = 0; i < cps.length; i++) {
            if (!CHECKBOX_CPS.has(cps[i])) continue;
            const gx1 = xAt(i);
            const gx2 = xAt(i + 1);
            const gw = gx2 - gx1;
            const side = Math.min(Math.max(gw, fontSize * 0.65, 9), 18);
            const cx = gx1 + gw / 2;
            const cy = baselineY + fontSize * 0.32;
            checkboxes.push({
                x: cx - side / 2,
                y: cy - side / 2,
                width: side,
                height: side,
            });
        }

        // 2. Dotted / underscored fill-in spans.
        let i = 0;
        while (i < cps.length) {
            if (fillerUnits(cps[i]) === 0) {
                i++;
                continue;
            }
            const start = i;
            let units = 0;
            let lastFiller = i;
            while (i < cps.length) {
                const u = fillerUnits(cps[i]);
                if (u > 0) {
                    units += u;
                    lastFiller = i;
                    i++;
                } else if ((cps[i] === 0x0020 || cps[i] === 0x00a0) && i + 1 < cps.length && fillerUnits(cps[i + 1]) > 0) {
                    // Allow a single space inside a broken dot run ("...... .....").
                    i++;
                } else {
                    break;
                }
            }
            const x1 = xAt(start);
            const x2 = xAt(lastFiller + 1);
            if (units >= 4 && x2 - x1 >= 18) {
                rawBlanks.push({ x1, x2, baselineY, fontSize });
            }
        }
    }

    // Merge adjacent blank segments on the same baseline (Word splits dot runs).
    rawBlanks.sort((a, b) => Math.abs(a.baselineY - b.baselineY) <= 3 ? a.x1 - b.x1 : b.baselineY - a.baselineY);
    const merged = [];
    for (const seg of rawBlanks) {
        const prev = merged[merged.length - 1];
        if (prev && Math.abs(prev.baselineY - seg.baselineY) <= 3 && seg.x1 - prev.x2 <= Math.max(seg.fontSize * 0.9, 10)) {
            prev.x2 = Math.max(prev.x2, seg.x2);
            prev.fontSize = Math.max(prev.fontSize, seg.fontSize);
        } else {
            merged.push({ ...seg });
        }
    }

    // Add vector checkboxes that don't duplicate a glyph checkbox.
    for (const vb of vecBoxes) {
        const vr = [vb.x, vb.y, vb.x + vb.width, vb.y + vb.height];
        if (!checkboxes.some((cb) => rectsOverlap([cb.x, cb.y, cb.x + cb.width, cb.y + cb.height], vr, 2))) {
            checkboxes.push(vb);
        }
    }

    const texts = [];
    for (const m of merged) {
        const h = Math.max(m.fontSize * 1.25, 16);
        const y = m.baselineY - m.fontSize * 0.28;
        const rect = [m.x1, y, m.x2, y + h];
        if (existing.some((ex) => rectsOverlap(ex, rect, 2))) continue;
        texts.push({ x: m.x1, y, width: m.x2 - m.x1, height: h, fontSize: Math.round(m.fontSize * 2) / 2 });
    }

    const finalChecks = [];
    for (const cb of checkboxes) {
        const rect = [cb.x, cb.y, cb.x + cb.width, cb.y + cb.height];
        if (existing.some((ex) => rectsOverlap(ex, rect, 2))) continue;
        if (finalChecks.some((o) => rectsOverlap([o.x, o.y, o.x + o.width, o.y + o.height], rect, 2))) continue;
        finalChecks.push(cb);
    }

    return { texts, checkboxes: finalChecks };
}

// Quick text-only check on the first 2 pages to decide whether to show the
// flat-form hint (avoids calling getOperatorList during initial page load).
export async function looksLikeFlatForm(pdf) {
    const pagesToCheck = Math.min(pdf.numPages, 2);
    let hits = 0;
    for (let i = 1; i <= pagesToCheck; i++) {
        const page = await pdf.getPage(i);
        const tc = await page.getTextContent();
        for (const it of tc.items || []) {
            const str = it.str || '';
            let units = 0;
            for (const ch of str) {
                const cp = ch.codePointAt(0);
                if (CHECKBOX_CPS.has(cp)) {
                    hits++;
                    if (hits >= 3) return true;
                }
                const u = fillerUnits(cp);
                if (u > 0) units += u;
                else {
                    if (units >= 4) hits++;
                    units = 0;
                }
            }
            if (units >= 4) hits++;
            if (hits >= 3) return true;
        }
    }
    return false;
}

// Runs form field detection across all pages of the current document and adds
// real transparent AcroForm fields in place.
export async function detectFormFields() {
    if (!state.pages.length) return;
    const progress = progressDialog('Detect Form Fields');
    let totalText = 0;
    let totalCheck = 0;
    try {
        // Group pages by source so each source PDF is loaded and saved once.
        const bySource = new Map();
        for (const entry of state.pages) {
            if (!bySource.has(entry.srcId)) bySource.set(entry.srcId, []);
            bySource.get(entry.srcId).push(entry);
        }

        let scanned = 0;
        const totalPages = state.pages.length;
        const detections = new Map(); // srcId -> Map(pageIndex -> { texts, checkboxes })

        for (const [srcId, entries] of bySource) {
            const pageMap = new Map();
            for (const entry of entries) {
                if (progress.cancelled) { progress.close(); return; }
                progress.update(`กำลังตรวจหาช่องกรอกหน้า ${scanned + 1} / ${totalPages}…`, scanned / totalPages);
                const page = await getPdfPage(entry);
                const found = await detectOnPage(page);
                if (found.texts.length || found.checkboxes.length) {
                    pageMap.set(entry.index, found);
                    totalText += found.texts.length;
                    totalCheck += found.checkboxes.length;
                }
                scanned++;
            }
            if (pageMap.size) detections.set(srcId, pageMap);
        }

        if (!totalText && !totalCheck) {
            progress.close();
            toast('ไม่พบช่องกรอกหรือช่องติ๊กเพิ่มเติมในเอกสารนี้');
            return;
        }

        progress.update('กำลังสร้างช่องกรอกฟอร์ม…', 0.9);
        for (const [srcId, pageMap] of detections) {
            const src = state.sources.get(srcId);
            const { lib, doc } = await loadSourceDoc(src);
            const form = doc.getForm();
            const existingNames = new Set(form.getFields().map((f) => f.getName()));
            let seq = 1;
            const nextName = (prefix) => {
                while (existingNames.has(`${prefix}_${seq}`)) seq++;
                const name = `${prefix}_${seq++}`;
                existingNames.add(name);
                return name;
            };

            const pages = doc.getPages();
            for (const [pageIdx, found] of pageMap) {
                const page = pages[pageIdx];
                if (!page) continue;
                for (const t of found.texts) {
                    const field = form.createTextField(nextName('auto_text'));
                    field.addToPage(page, {
                        x: t.x,
                        y: t.y,
                        width: t.width,
                        height: t.height,
                        backgroundColor: undefined,
                        borderColor: undefined,
                        borderWidth: 0,
                    });
                    if (t.fontSize > 0) field.setFontSize(t.fontSize);
                    field.setAlignment(lib.TextAlignment.Center);
                }
                for (const cb of found.checkboxes) {
                    const box = form.createCheckBox(nextName('auto_check'));
                    box.addToPage(page, {
                        x: cb.x,
                        y: cb.y,
                        width: cb.width,
                        height: cb.height,
                        backgroundColor: undefined,
                        borderColor: undefined,
                        borderWidth: 0,
                    });
                    box.defaultUpdateAppearances();
                }
            }

            const bytes = await doc.save({ useObjectStreams: true, updateFieldAppearances: false });
            const pdf = await loadPdf(bytes);
            replaceSource(srcId, { bytes, pdf });
        }

        progress.close();
        const parts = [];
        if (totalText) parts.push(`ช่องข้อความ ${totalText}`);
        if (totalCheck) parts.push(`ช่องติ๊ก ${totalCheck}`);
        toast(`สร้างช่องกรอกฟอร์มแล้ว ${totalText + totalCheck} ช่อง (${parts.join(' · ')}) — คลิกเพื่อกรอกได้เลย`);
    } catch (err) {
        progress.close();
        console.error(err);
        toast(`ตรวจหาช่องฟอร์มไม่สำเร็จ: ${err?.message || err}`, 'error');
    }
}
