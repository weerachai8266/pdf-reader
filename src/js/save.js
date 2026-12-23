// Turns the in-memory document (page list + annotations) into PDF bytes.
//
// The first source is edited in place so its forms, bookmarks and metadata
// survive; pages from merged files are copied in. pdf-lib is imported only
// when saving so it doesn't slow down startup.

import { state } from './docstate.js';
import { HIGHLIGHT_OPACITY, NOTE_ICON_PX } from './config.js';
import { highlightRgb } from './colors.js';
import { optimize } from './qpdf.js';
import { quadFrame } from './annotgeom.js';
import { MARKUP_TYPES, drawMarkup } from './savemarkup.js';
import { cleanBaseFont, isGenericFormFont, THAI_FONT_RE, resolveFontBytes } from './formfont.js';

export const ENCRYPTED_HINT = 'ไฟล์นี้มีรหัสผ่าน ให้ใช้ Document → Remove Security ก่อน';

const NOTE_COLOR = [1, 0.82, 0.2];
// Characters outside Latin-1 can't be drawn with the standard PDF fonts
// pdf.js uses for field appearances (Thai comes out as garbage).
const NON_LATIN1 = /[^\u0000-\u00ff]/;

// Bytes of a source with any filled-in form values written by pdf.js.
export async function sourceBytes(src) {
    return src.pdf.annotationStorage.size > 0 ? src.pdf.saveDocument() : src.bytes;
}

function hasNonLatinFormValues(src) {
    const { map } = src.pdf.annotationStorage.serializable;
    if (!map) return false;
    for (const entry of map.values()) {
        const values = [].concat(entry?.value ?? []);
        if (values.some((v) => typeof v === 'string' && NON_LATIN1.test(v))) return true;
    }
    return false;
}

// True when the only possible change is form filling: one file, pages in
// their original order and rotation, and none of our own annotations.
function onlyFormChanges() {
    if (state.sources.size !== 1) return false;
    const [src] = state.sources.values();
    if (state.pages.length !== src.pdf.numPages) return false;
    const pagesUntouched = state.pages.every((p, i) => p.index === i && p.rotation === 0);
    const noAnnots = [...state.annots.values()].every((list) => list.length === 0);
    return pagesUntouched && noAnnots;
}

function hasCustomFormStyle(src) {
    const st = src?.formStyle;
    if (!st) return false;
    return (st.font && st.font !== 'auto') || st.defaultSize > 0 || Boolean(st.defaultAlign) || (st.fields && st.fields.size > 0);
}

// True when Save would rewrite the whole file (anything beyond filling
// Latin form values), which breaks existing digital signatures.
export function willRewriteFile() {
    const [firstSrc] = state.sources.values();
    return !(onlyFormChanges() && firstSrc && !hasNonLatinFormValues(firstSrc) && !hasCustomFormStyle(firstSrc));
}

