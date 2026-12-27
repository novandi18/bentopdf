import type { WrappedPdfiumModule } from '@embedpdf/pdfium';
import type { Matrix } from '../ocr/types.js';
import { applyToPoint, applyToVector, invert } from '../ocr/geometry.js';

/**
 * Reads and changes the text of a PDF with PDFium, the engine that the PDF editor shows
 * pages with. The editor itself cannot change text, and keeps its engine to itself. So
 * this opens the PDF a second time, in a PDFium of its own.
 *
 * Everything here works in the thread that calls it. In the browser that is a worker
 * (edit-worker.ts). The tests call it directly.
 */

export type Pdfium = WrappedPdfiumModule;

/** On the page as it is shown, in points. The y axis points down. */
export interface Rect { x: number; y: number; width: number; height: number }

export interface PageInfo {
    /** Size of the page as it is shown, in points. */
    width: number;
    height: number;
    /** From the coordinates of the page's content to points on the page as it is shown. */
    toView: Matrix;
}

/** Why the visible text of a line cannot be changed. */
export type Obstacle =
    /** Not written from left to right on the page as it is shown. */
    | 'direction'
    /** Arabic, Hebrew, or a script whose letters join: they need shaping, which is not done here. */
    | 'script'
    /** Letters whose meaning the PDF does not tell. */
    | 'unknown';

export interface TextLine {
    /** Its place in the list of the page. Changes when the page does. */
    index: number;
    text: string;
    box: Rect;
    /** Where the letters stand: the y of the baseline at the start of the line. */
    baseline: number;
    /** Size of the letters, in points on the page as it is shown. */
    size: number;
    /** Red, green and blue, each 0 to 255. */
    color: [number, number, number];
    font: string;
    isBold: boolean;
    isItalic: boolean;
    isSerif: boolean;
    isMonospace: boolean;
    /** Text that is not drawn, such as the text that a scanner program put behind a scan. */
    isHidden: boolean;
    obstacle?: Obstacle;
    /**
     * The text is part of a group of the page, which is drawn like a picture. Other pages
     * may draw the same group, such as a letterhead: then it changes on all of them.
     */
    isInGroup?: boolean;
}

/** The fonts of this site that changed text can be written with, by what they can write. */
export type FontGroup = 'latin' | 'serif' | 'mono' | 'arabic' | 'hebrew' | 'jp' | 'kr' | 'sc' | 'tc';

/** The font of the line itself, or a font of this site in one of three styles. */
export type FontChoice = 'own' | 'sans' | 'serif' | 'mono';

/** A font that has to be loaded before a change can be made. */
export interface FontNeed {
    group: FontGroup;
    isBold: boolean;
    isItalic: boolean;
}

export const fontKey = ({ group, isBold, isItalic }: FontNeed) => `${group}-${isBold ? 'bold' : 'regular'}${isItalic ? '-italic' : ''}`;

export interface LineChange {
    /** Nothing removes the line. */
    text: string;
    /** Size of the letters, in points on the page as it is shown. As it was when left out. */
    size?: number;
    color?: [number, number, number];
    /** With its own font when left out. A font of this site is also used when the own font lacks a letter. */
    font?: FontChoice;
}

/** Text that is written over a part of the page which is painted over first, such as a line of a scan. */
export interface CoverChange {
    /** The part of the page that is painted over, on the page as it is shown. */
    box: Rect;
    /** Where the letters stand: the start and the end of the baseline of the old text, on the page as it is shown. */
    from: { x: number; y: number };
    to: { x: number; y: number };
    /** Nothing only removes the old text. */
    text: string;
    /** The text that was there. The new text gets the width that a letter of it had. */
    oldText: string;
    /** Right edge of the available space, before the next column on a scan. */
    rightEdge?: number;
    /** Size estimated from the scan before the user adjusted it. */
    originalSize?: number;
    /** Size of the letters, in points on the page as it is shown. */
    size: number;
    color?: [number, number, number];
    /** A serif font when left out: a picture does not tell its font. */
    font?: Exclude<FontChoice, 'own'>;
    isBold?: boolean;
    isItalic?: boolean;
}

export type ChangeOutcome =
    | {
        status: 'done';
        /** Whether the line is written with its own font, or with a font of this site. */
        font: 'own' | 'site';
        /** How much narrower the letters were made to fit the line into its room: 1 is not at all. */
        squeezed: number;
        /** The line is longer than its room, also with narrower letters. */
        isTooLong: boolean;
        /** Final point size when fitting a long replacement also required a smaller font. */
        fittedSize?: number;
        /** Where the line is in the list of the page now. -1 when it was removed, or is part of another line now. */
        line: number;
    }
    /** Nothing was changed. Load this font with addFont(), then ask again. */
    | { status: 'font'; need: FontNeed }
    /** Nothing was changed: the line cannot be changed, or no font can write these letters. */
    | { status: 'refused'; reason: Obstacle | 'letters'; letters?: string };

export interface Picture {
    width: number;
    height: number;
    /** Four bytes for each pixel: red, green, blue, and how opaque it is. */
    data: Uint8ClampedArray;
}

export class EditError extends Error {
    constructor(public reason: 'open' | 'password' | 'page' | 'save' | 'line', message?: string) {
        super(message ?? `The PDF could not be changed (${reason}).`);
        this.name = 'EditError';
    }
}

/** A text object of the page: one piece of text that is drawn in one go. */
interface TextObject {
    pointer: number;
    /** The picture-like group ("form") that it is part of, or nothing when it is part of the page itself. */
    parent: number;
    /** Place of the object, or of the outermost group around it, among the objects of the page. */
    top: number;
    /** From the coordinates of the text to those of the page's content. */
    matrix: Matrix;
}

/** A letter of the page as PDFium gives it. */
interface Glyph {
    text: string;
    object: number;
    /** In the coordinates of the page's content. */
    left: number;
    right: number;
    bottom: number;
    top: number;
    originX: number;
    originY: number;
}

