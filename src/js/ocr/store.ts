import type { EngineId, Matrix, OcrLine, OcrPage, OcrTable, OcrWord, Orientation } from './types.js';

/**
 * The recognized words of a page are kept in the PDF, next to the invisible text that
 * is made from them: where each word is, how sure the engine was of it, and what was
 * corrected by hand. With them, the words can still be checked, exported and corrected
 * after the file was closed and opened again.
 *
 * They are kept as compact JSON. The number of the version changes when the format does.
 */
const VERSION = 1;

export interface StoredPage {
    page: OcrPage;
    engine: EngineId;
    languages: string[];
    /** Of the invisible text that was written from these words, see hashContent. */
    layerHash: number;
}

type PackedWord = [text: string, confidence: number, x0: number, y0: number, x1: number, y1: number, corrected: 0 | 1];
// The last two came later, and are left out of a line that has neither: its part of the page, and its cell in a table.
type PackedLine = [
    box: number[], baseline: number[], ascent: number, descent: number | null, paragraph: number, words: PackedWord[],
    block?: number | null, cell?: [table: number, row: number, column: number],
];
type PackedTable = [x0: number, y0: number, x1: number, y1: number, rows: number, columns: number];

interface Packed {
    v: number;
    e: EngineId;
    g: string[];
    h: number;
    s: [width: number, height: number];
    m: number[];
    o: number;
    k: number;
    b?: number[];
    r?: number;
    l: PackedLine[];
    t?: PackedTable[];
}

// A tenth of a pixel is more exact than any engine is.
const round = (value: number) => Math.round(value * 10) / 10;
const exact = (value: number) => Math.round(value * 1e6) / 1e6;

/**
 * A number that changes when the bytes do. It tells whether the invisible text of a
 * page is still the one that was written from the stored words.
 */
export function hashContent(bytes: Uint8Array) {
    let hash = 0x811c9dc5;
    for (let index = 0; index < bytes.length; index++) {
        hash ^= bytes[index];
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
}

const packWord = ({ text, confidence, box, corrected }: OcrWord): PackedWord =>
    [text, round(confidence), round(box.x0), round(box.y0), round(box.x1), round(box.y1), corrected ? 1 : 0];

function packLine({ box, baseline, ascent, descent, paragraph, words, block, cell }: OcrLine): PackedLine {
    const packed: PackedLine = [
        [box.x0, box.y0, box.x1, box.y1].map(round),
        [baseline.x0, baseline.y0, baseline.x1, baseline.y1].map(round),
        round(ascent),
        descent === undefined ? null : round(descent),
        paragraph,
        words.map(packWord),
    ];
    if (block !== undefined || cell) packed.push(block ?? null);
    if (cell) packed.push([cell.table, cell.row, cell.column]);
    return packed;
}

const packTable = ({ box, rows, columns }: OcrTable): PackedTable => [round(box.x0), round(box.y0), round(box.x1), round(box.y1), rows, columns];

/** The words of a page as text that can be stored. */
export function packPage(page: OcrPage, engine: EngineId, languages: string[], layerHash: number) {
    const packed: Packed = {
        v: VERSION,
        e: engine,
        g: languages,
        h: layerHash,
        s: [page.width, page.height],
        m: page.imageToPdf.map(exact),
        o: page.orientation,
        k: exact(page.skew),
        l: page.lines.map(packLine),
    };
    if (page.view) packed.b = page.view.map(exact);
    if (page.rotation !== undefined) packed.r = page.rotation;
    if (page.tables) packed.t = page.tables.map(packTable);
    return JSON.stringify(packed);
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isNumbers = (value: unknown, count: number): value is number[] =>
    Array.isArray(value) && value.length === count && value.every(isNumber);

function unpackWord(packed: unknown): OcrWord {
    if (!Array.isArray(packed) || typeof packed[0] !== 'string' || !isNumbers(packed.slice(1, 6), 5)) throw new Error('Not a word.');
    const [text, confidence, x0, y0, x1, y1, corrected] = packed as PackedWord;
    const word: OcrWord = { text, confidence, box: { x0, y0, x1, y1 } };
    if (corrected) word.corrected = true;
    return word;
}

function unpackLine(packed: unknown): OcrLine {
    if (!Array.isArray(packed)) throw new Error('Not a line.');
    const [box, baseline, ascent, descent, paragraph, words, block, cell] = packed as PackedLine;
    if (!isNumbers(box, 4) || !isNumbers(baseline, 4) || !isNumber(ascent) || !isNumber(paragraph) || !Array.isArray(words)) {
        throw new Error('Not a line.');
    }
    const line: OcrLine = {
        words: words.map(unpackWord),
        box: { x0: box[0], y0: box[1], x1: box[2], y1: box[3] },
        baseline: { x0: baseline[0], y0: baseline[1], x1: baseline[2], y1: baseline[3] },
        ascent,
        paragraph,
    };
    if (isNumber(descent)) line.descent = descent;
    if (isNumber(block)) line.block = block;
    if (isNumbers(cell, 3)) line.cell = { table: cell[0], row: cell[1], column: cell[2] };
    return line;
}

function unpackTable(packed: unknown): OcrTable {
    if (!isNumbers(packed, 6)) throw new Error('Not a table.');
    const [x0, y0, x1, y1, rows, columns] = packed;
    return { box: { x0, y0, x1, y1 }, rows, columns };
}

/**
 * The words of a page from the text they were stored as. Nothing when the text is not
 * from this app, damaged, or of a version that this code does not know.
 *
 * @param pageIndex Where the page is in the document now, counted from 0.
 */
export function unpackPage(text: string, pageIndex: number): StoredPage | null {
    try {
        const packed = JSON.parse(text) as Packed;
        if (packed?.v !== VERSION || !isNumbers(packed.s, 2) || !isNumbers(packed.m, 6) || !Array.isArray(packed.l)) return null;
        if (packed.e !== 'tesseract' && packed.e !== 'paddle') return null;
        const page: OcrPage = {
            pageIndex,
            width: packed.s[0],
            height: packed.s[1],
            imageToPdf: packed.m as Matrix,
            lines: packed.l.map(unpackLine),
            orientation: ([0, 90, 180, 270].includes(packed.o) ? packed.o : 0) as Orientation,
            skew: isNumber(packed.k) ? packed.k : 0,
        };
        if (isNumbers(packed.b, 4)) page.view = packed.b;
        if (isNumber(packed.r)) page.rotation = packed.r;
        if (Array.isArray(packed.t)) page.tables = packed.t.map(unpackTable);
        return {
            page,
            engine: packed.e,
            languages: Array.isArray(packed.g) ? packed.g.filter(code => typeof code === 'string') : [],
            layerHash: isNumber(packed.h) ? packed.h : -1,
        };
    } catch {
        return null;
    }
}