// Returns { data, warnings }.
export async function buildPdf() {
    const formOnly = onlyFormChanges();
    const [firstSrc] = state.sources.values();

    // Fast path: pdf.js writes an incremental update, keeping the file exactly
    // as it was apart from the field values (also works for encrypted files).
    // Thai values or user-chosen form fonts/styles need appearances drawn via
    // pdf-lib below.
    if (formOnly && !hasNonLatinFormValues(firstSrc) && !hasCustomFormStyle(firstSrc)) {
        return { data: await sourceBytes(firstSrc), warnings: [] };
    }

    const lib = await loadPdfLib();
    const { PDFDocument } = lib;

    const docs = new Map();
    for (const src of state.sources.values()) {
        try {
            docs.set(src.id, await PDFDocument.load(await sourceBytes(src), { updateMetadata: false }));
        } catch (err) {
            if (!(err instanceof lib.EncryptedPDFError)) throw err;
            if (formOnly) {
                return {
                    data: await sourceBytes(firstSrc),
                    warnings: ['ไฟล์มีรหัสผ่าน: บันทึกค่าในฟอร์มแล้ว แต่ข้อความภาษาไทยในช่องอาจแสดงไม่ถูกต้องในโปรแกรมอื่น'],
                };
            }
            throw new Error(`"${src.name}": ${ENCRYPTED_HINT} (ตอนนี้บันทึกได้เฉพาะการกรอกฟอร์ม)`);
        }
    }

    const [baseId] = state.sources.keys();
    const base = docs.get(baseId);
    const basePages = base.getPages();

    // Copy foreign pages in one call per source.
    const foreign = new Map(); // "srcId:index" -> PDFPage
    for (const [srcId, doc] of docs) {
        if (srcId === baseId) continue;
        const indices = state.pages.filter((p) => p.srcId === srcId).map((p) => p.index);
        if (!indices.length) continue;
        const copied = await base.copyPages(doc, indices);
        indices.forEach((idx, n) => foreign.set(`${srcId}:${idx}`, copied[n]));
    }

    for (let i = base.getPageCount() - 1; i >= 0; i--) base.removePage(i);

    const imageCache = new Map();
    const fontFor = markupFonts(lib, base);
    for (const entry of state.pages) {
        const page = entry.srcId === baseId ? basePages[entry.index] : foreign.get(`${entry.srcId}:${entry.index}`);
        base.addPage(page);
        if (entry.rotation) {
            page.setRotation(lib.degrees((page.getRotation().angle + entry.rotation) % 360));
        }
        for (const annot of state.annots.get(entry.key) || []) {
            if (annot.type === 'highlight') drawHighlight(lib, page, annot);
            else if (annot.type === 'note') addNote(lib, base, page, annot);
            else if (annot.type === 'image') await drawImage(lib, base, page, annot, imageCache);
            else if (MARKUP_TYPES.has(annot.type)) await drawMarkup(lib, page, annot, fontFor);
        }
    }

    const warnings = await fixNonLatinAppearances(lib, base, firstSrc?.formStyle || null);
    base.setModificationDate(new Date());
    // Appearances are handled above; pdf-lib's own pass would use Helvetica.
    const saved = await base.save({ useObjectStreams: true, updateFieldAppearances: false });
    // pdf-lib keeps every object it parsed, including those of deleted pages;
    // qpdf writes only what is still referenced.
    let data = saved;
    try {
        data = await optimize(saved);
    } catch (err) {
        console.warn('optimize after save failed, keeping pdf-lib output', err);
    }
    return { data, warnings };
}

// The current document (merged pages, annotations, form values) as an
// unencrypted pdf-lib document, for tools that produce new files.
export async function buildEditable() {
    const { data, warnings } = await buildPdf();
    const lib = await loadPdfLib();
    try {
        return { lib, doc: await lib.PDFDocument.load(data, { updateMetadata: false }), warnings };
    } catch (err) {
        if (err instanceof lib.EncryptedPDFError) throw new Error(ENCRYPTED_HINT);
        throw err;
    }
}

// A source as a pdf-lib document, for tools that edit it in place.
export async function loadSourceDoc(src) {
    const lib = await loadPdfLib();
    try {
        return { lib, doc: await lib.PDFDocument.load(await sourceBytes(src), { updateMetadata: false }) };
    } catch (err) {
        if (err instanceof lib.EncryptedPDFError) throw new Error(ENCRYPTED_HINT);
        throw err;
    }
}

// ---- Thai form field appearances ---------------------------------------

function fieldText(lib, field) {
    if (field instanceof lib.PDFTextField) return field.getText() || '';
    if (field instanceof lib.PDFDropdown || field instanceof lib.PDFOptionList) return field.getSelected().join('');
    return '';
}

// Looks up a font key's /BaseFont inside a /DR or /Resources dictionary.
function lookupBaseFont(lib, resDict, fontKey) {
    if (!resDict || !fontKey) return '';
    const { PDFDict, PDFName } = lib;
    const fonts = resDict.lookupMaybe(PDFName.of('Font'), PDFDict);
    const font = fonts?.lookupMaybe(PDFName.of(fontKey), PDFDict);
    const base = font?.get(PDFName.of('BaseFont'));
    return base ? cleanBaseFont(base.toString()) : '';
}

// Finds the best Thai / document font declared in a page's /Resources /Font.
function pageBodyFont(lib, page) {
    if (!page) return '';
    const { PDFDict, PDFName } = lib;
    const res = page.node.Resources();
    const fonts = res?.lookupMaybe(PDFName.of('Font'), PDFDict);
    if (!fonts) return '';
    let firstNonGeneric = '';
    for (const key of fonts.keys()) {
        const font = fonts.lookupMaybe(key, PDFDict);
        const base = font?.get(PDFName.of('BaseFont'));
        const clean = base ? cleanBaseFont(base.toString()) : '';
        if (!clean || isGenericFormFont(clean)) continue;
        if (THAI_FONT_RE.test(clean)) return clean;
        if (!firstNonGeneric) firstNonGeneric = clean;
    }
    return firstNonGeneric;
}