interface LineRecord extends TextLine {
    objects: number[];
    /** Where the first letter stands, in the coordinates of the page's content. */
    start: { x: number; y: number };
}

interface LoadedPage {
    pointer: number;
    text: number;
    info: PageInfo;
    lines: LineRecord[] | null;
    objects: Map<number, TextObject> | null;
}

const TEXT_OBJECT = 1;
const FORM_OBJECT = 5;
const INVISIBLE = 3;
/** Text in a group in a group in a group is rare. Deeper than this is a PDF that was made to break readers. */
const DEEPEST_GROUP = 6;
/** Flags of a font, as the PDF format numbers them. */
const FIXED_PITCH = 1;
const SERIF = 2;
const ITALIC = 64;
const FORCE_BOLD = 1 << 18;
/** The password of the PDF is wrong, or missing. */
const PASSWORD_ERROR = 4;
/** Pages that stay open. A long PDF would otherwise fill the memory of the engine. */
const OPEN_PAGES = 6;
/** Two pieces of text on one line are parts of one line up to this gap, in sizes of the letters. Wider is a column or a table cell. */
const WIDEST_GAP = 1.8;
/** Letters that are this much higher or lower, in sizes of the letters, are on another line. */
const BASELINE_SHIFT = 0.45;
/** A line may become this much narrower to fit into its room. Narrower than that is hard to read. */
const NARROWEST = 0.85;
function fitLine(width: number, room: number, size: number) {
    const ratio = width > room && width > 0 ? Math.max(0, room / width) : 1;
    const squeezed = Math.max(NARROWEST, ratio);
    const reduction = Math.min(1, Math.max(4 / size, ratio / squeezed));
    const isTooLong = width * squeezed * reduction > room + 0.5;
    return {
        squeezed,
        isTooLong,
        ...(reduction < 1 && { fittedSize: size * reduction }),
    };
}
/** The width of a line is kept when the new font is up to this much wider or narrower than the old one. */
const WIDTH_RANGE = [0.7, 1.4];
/** A letter that no font has. Fonts draw the same sign for it as for every letter that they miss. */
const NO_LETTER = '\ue83a';
const TRUETYPE = 2;
/** Far from every page, in points. */
const AWAY = 20000;
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;
const KANA = /[\u3040-\u30ff\u31f0-\u31ff]/;
const HAN = /[\u2e80-\u2fdf\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const ARABIC = /[\u0600-\u08ff\ufb50-\ufdff\ufe70-\ufefc]/;
const HEBREW = /[\u0590-\u05ff\ufb1d-\ufb4f]/;

/** The fonts of this site that can write a text. The text of the page tells Japanese from Chinese. */
export function fontGroupFor(text: string, around = ''): FontGroup {
    if (HANGUL.test(text)) return 'kr';
    if (KANA.test(text)) return 'jp';
    if (HAN.test(text)) return KANA.test(around) ? 'jp' : 'sc';
    if (ARABIC.test(text)) return 'arabic';
    if (HEBREW.test(text)) return 'hebrew';
    return 'latin';
}

const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
/** Scripts in which letters change shape or place next to each other. */
const SHAPED = /[\u0900-\u0dff\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff]/;

const multiply = (first: Matrix, second: Matrix): Matrix => [
    first[0] * second[0] + first[1] * second[2],
    first[0] * second[1] + first[1] * second[3],
    first[2] * second[0] + first[3] * second[2],
    first[2] * second[1] + first[3] * second[3],
    first[4] * second[0] + first[5] * second[2] + second[4],
    first[4] * second[1] + first[5] * second[3] + second[5],
];

/** A PDF that is open to be changed. Call close() when it is not needed anymore. */
export class EditDocument {
    readonly pageCount: number;
    private readonly file: number;
    private readonly pointer: number;
    private readonly pages = new Map<number, LoadedPage>();
    private readonly fonts = new Map<string, number>();
    private isClosed = false;

    constructor(private readonly module: Pdfium, bytes: Uint8Array, password = '') {
        const { wasmExports } = module.pdfium;
        // PDFium reads from these bytes for as long as the document is open.
        this.file = wasmExports.malloc(bytes.length);
        this.heap.set(bytes, this.file);
        this.pointer = module.FPDF_LoadMemDocument(this.file, bytes.length, password);
        if (!this.pointer) {
            const reason = module.FPDF_GetLastError() === PASSWORD_ERROR ? 'password' : 'open';
            wasmExports.free(this.file);
            throw new EditError(reason);
        }
        this.pageCount = module.FPDF_GetPageCount(this.pointer);
    }

    /** The memory of the engine. Read anew each time: it moves when it grows. */
    private get heap() {
        return (this.module.pdfium as unknown as { HEAPU8: Uint8Array }).HEAPU8;
    }

    /** Memory of the engine for the time of one call. */
    private scoped<T>(run: (allocate: (bytes: number) => number) => T): T {
        const { malloc, free } = this.module.pdfium.wasmExports;
        const blocks: number[] = [];
        try {
            return run((bytes) => {
                const block = malloc(bytes);
                blocks.push(block);
                return block;
            });
        } finally {
            blocks.forEach(block => free(block));
        }
    }

    private numbers(pointer: number, count: number, type: 'float' | 'double' | 'i32') {
        const size = type === 'double' ? 8 : 4;
        return Array.from({ length: count }, (_, index) => this.module.pdfium.getValue(pointer + index * size, type) as number);
    }

    private load(index: number): LoadedPage {
        const loaded = this.pages.get(index);
        if (loaded) {
            // Moves it to the end: the page that was used longest ago is the first.
            this.pages.delete(index);
            this.pages.set(index, loaded);
            return loaded;
        }
        if (index < 0 || index >= this.pageCount) throw new EditError('page');
        const { module } = this;
        const pointer = module.FPDF_LoadPage(this.pointer, index);
        if (!pointer) throw new EditError('page');
        const width = module.FPDF_GetPageWidthF(pointer);
        const height = module.FPDF_GetPageHeightF(pointer);
        const page: LoadedPage = { pointer, text: module.FPDFText_LoadPage(pointer), info: { width, height, toView: this.viewMatrix(pointer, width, height) }, lines: null, objects: null };
        this.pages.set(index, page);
        if (this.pages.size > OPEN_PAGES) this.unload(this.pages.keys().next().value as number);
        return page;
    }

    private unload(index: number) {
        const page = this.pages.get(index);
        if (!page) return;
        this.module.FPDFText_ClosePage(page.text);
        this.module.FPDF_ClosePage(page.pointer);
        this.pages.delete(index);
    }

    /**
     * PDFium knows how a page is turned and which part of it is shown. It tells where
     * three points of the content are shown, which gives the whole mapping.
     */
    private viewMatrix(page: number, width: number, height: number): Matrix {
        // PDFium answers in whole pixels. So it is asked about a page that is drawn very large.
        const scale = 200;
        const far = 1000;
        return this.scoped((allocate) => {
            const where = (x: number, y: number) => {
                const out = allocate(8);
                this.module.FPDF_PageToDevice(page, 0, 0, Math.round(width * scale), Math.round(height * scale), 0, x, y, out, out + 4);
                const [viewX, viewY] = this.numbers(out, 2, 'i32');
                return { x: viewX / scale, y: viewY / scale };
            };
            const origin = where(0, 0);
            const right = where(far, 0);
            const up = where(0, far);
            return [
                (right.x - origin.x) / far, (right.y - origin.y) / far,
                (up.x - origin.x) / far, (up.y - origin.y) / far,
                origin.x, origin.y,
            ] as Matrix;
        });
    }

    /** The sizes of all pages as they are shown, in points. Fast: no page is opened for it. */
    sizes(): { width: number; height: number }[] {
        return this.scoped((allocate) => {
            const out = allocate(8);
            return Array.from({ length: this.pageCount }, (_, index) => {
                if (!this.module.FPDF_GetPageSizeByIndexF(this.pointer, index, out)) return { width: 612, height: 792 };
                const [width, height] = this.numbers(out, 2, 'float');
                return { width, height };
            });
        });
    }

    pageInfo(index: number): PageInfo {
        return this.load(index).info;
    }

    /** A picture of the page, with this many pixels for each point. */
    render(index: number, scale: number): Picture {
        const { module } = this;
        const page = this.load(index);
        const width = Math.max(1, Math.round(page.info.width * scale));
        const height = Math.max(1, Math.round(page.info.height * scale));
        const BGRA = 4;
        const WITH_ANNOTATIONS = 0x01;
        const AS_RGBA = 0x10;
        const bitmap = module.FPDFBitmap_CreateEx(width, height, BGRA, 0, 0);
        if (!bitmap) throw new EditError('page', 'The page is too large to be drawn.');
        try {
            module.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
            module.FPDF_RenderPageBitmap(bitmap, page.pointer, 0, 0, width, height, 0, WITH_ANNOTATIONS | AS_RGBA);
            const buffer = module.FPDFBitmap_GetBuffer(bitmap);
            const stride = module.FPDFBitmap_GetStride(bitmap);
            const data = new Uint8ClampedArray(width * height * 4);
            const heap = this.heap;
            for (let row = 0; row < height; row++) {
                data.set(heap.subarray(buffer + row * stride, buffer + row * stride + width * 4), row * width * 4);
            }
            return { width, height, data };
        } finally {
            module.FPDFBitmap_Destroy(bitmap);
        }
    }

    /** The text objects of a page, also those in groups, by their pointers. */
    private objectsOf(page: LoadedPage) {
        if (page.objects) return page.objects;
        const { module } = this;
        const objects = new Map<number, TextObject>();
        const matrixOf = (object: number): Matrix => this.scoped((allocate) => {
            const out = allocate(24);
            return module.FPDFPageObj_GetMatrix(object, out) ? this.numbers(out, 6, 'float') as Matrix : [1, 0, 0, 1, 0, 0];
        });
        const visit = (object: number, parent: number, top: number, outer: Matrix, depth: number) => {
            const type = module.FPDFPageObj_GetType(object);
            const matrix = multiply(matrixOf(object), outer);
            if (type === TEXT_OBJECT) objects.set(object, { pointer: object, parent, top, matrix });
            if (type !== FORM_OBJECT || depth >= DEEPEST_GROUP) return;
            const count = module.FPDFFormObj_CountObjects(object);
            for (let index = 0; index < count; index++) visit(module.FPDFFormObj_GetObject(object, index), object, top, matrix, depth + 1);
        };
        const count = module.FPDFPage_CountObjects(page.pointer);
        for (let index = 0; index < count; index++) visit(module.FPDFPage_GetObject(page.pointer, index), 0, index, [1, 0, 0, 1, 0, 0], 0);
        page.objects = objects;
        return objects;
    }

    /** The letters of a page, in the order in which PDFium reads them. Nothing for the end of a line. */
    private glyphsOf(page: LoadedPage): (Glyph | null)[] {
        const { module } = this;
        if (!page.text) return [];
        const count = module.FPDFText_CountChars(page.text);
        return this.scoped((allocate) => {
            const box = allocate(32);
            const origin = allocate(16);
            const glyphs: (Glyph | null)[] = [];
            for (let index = 0; index < count; index++) {
                const code = module.FPDFText_GetUnicode(page.text, index);
                if (code === 0x0d || code === 0x0a) {
                    glyphs.push(null);
                    continue;
                }
                // 0xFFFE stands for a hyphen at the end of a line that is not part of the word.
                if (code === 0xfffe || code === 0xad) continue;
                const object = module.FPDFText_IsGenerated(page.text, index) ? 0 : module.FPDFText_GetTextObject(page.text, index);
                module.FPDFText_GetCharBox(page.text, index, box, box + 8, box + 16, box + 24);
                module.FPDFText_GetCharOrigin(page.text, index, origin, origin + 8);
                const [left, right, bottom, top] = this.numbers(box, 4, 'double');
                const [originX, originY] = this.numbers(origin, 2, 'double');
                const text = code === 0 || code === 0xffff ? '\ufffd' : String.fromCodePoint(code);
                glyphs.push({ text, object, left, right, bottom, top, originX, originY });
            }
            return glyphs;
        });
    }

    private fontOf(object: number) {
        const { module } = this;
        const font = module.FPDFTextObj_GetFont(object);
        const name = font ? this.scoped((allocate) => {
            const length = module.FPDFFont_GetBaseFontName(font, 0, 0);
            if (length <= 1) return '';
            const out = allocate(length);
            module.FPDFFont_GetBaseFontName(font, out, length);
            return module.pdfium.UTF8ToString(out);
        }) : '';
        const flags = font ? module.FPDFFont_GetFlags(font) : 0;
        const weight = font ? module.FPDFFont_GetWeight(font) : 400;
        // A font in a PDF often has six letters and a plus sign before its name, which tell nothing.
        const plain = name.replace(/^[A-Z]{6}\+/, '');
        return {
            name: plain,
            isBold: weight >= 600 || Boolean(flags & FORCE_BOLD) || /bold|black|heavy|semibold|demi/i.test(plain),
            isItalic: Boolean(flags & ITALIC) || /italic|oblique/i.test(plain),
            // The fonts that every reader has come without flags. Their names tell.
            isSerif: (Boolean(flags & SERIF) || /times|georgia|garamond|minion|cambria|palatino|century|bookman|serif/i.test(plain))
                && !/sans|arial|helvet|verdana|tahoma|calibri/i.test(plain),
            isMonospace: Boolean(flags & FIXED_PITCH) || /mono|courier|consol/i.test(plain),
        };
    }

    private styleOf(object: number) {
        const { module } = this;
        return this.scoped((allocate) => {
            const out = allocate(20);
            const hasColor = module.FPDFPageObj_GetFillColor(object, out, out + 4, out + 8, out + 12);
            const [red, green, blue, alpha] = hasColor ? this.numbers(out, 4, 'i32') : [0, 0, 0, 255];
            const hasSize = module.FPDFTextObj_GetFontSize(object, out + 16);
            return {
                color: [red, green, blue] as [number, number, number],
                isHidden: module.FPDFTextObj_GetTextRenderMode(object) === INVISIBLE || alpha === 0,
                fontSize: hasSize ? this.numbers(out + 16, 1, 'float')[0] : 0,
            };
        });
    }

    /**
     * The lines of text of a page. PDFium gives letters, and the piece of text that each is
     * part of. Pieces that stand next to each other are one line here, up to a gap that
     * is as wide as the one between two columns.
     */
    lines(index: number): TextLine[] {
        return this.records(index).map(({ objects: _objects, start: _start, ...line }) => line);
    }

    private records(index: number): LineRecord[] {
        const page = this.load(index);
        if (page.lines) return page.lines;
        const objects = this.objectsOf(page);
        const { toView } = page.info;
        const groups: Glyph[][] = [];
        let current: Glyph[] = [];
        /** Spaces that PDFium adds between words. They are part of a line when a letter of that line follows. */
        let waiting: Glyph[] = [];
        let direction = { x: 1, y: 0 };
        let size = 0;
        const end = () => {
            if (current.some(glyph => glyph.text.trim())) groups.push(current);
            current = [];
            waiting = [];
        };
        const frame = (glyph: Glyph) => {
            const object = objects.get(glyph.object);
            if (!object) return;
            const along = applyToVector(object.matrix, { x: 1, y: 0 });
            const length = Math.hypot(along.x, along.y) || 1;
            direction = { x: along.x / length, y: along.y / length };
            const up = applyToVector(object.matrix, { x: 0, y: 1 });
            size = this.styleOf(glyph.object).fontSize * Math.hypot(up.x, up.y);
        };

        for (const glyph of this.glyphsOf(page)) {
            if (!glyph) {
                end();
                continue;
            }
            if (!glyph.object) {
                waiting.push(glyph);
                continue;
            }
            const last = current[current.length - 1];
            if (!last) {
                frame(glyph);
            } else if (glyph.object !== last.object) {
                // How far the letter is from the last one: along the line, and across it.
                const step = { x: glyph.originX - last.originX, y: glyph.originY - last.originY };
                const across = Math.abs(step.x * -direction.y + step.y * direction.x);
                const from = last.left * direction.x + last.bottom * direction.y;
                const to = last.right * direction.x + last.top * direction.y;
                const start = glyph.left * direction.x + glyph.bottom * direction.y;
                const stop = glyph.right * direction.x + glyph.top * direction.y;
                const gap = Math.max(Math.min(start, stop) - Math.max(from, to), Math.min(from, to) - Math.max(start, stop));
                const limit = size || Math.abs(last.top - last.bottom) || 10;
                if (across > limit * BASELINE_SHIFT || gap > limit * WIDEST_GAP) {
                    end();
                    frame(glyph);
                }
            }
            current.push(...waiting, glyph);
            waiting = [];
        }
        end();

        page.lines = groups.map((glyphs, place) => this.describe(glyphs, place, objects, toView));
        return page.lines;
    }

    private describe(glyphs: Glyph[], index: number, objects: Map<number, TextObject>, toView: Matrix): LineRecord {
        const pointers = [...new Set(glyphs.map(glyph => glyph.object).filter(Boolean))];
        const first = objects.get(pointers[0]);
        const font = this.fontOf(pointers[0]);
        const style = this.styleOf(pointers[0]);
        const text = glyphs.map(glyph => glyph.text).join('').replace(/\s+$/, '');

        const inked = glyphs.filter(glyph => glyph.object && glyph.right > glyph.left && glyph.top > glyph.bottom);
        const corners = (inked.length ? inked : glyphs).flatMap(glyph => [
            applyToPoint(toView, { x: glyph.left, y: glyph.bottom }), applyToPoint(toView, { x: glyph.right, y: glyph.bottom }),
            applyToPoint(toView, { x: glyph.left, y: glyph.top }), applyToPoint(toView, { x: glyph.right, y: glyph.top }),
        ]);
        const xs = corners.map(corner => corner.x);
        const ys = corners.map(corner => corner.y);
        const box = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };

        // The direction in which the text runs, and how tall its letters are, on the page as it is shown.
        const matrix = first ? multiply(first.matrix, [toView[0], toView[1], toView[2], toView[3], 0, 0]) : [1, 0, 0, 1, 0, 0] as Matrix;
        const along = applyToVector(matrix, { x: 1, y: 0 });
        const up = applyToVector(matrix, { x: 0, y: 1 });
        const isLeftToRight = along.x > 0 && Math.abs(along.y) < Math.abs(along.x) * 0.03 && up.y < 0;
        const start = glyphs.find(glyph => glyph.object) ?? glyphs[0];

        let obstacle: Obstacle | undefined;
        if (!isLeftToRight) obstacle = 'direction';
        else if (RIGHT_TO_LEFT.test(text) || SHAPED.test(text)) obstacle = 'script';
        else if (text.includes('\ufffd')) obstacle = 'unknown';

        return {
            index,
            text,
            box,
            baseline: applyToPoint(toView, { x: start.originX, y: start.originY }).y,
            size: style.fontSize * Math.hypot(up.x, up.y),
            color: style.color,
            font: font.name,
            isBold: font.isBold,
            isItalic: font.isItalic,
            isSerif: font.isSerif,
            isMonospace: font.isMonospace,
            isHidden: style.isHidden,
            ...(obstacle ? { obstacle } : {}),
            ...(pointers.some(pointer => objects.get(pointer)?.parent) ? { isInGroup: true } : {}),
            objects: pointers,
            start: { x: start.originX, y: start.originY },
        };
    }

    /** Makes a font of this site ready to write text with. The whole font becomes part of the PDF when it is used. */
    addFont(key: string, bytes: Uint8Array) {
        if (this.fonts.has(key)) return;
        const { module } = this;
        const font = this.scoped((allocate) => {
            const data = allocate(bytes.length);
            this.heap.set(bytes, data);
            return module.FPDFText_LoadFont(this.pointer, data, bytes.length, TRUETYPE, true);
        });
        if (!font) throw new EditError('line', 'The font could not be loaded.');
        this.fonts.set(key, font);
    }

    hasFont(key: string) {
        return this.fonts.has(key);
    }

    private setText(object: number, text: string) {
        return this.scoped((allocate) => {
            const size = (text.length + 1) * 2;
            const out = allocate(size);
            this.module.pdfium.stringToUTF16(text, out, size);
            return this.module.FPDFText_SetText(object, out);
        });
    }

    private setMatrix(object: number, matrix: Matrix) {
        this.scoped((allocate) => {
            const out = allocate(24);
            matrix.forEach((value, index) => this.module.pdfium.setValue(out + index * 4, value, 'float'));
            this.module.FPDFPageObj_SetMatrix(object, out);
        });
    }

    /** How wide an object is on the page as it is shown, and where it starts and ends there. */
    private extent(object: number, toView: Matrix) {
        return this.scoped((allocate) => {
            const out = allocate(16);
            if (!this.module.FPDFPageObj_GetBounds(object, out, out + 4, out + 8, out + 12)) return { left: 0, right: 0 };
            const [left, bottom, right, top] = this.numbers(out, 4, 'float');
            const xs = [{ x: left, y: bottom }, { x: right, y: bottom }, { x: left, y: top }, { x: right, y: top }].map(corner => applyToPoint(toView, corner).x);
            return { left: Math.min(...xs), right: Math.max(...xs) };
        });
    }

    /** The pixels of one text object, as text. The same text is the same picture. Nothing when it draws nothing. */
    private inkOf(page: LoadedPage, object: number) {
        const { module } = this;
        const bitmap = module.FPDFTextObj_GetRenderedBitmap(this.pointer, page.pointer, object, 2);
        if (!bitmap) return '';
        try {
            const buffer = module.FPDFBitmap_GetBuffer(bitmap);
            const length = module.FPDFBitmap_GetStride(bitmap) * module.FPDFBitmap_GetHeight(bitmap);
            const pixels = this.heap.subarray(buffer, buffer + length);
            return pixels.some(value => value !== 0) ? `${module.FPDFBitmap_GetWidth(bitmap)}:${pixels.join(',')}` : '';
        } finally {
            module.FPDFBitmap_Destroy(bitmap);
        }
    }

    /** The text that PDFium reads from an object that was just put on the page. */
    private textOf(page: LoadedPage, object: number) {
        const { module } = this;
        const text = module.FPDFText_LoadPage(page.pointer);
        if (!text) return '';
        try {
            let found = '';
            const count = module.FPDFText_CountChars(text);
            for (let index = 0; index < count; index++) {
                if (module.FPDFText_GetTextObject(text, index) === object) found += String.fromCodePoint(module.FPDFText_GetUnicode(text, index) || 0xfffd);
            }
            return found;
        } finally {
            module.FPDFText_ClosePage(text);
        }
    }

    /** The letters that an object does not show, or that cannot be read back from it. */
    private missingLetters(page: LoadedPage, object: number, font: number, size: number, wanted: string, isHidden: boolean, known: Set<string>) {
        const { module } = this;
        const readBack = this.textOf(page, object).replace(/\s+/g, ' ').trim();
        if (readBack !== wanted) return wanted;
        if (isHidden) return '';
        const draw = (letter: string) => {
            const probe = module.FPDFPageObj_CreateTextObj(this.pointer, font, size || 12);
            if (!probe) return '';
            this.setText(probe, letter);
            module.FPDFPage_InsertObject(page.pointer, probe);
            const ink = this.inkOf(page, probe);
            module.FPDFPage_RemoveObject(page.pointer, probe);
            module.FPDFPageObj_Destroy(probe);
            return ink;
        };
        // Some PDF subsets map U+0020 to a visible missing-glyph symbol even
        // though the text can be copied correctly. Check the actual outline.
        if (wanted.includes(' ') && draw(' ')) return ' ';
        const unknown = [...new Set(wanted)].filter(letter => letter !== ' ' && !known.has(letter));
        if (!unknown.length) return '';
        const nothing = draw(NO_LETTER);
        return unknown.filter((letter) => {
            const ink = draw(letter);
            return !ink || ink === nothing;
        }).join('');
    }

    /** The letters that are drawn with a font somewhere on the page. The font has those for sure. */
    private lettersOf(page: LoadedPage, font: number) {
        const letters = new Set<string>();
        for (const glyph of this.glyphsOf(page)) {
            if (glyph?.object && this.module.FPDFTextObj_GetFont(glyph.object) === font) letters.add(glyph.text);
        }
        return letters;
    }

    /**
     * Writes other text in the place of a line. The text objects of the line are removed,
     * and one new object is put where the first one was, with its font when that has the
     * letters, and else with a font of this site.
     *
     * PDFium does not keep the spacing between letters and words of the old text. So the
     * new text is made as wide as the old text would be with the same font, which keeps
     * the look of the line when only a word is changed.
     */
    replaceLine(index: number, lineIndex: number, change: LineChange): ChangeOutcome {
        const { module } = this;
        const page = this.load(index);
        const records = this.records(index);
        const line = records[lineIndex];
        if (!line) throw new EditError('line');
        const objects = this.objectsOf(page);
        const first = objects.get(line.objects[0]);
        const text = change.text.replace(/\s+/g, ' ').trim();
        // Text that is not drawn has no letters to shape or to turn, so every script can be written.
        if (line.obstacle && !(line.isHidden && line.obstacle !== 'direction')) return { status: 'refused', reason: line.obstacle };
        if (!line.isHidden && (RIGHT_TO_LEFT.test(text) || SHAPED.test(text))) return { status: 'refused', reason: 'script' };

        const { toView } = page.info;
        const ownFont = module.FPDFTextObj_GetFont(first.pointer);
        const style = this.styleOf(first.pointer);
        const grow = change.size && line.size ? change.size / line.size : 1;
        const fontSize = (style.fontSize || 12) * grow;
        const around = records.map(record => record.text).join('');
        // The fonts of this site for Latin, Greek and Cyrillic come in three styles. The line gets the one that it looks like.
        const script = fontGroupFor(text || line.text, around);
        const hasChoice = Boolean(change.font) && change.font !== 'own';
        const look = hasChoice ? change.font : line.isMonospace ? 'mono' : line.isSerif ? 'serif' : 'sans';
        const need: FontNeed = { group: script === 'latin' && look !== 'sans' ? look as FontGroup : script, isBold: line.isBold, isItalic: line.isItalic };

        /**
         * Makes the text object, on top of the page for now. Nothing when the font cannot
         * be used. Away from the page it can be measured and read back: PDFium leaves out
         * letters that stand on top of the same letters, as the new text does on the old.
         */
        const make = (font: number, content: string, stretch = 1, isAway = false, size = fontSize) => {
            const made = module.FPDFPageObj_CreateTextObj(this.pointer, font, size);
            if (!made) return 0;
            this.setText(made, content);
            const [a, b, c, d, e, f] = first.matrix;
            this.setMatrix(made, [a * stretch, b * stretch, c, d, e + (isAway ? AWAY : 0), f + (isAway ? AWAY : 0)]);
            const [red, green, blue] = change.color ?? line.color;
            module.FPDFPageObj_SetFillColor(made, red, green, blue, 255);
            module.FPDFTextObj_SetTextRenderMode(made, module.FPDFTextObj_GetTextRenderMode(first.pointer));
            module.FPDFPage_InsertObject(page.pointer, made);
            return made;
        };
        const drop = (object: number) => {
            module.FPDFPage_RemoveObject(page.pointer, object);
            module.FPDFPageObj_Destroy(object);
        };
        /** How wide a text is with a font, on the page as it is shown. */
        const widthOf = (font: number, content: string) => {
            const probe = make(font, content, 1, true);
            if (!probe) return 0;
            const { left, right } = this.extent(probe, toView);
            drop(probe);
            return right - left;
        };
        /** The letters of a text that a font cannot write here. */
        const missingWith = (font: number, known: Set<string>) => {
            const probe = make(font, text, 1, true);
            if (!probe) return text;
            const letters = this.missingLetters(page, probe, font, fontSize, text, line.isHidden, known);
            drop(probe);
            return letters;
        };

        let font = hasChoice ? 0 : ownFont;
        if (text && font && missingWith(font, this.lettersOf(page, font))) font = 0;
        if (text && !font) {
            font = this.fonts.get(fontKey(need)) ?? 0;
            if (!font) return { status: 'font', need };
            const missing = missingWith(font, new Set());
            if (missing) return { status: 'refused', reason: 'letters', letters: missing };
        }
        let made = text ? make(font, text) : 0;
        if (text && !made) throw new EditError('line');

        const points = change.size ?? (line.size || fontSize);
        let fit = fitLine(0, 0, points);
        if (made) {
            // As wide as the old text was, when that can be told from the same font.
            const natural = hasChoice ? 0 : widthOf(font, line.text);
            let stretch = natural > 0 ? line.box.width * grow / natural : 1;
            if (stretch < WIDTH_RANGE[0] || stretch > WIDTH_RANGE[1] || Math.abs(stretch - 1) < 0.02) stretch = 1;
            const { left, right } = this.extent(made, toView);
            const width = (right - left) * stretch;

            // The room of the line ends before the next text on its height, or at the margin of the page.
            // Nearer to that text, the two would be read as one line the next time.
            const margin = Math.max(0, Math.min(...records.map(record => record.box.x), page.info.width * 0.08));
            const neighbors = records.filter(record => record !== line && record.box.x > line.box.x + line.box.width
                && record.box.y < line.box.y + line.box.height && record.box.y + record.box.height > line.box.y);
            const edge = Math.min(page.info.width - margin, ...neighbors.map(record => record.box.x - line.size * WIDEST_GAP * 1.05));
            const room = Math.max(edge - left, line.box.width);
            fit = fitLine(width, room, points);
            drop(made);
            made = make(font, text, stretch * fit.squeezed, false, fontSize * ((fit.fittedSize ?? points) / points));
            if (!made) throw new EditError('line');
            // In the place of the old text among the things of the page: under what was drawn over it.
            module.FPDFPage_RemoveObject(page.pointer, made);
            if (first.parent || !module.FPDFPage_InsertObjectAtIndex(page.pointer, made, first.top)) module.FPDFPage_InsertObject(page.pointer, made);
        }

        for (const pointer of line.objects) {
            const object = objects.get(pointer);
            if (object.parent) module.FPDFFormObj_RemoveObject(object.parent, pointer);
            else drop(pointer);
        }
        if (!module.FPDFPage_GenerateContent(page.pointer)) throw new EditError('line', 'The page could not be written.');
        // What is known about the page is about its old text. And a group may be drawn by
        // other pages too: what is known about them is about the group as it was.
        if (line.isInGroup) [...this.pages.keys()].forEach(open => this.unload(open));
        this.unload(index);

        const start = applyToPoint(toView, line.start);
        const plain = text.replace(/\s+/g, '');
        const found = made ? this.records(index).find(record => record.text.replace(/\s+/g, '').includes(plain)
            && Math.abs(record.baseline - start.y) < line.size * 0.5 && record.box.x < start.x + line.size && record.box.x + record.box.width > start.x) : undefined;
        return { status: 'done', font: font === ownFont ? 'own' : 'site', ...fit, line: found?.index ?? -1 };
    }

    /**
     * Writes a line of another page on this page too, moved by some points on the page as
     * it is shown. For text of a group that several pages draw: changing it on one page
     * takes it from all of them, and the new text is part of that one page only.
     */
    copyLine(index: number, from: { page: number; line: number }, shift: { x: number; y: number }): ChangeOutcome {
        const { module } = this;
        const source = this.records(from.page)[from.line];
        if (!source) throw new EditError('line');
        const sourcePage = this.load(from.page);
        const first = this.objectsOf(sourcePage).get(source.objects[0]);
        const font = module.FPDFTextObj_GetFont(first.pointer);
        const style = this.styleOf(first.pointer);
        const mode = module.FPDFTextObj_GetTextRenderMode(first.pointer);
        const shown = multiply(first.matrix, sourcePage.info.toView);
        const start = applyToPoint(sourcePage.info.toView, source.start);

        const page = this.load(index);
        const matrix = multiply([shown[0], shown[1], shown[2], shown[3], shown[4] + shift.x, shown[5] + shift.y], invert(page.info.toView));
        const made = module.FPDFPageObj_CreateTextObj(this.pointer, font, style.fontSize || 12);
        if (!made) throw new EditError('line');
        this.setText(made, source.text);
        this.setMatrix(made, matrix);
        const [red, green, blue] = source.color;
        module.FPDFPageObj_SetFillColor(made, red, green, blue, 255);
        module.FPDFTextObj_SetTextRenderMode(made, mode);
        module.FPDFPage_InsertObject(page.pointer, made);
        if (!module.FPDFPage_GenerateContent(page.pointer)) throw new EditError('line', 'The page could not be written.');
        this.unload(index);

        const plain = source.text.replace(/\s+/g, '');
        const found = this.records(index).find(record => record.text.replace(/\s+/g, '').includes(plain)
            && Math.abs(record.baseline - (start.y + shift.y)) < source.size * 0.5 && Math.abs(record.box.x - (source.box.x + shift.x)) < source.size);
        return { status: 'done', font: 'own', squeezed: 1, isTooLong: false, line: found?.index ?? -1 };
    }

    /** A picture as an object of the page that fills a box of the page as it is shown. */
    private makeImage(picture: Picture, box: Rect, toView: Matrix) {
        const { module } = this;
        const BGRX = 3;
        const image = module.FPDFPageObj_NewImageObj(this.pointer);
        const bitmap = module.FPDFBitmap_CreateEx(picture.width, picture.height, BGRX, 0, 0);
        if (!image || !bitmap) throw new EditError('line');
        try {
            const buffer = module.FPDFBitmap_GetBuffer(bitmap);
            const stride = module.FPDFBitmap_GetStride(bitmap);
            const { heap } = this;
            for (let row = 0; row < picture.height; row++) {
                for (let column = 0; column < picture.width; column++) {
                    const source = (row * picture.width + column) * 4;
                    const target = buffer + row * stride + column * 4;
                    heap[target] = picture.data[source + 2];
                    heap[target + 1] = picture.data[source + 1];
                    heap[target + 2] = picture.data[source];
                    heap[target + 3] = 255;
                }
            }
            if (!module.FPDFImageObj_SetBitmap(0, 0, image, bitmap)) throw new EditError('line');
        } finally {
            module.FPDFBitmap_Destroy(bitmap);
        }
        // A picture fills the square from 0 to 1, with its bottom left corner at 0.
        const toContent = invert(toView);
        const corner = applyToPoint(toContent, { x: box.x, y: box.y + box.height });
        const right = applyToPoint(toContent, { x: box.x + box.width, y: box.y + box.height });
        const top = applyToPoint(toContent, { x: box.x, y: box.y });
        module.FPDFImageObj_SetMatrix(image, right.x - corner.x, right.y - corner.y, top.x - corner.x, top.y - corner.y, corner.x, corner.y);
        return image;
    }

    /**
     * Paints over a part of the page, and writes text on it with a font of this site.
     * This is how the text of a scan is changed: its letters are part of a picture.
     */
    coverLine(index: number, change: CoverChange, paint: Picture): ChangeOutcome {
        const { module } = this;
        const page = this.load(index);
        const { toView } = page.info;
        const records = this.records(index);
        const text = change.text.replace(/\s+/g, ' ').trim();
        if (RIGHT_TO_LEFT.test(text) || SHAPED.test(text)) return { status: 'refused', reason: 'script' };

        const script = fontGroupFor(text || change.oldText, records.map(record => record.text).join(''));
        const look = change.font ?? 'serif';
        const need: FontNeed = { group: script === 'latin' && look !== 'sans' ? look : script, isBold: Boolean(change.isBold), isItalic: Boolean(change.isItalic) };
        const font = text ? this.fonts.get(fontKey(need)) ?? 0 : 0;
        if (text && !font) return { status: 'font', need };

        // The text runs along the old baseline, which is a little tilted on a scan that was.
        const toContent = invert(toView);
        const length = Math.hypot(change.to.x - change.from.x, change.to.y - change.from.y);
        const along = length > 0 ? { x: (change.to.x - change.from.x) / length, y: (change.to.y - change.from.y) / length } : { x: 1, y: 0 };
        const right = applyToVector(toContent, along);
        const up = applyToVector(toContent, { x: along.y, y: -along.x });
        const origin = applyToPoint(toContent, change.from);
        const [red, green, blue] = change.color ?? [0, 0, 0];
        const make = (content: string, stretch = 1, isAway = false, size = change.size) => {
            const made = module.FPDFPageObj_CreateTextObj(this.pointer, font, size);
            if (!made) return 0;
            this.setText(made, content);
            this.setMatrix(made, [right.x * stretch, right.y * stretch, up.x, up.y, origin.x + (isAway ? AWAY : 0), origin.y + (isAway ? AWAY : 0)]);
            module.FPDFPageObj_SetFillColor(made, red, green, blue, 255);
            module.FPDFPage_InsertObject(page.pointer, made);
            return made;
        };
        const drop = (object: number) => {
            module.FPDFPage_RemoveObject(page.pointer, object);
            module.FPDFPageObj_Destroy(object);
        };
        const widthOf = (content: string) => {
            const probe = content ? make(content, 1, true) : 0;
            if (!probe) return 0;
            const { left, right: end } = this.extent(probe, toView);
            drop(probe);
            return end - left;
        };

        let fit = fitLine(0, 0, change.size);
        let stretch = 1;
        if (text) {
            const probe = make(text, 1, true);
            if (!probe) throw new EditError('line');
            const missing = this.missingLetters(page, probe, font, change.size, text, false, new Set());
            drop(probe);
            if (missing) return { status: 'refused', reason: 'letters', letters: missing };

            // As wide as the old text was on the scan, letter for letter.
            const natural = widthOf(change.oldText);
            const growth = change.originalSize ? change.size / change.originalSize : 1;
            stretch = natural > 0 && length > 0 ? length * growth / natural : 1;
            if (stretch < WIDTH_RANGE[0] || stretch > WIDTH_RANGE[1]) stretch = 1;
            const width = widthOf(text) * stretch;
            const margin = Math.max(0, Math.min(change.from.x, page.info.width * 0.08));
            const edge = Math.min(page.info.width - margin, change.rightEdge ?? Infinity);
            const room = Math.max(edge - change.from.x, length);
            fit = fitLine(width, room, change.size);
        }

        module.FPDFPage_InsertObject(page.pointer, this.makeImage(paint, change.box, toView));
        if (text && !make(text, stretch * fit.squeezed, false, fit.fittedSize)) throw new EditError('line');
        if (!module.FPDFPage_GenerateContent(page.pointer)) throw new EditError('line', 'The page could not be written.');
        this.unload(index);

        const plain = text.replace(/\s+/g, '');
        const found = text ? this.records(index).find(record => record.text.replace(/\s+/g, '').includes(plain)
            && Math.abs(record.baseline - change.from.y) < change.size * 0.6 && record.box.x < change.from.x + change.size) : undefined;
        return { status: 'done', font: 'site', ...fit, line: found?.index ?? -1 };
    }

    /** The PDF with the changes that were made. */
    save(): Uint8Array {
        const { module } = this;
        const writer = module.PDFiumExt_OpenFileWriter();
        try {
            if (!module.PDFiumExt_SaveAsCopy(this.pointer, writer)) throw new EditError('save');
            const size = module.PDFiumExt_GetFileWriterSize(writer);
            return this.scoped((allocate) => {
                const out = allocate(size);
                module.PDFiumExt_GetFileWriterData(writer, out, size);
                return this.heap.slice(out, out + size);
            });
        } finally {
            module.PDFiumExt_CloseFileWriter(writer);
        }
    }

    close() {
        if (this.isClosed) return;
        this.isClosed = true;
        [...this.pages.keys()].forEach(index => this.unload(index));
        this.module.FPDF_CloseDocument(this.pointer);
        this.module.pdfium.wasmExports.free(this.file);
    }
}
