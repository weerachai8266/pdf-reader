// Font matching for fillable PDF form fields.
//
// Thai forms (e.g. TH Sarabun New / Angsana New) often leave their AcroForm
// /DA pointing at a generic font like /Helv, or name a font that pdf.js
// doesn't apply to HTML <input> elements. Resolving the field's intended font
// (or the surrounding page font when /DA is generic) keeps typed text in the
// same typeface and metric proportions as the rest of the document, both on
// screen and when saved/printed.

const GENERIC_FONTS = new Set([
    'helv', 'helvetica', 'tiro', 'times', 'timesroman', 'timesnewroman',
    'cour', 'courier', 'zadb', 'zapfdingbats', 'symbol',
]);

// Opaque PDF resource keys like F1, TT0, C0_0, T1_0, R7, g_d0_f1.
const OPAQUE_KEY = /^(?:[a-z]\d+|fn\d+|tt\d+|t\d+_\d+|c\d+_\d+|g_d\d+_f\d+)$/i;

// Common Thai document fonts, preferred when picking a page's body font.
export const THAI_FONT_RE = /sarabun|angsana|cordia|browallia|laksaman|dillenia|eucrosia|freesia|iris|jasmine|kodchiang|lily|prompt|kanit|noto.*thai|leelawadee|tahoma|thsarabun/i;

export function cleanBaseFont(name) {
    return String(name || '')
        .replace(/^\//, '')
        .replace(/^[A-Z]{6}\+/, '')
        .replace(/-\d{3,}$/, '')
        .trim();
}

export function isGenericFormFont(name) {
    const clean = cleanBaseFont(name);
    if (!clean || OPAQUE_KEY.test(clean)) return true;
    const norm = clean
        .replace(/[,\-_ ]/g, '')
        .replace(/(bold|italic|oblique|regular|mt|ps|psmt)+$/gi, '')
        .toLowerCase();
    return !norm || GENERIC_FONTS.has(norm);
}

const cssCache = new Map(); // cacheKey -> Promise<{ family, bold, isLaksaman } | null>
const bytesCache = new Map(); // cacheKey -> Promise<{ key, bytes, isLaksaman } | null>
let faceSeq = 0;

// Finds font bytes for a PDF BaseFont name: installed system font first,
// then THSarabunNew when another Sarabun variant (e.g. THSarabunPSK) is
// missing, then bundled Laksaman when the document uses TH Sarabun.
export function resolveFontBytes(baseFont, { explicit = false } = {}) {
    const clean = cleanBaseFont(baseFont);
    if (!clean || (!explicit && isGenericFormFont(clean))) return Promise.resolve(null);
    const bold = /bold|black|heavy|semibold/i.test(clean);
    const cacheKey = `${clean.toLowerCase()}|${bold ? 1 : 0}`;
    if (!bytesCache.has(cacheKey)) {
        bytesCache.set(cacheKey, (async () => {
            const sys = await window.host.findFont(clean, bold).catch(() => null);
            if (sys?.bytes) return { key: sys.name || cacheKey, bytes: sys.bytes, isLaksaman: false };
            if (/sarabun/i.test(clean)) {
                const sarabun = await window.host.findFont('THSarabunNew', bold).catch(() => null);
                if (sarabun?.bytes) return { key: sarabun.name || 'THSarabunNew', bytes: sarabun.bytes, isLaksaman: false };
            }
            if (/sarabun|laksaman/i.test(clean)) {
                const key = bold ? 'laksaman-bold' : 'laksaman';
                const bytes = await window.host.editFont(key).catch(() => null);
                if (bytes) return { key, bytes, isLaksaman: true };
            }
            return null;
        })());
    }
    return bytesCache.get(cacheKey);
}

// Loads a matching FontFace into document.fonts so <input>/<textarea>/<select>
// renders with the exact metrics of the document's font.
export function loadCssFont(baseFont, { explicit = false } = {}) {
    const clean = cleanBaseFont(baseFont);
    if (!clean || (!explicit && isGenericFormFont(clean))) return Promise.resolve(null);
    const bold = /bold|black|heavy|semibold/i.test(clean);
    const cacheKey = `${clean.toLowerCase()}|${bold ? 1 : 0}`;
    if (!cssCache.has(cacheKey)) {
        cssCache.set(cacheKey, (async () => {
            const hit = await resolveFontBytes(clean, { explicit });
            if (!hit?.bytes) return null;
            const family = `PDFFormFont${++faceSeq}`;
            try {
                const face = new FontFace(family, hit.bytes);
                await face.load();
                document.fonts.add(face);
                return { family: `'${family}', var(--font-sans)`, bold, isLaksaman: hit.isLaksaman };
            } catch {
                return null;
            }
        })());
    }
    return cssCache.get(cacheKey);
}

// Extracts per-page body fonts and AcroForm /DR font key mappings from a source
// PDF once (cached on src.formFonts), since pdf.js v6's commonObjs doesn't
// expose raw /BaseFont names to the viewer.
export function getSourceFormFonts(src, loadPdfLib) {
    if (!src.formFonts) {
        src.formFonts = (async () => {
            const drFonts = new Map(); // fontKey -> BaseFont
            const pageFonts = []; // pageIndex -> BaseFont
            try {
                const lib = await loadPdfLib();
                const { PDFDict, PDFName } = lib;
                const doc = await lib.PDFDocument.load(src.bytes, { updateMetadata: false, ignoreEncryption: true });
                const readFontDict = (res) => {
                    const out = [];
                    const fonts = res?.lookupMaybe(PDFName.of('Font'), PDFDict);
                    if (!fonts) return out;
                    for (const key of fonts.keys()) {
                        const font = fonts.lookupMaybe(key, PDFDict);
                        const base = font?.get(PDFName.of('BaseFont'));
                        const clean = base ? cleanBaseFont(base.toString()) : '';
                        if (clean) out.push([key.decodeText(), clean]);
                    }
                    return out;
                };
                const acroForm = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
                for (const [k, v] of readFontDict(acroForm?.lookupMaybe(PDFName.of('DR'), PDFDict))) {
                    drFonts.set(k, v);
                }
                for (const page of doc.getPages()) {
                    const list = readFontDict(page.node.Resources());
                    let best = '';
                    for (const [k, clean] of list) {
                        if (!drFonts.has(k)) drFonts.set(k, clean);
                        if (isGenericFormFont(clean)) continue;
                        if (THAI_FONT_RE.test(clean)) {
                            best = clean;
                            break;
                        }
                        if (!best) best = clean;
                    }
                    pageFonts.push(best);
                }
            } catch {
                // Encrypted or malformed PDF: fall back to default viewer font.
            }
            return { drFonts, pageFonts };
        })();
    }
    return src.formFonts;
}