// Finds the PDFPage that owns a widget annotation.
function pageOfWidget(lib, doc, widget) {
    const { PDFArray, PDFName, PDFRef } = lib;
    const pages = doc.getPages();
    const pRef = widget.dict.get(PDFName.of('P'));
    if (pRef instanceof PDFRef) {
        const hit = pages.find((p) => p.ref === pRef);
        if (hit) return hit;
    }
    const wRef = doc.context.getObjectRef(widget.dict);
    if (wRef) {
        for (const page of pages) {
            const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
            if (!annots) continue;
            for (let i = 0; i < annots.size(); i++) {
                if (annots.get(i) === wRef) return page;
            }
        }
    }
    return pages[0] || null;
}

// Resolves the intended BaseFont for a form field: its /DA font (via /DR or
// page resources) if non-generic, otherwise the page's Thai/body font.
function fieldTargetFont(lib, doc, field) {
    const { PDFDict, PDFName } = lib;
    const acro = field.acroField;
    const widget = acro.getWidgets()[0];
    const da = widget?.getDefaultAppearance?.() || acro.getDefaultAppearance?.() || '';
    const daMatch = String(da).match(/\/([^\s/]+)\s+([\d.]+)\s+Tf/);
    const fontKey = daMatch?.[1] || '';
    const daSize = daMatch ? Number(daMatch[2]) : 0;

    const acroForm = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
    const page = widget ? pageOfWidget(lib, doc, widget) : doc.getPages()[0];

    let resolved = '';
    if (fontKey) {
        const sources = [
            widget?.dict.lookupMaybe(PDFName.of('DR'), PDFDict),
            acro.dict.lookupMaybe(PDFName.of('DR'), PDFDict),
            acroForm?.lookupMaybe(PDFName.of('DR'), PDFDict),
            page?.node.Resources(),
        ];
        for (const src of sources) {
            const hit = lookupBaseFont(lib, src, fontKey);
            if (hit) {
                resolved = hit;
                break;
            }
        }
        if (!resolved && !isGenericFormFont(fontKey)) resolved = cleanBaseFont(fontKey);
    }

    if (!resolved || isGenericFormFont(resolved)) {
        resolved = pageBodyFont(lib, page);
    }
    return { baseFont: resolved, daSize };
}

// Redraw fields whose value needs a Thai font or whose font/size/alignment was
// customised by the user, embedding the matching font (or Laksaman for TH
// Sarabun, falling back to Windows' Tahoma).
async function fixNonLatinAppearances(lib, doc, formStyle = null) {
    let fields;
    try {
        fields = doc.getForm().getFields();
    } catch {
        return [];
    }
    const overrideFont = formStyle?.font && formStyle.font !== 'auto' ? formStyle.font : '';
    const defaultSize = formStyle?.defaultSize || 0;
    const defaultAlign = formStyle?.defaultAlign || '';
    const fieldOverrides = formStyle?.fields;
    const targets = fields.filter((f) => {
        try {
            const txt = fieldText(lib, f);
            if (NON_LATIN1.test(txt)) return true;
            if ((overrideFont || defaultSize > 0 || defaultAlign) && txt.length > 0) return true;
            if (fieldOverrides?.has(f.getName())) return true;
            return false;
        } catch {
            return false;
        }
    });
    if (!targets.length) return [];

    const embeddedCache = new Map();
    let defaultFont = undefined;
    const getDefaultFont = async () => {
        if (defaultFont === undefined) defaultFont = await embedThaiFont(doc);
        return defaultFont;
    };

    const ALIGN_MAP = {
        left: lib.TextAlignment.Left,
        center: lib.TextAlignment.Center,
        right: lib.TextAlignment.Right,
    };

    const failed = [];
    let missingAnyFont = false;
    for (const field of targets) {
        try {
            const ov = fieldOverrides?.get(field.getName());
            const { baseFont: detectedFont, daSize } = fieldTargetFont(lib, doc, field);
            const chosenFont = overrideFont || detectedFont;
            const explicit = Boolean(overrideFont);
            let font = null;
            let isLaksaman = false;
            if (chosenFont) {
                const hit = await resolveFontBytes(chosenFont, { explicit });
                if (hit?.bytes) {
                    isLaksaman = hit.isLaksaman;
                    if (!embeddedCache.has(hit.key)) {
                        embeddedCache.set(hit.key, await embedFontBytes(doc, hit.bytes));
                    }
                    font = embeddedCache.get(hit.key);
                }
            }
            if (!font) font = await getDefaultFont();
            if (!font) {
                missingAnyFont = true;
                continue;
            }
            if (field instanceof lib.PDFTextField) {
                const chosenSize = ov?.size > 0 ? ov.size : defaultSize;
                const wantSize = chosenSize > 0 ? chosenSize : daSize;
                if (chosenSize > 0) {
                    field.setFontSize(isLaksaman ? Math.round(wantSize * 0.67 * 10) / 10 : wantSize);
                } else if (isLaksaman && wantSize > 0) {
                    field.setFontSize(Math.round(wantSize * 0.67 * 10) / 10);
                }
                const chosenAlign = ov?.align || defaultAlign;
                if (chosenAlign && ALIGN_MAP[chosenAlign] !== undefined) {
                    field.setAlignment(ALIGN_MAP[chosenAlign]);
                }
            }
            field.updateAppearances(font);
        } catch (err) {
            console.warn('appearance update failed', field.getName(), err);
            failed.push(field.getName());
        }
    }
    const warnings = [];
    if (missingAnyFont) warnings.push('ไม่พบฟอนต์ภาษาไทยในเครื่อง ข้อความไทยในฟอร์มอาจแสดงไม่ถูกต้องในโปรแกรมอื่น');
    if (failed.length) warnings.push(`สร้างหน้าตาช่อง ${failed.join(', ')} ไม่สำเร็จ`);
    return warnings;
}

// Subset of Windows' Tahoma embedded in doc, or null if the font is missing.
export async function embedThaiFont(doc) {
    const fontBytes = await window.host.thaiFont();
    if (!fontBytes) return null;
    await loadFontkit();
    doc.registerFontkit(self.fontkit);
    return doc.embedFont(fontBytes, { subset: true });
}

// Embeds any TrueType font (subset) into doc.
export async function embedFontBytes(doc, bytes) {
    await loadFontkit();
    doc.registerFontkit(self.fontkit);
    return doc.embedFont(bytes, { subset: true });
}

export function loadPdfLib() {
    return import('../../node_modules/pdf-lib/dist/pdf-lib.esm.min.js');
}

let fontkitPromise = null;
function loadFontkit() {
    fontkitPromise ??= new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = new URL('../../node_modules/@pdf-lib/fontkit/dist/fontkit.umd.min.js', import.meta.url).href;
        script.onload = resolve;
        script.onerror = () => reject(new Error('โหลด fontkit ไม่สำเร็จ'));
        document.head.append(script);
    });
    return fontkitPromise;
}

// Text box fonts, embedded on first use: Tahoma (what the screen shows),
// or Helvetica for Latin text on a PC without Tahoma.
function markupFonts(lib, doc) {
    let tahoma;
    let helvetica;
    return async (text) => {
        tahoma ??= embedThaiFont(doc);
        const font = await tahoma;
        if (font) return font;
        if (NON_LATIN1.test(text)) throw new Error('ไม่พบฟอนต์ Tahoma ในเครื่อง จึงบันทึกกล่องข้อความภาษาไทยไม่ได้');
        helvetica ??= doc.embedFont(lib.StandardFonts.Helvetica);
        return helvetica;
    };
}

const quadBox = quadFrame;

// Highlights are flattened into the page as multiply-blended rectangles,
// which every PDF viewer and printer renders identically.
function drawHighlight(lib, page, annot) {
    const [r, g, b] = highlightRgb(annot.color);
    for (const quad of annot.quads) {
        const box = quadBox(quad);
        page.drawRectangle({
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
            rotate: lib.degrees(box.angle),
            color: lib.rgb(r, g, b),
            opacity: HIGHLIGHT_OPACITY,
            blendMode: lib.BlendMode.Multiply,
        });
    }
}

// Notes stay real /Text annotations so other readers show them as comments.
function addNote(lib, doc, page, annot) {
    const [x, y] = annot.at;
    const size = NOTE_ICON_PX * 0.75;
    const dict = doc.context.obj({
        Type: 'Annot',
        Subtype: 'Text',
        Rect: [x, y - size, x + size, y],
        Contents: lib.PDFHexString.fromText(annot.text),
        Name: 'Comment',
        C: NOTE_COLOR,
        F: 4,
        M: lib.PDFString.fromDate(new Date()),
    });
    page.node.addAnnot(doc.context.register(dict));
}

async function drawImage(lib, doc, page, annot, cache) {
    let image = cache.get(annot.dataUrl);
    if (!image) {
        image = await doc.embedPng(annot.dataUrl);
        cache.set(annot.dataUrl, image);
    }
    const box = quadBox(annot.quad);
    page.drawImage(image, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        rotate: lib.degrees(box.angle),
    });
}
