import {
    beginMarkedContent, beginText, concatTransformationMatrix, decodePDFRawStream, degrees, drawObject,
    endMarkedContent, endText, PDFArray, PDFContentStream, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFObject,
    PDFOperator, PDFPage, PDFRawStream, PDFRef, PDFStream, PDFString, popGraphicsState, pushGraphicsState,
    setCharacterSqueeze, setFontAndSize, setTextMatrix, setTextRenderingMode, showText, TextRenderingMode,
} from 'pdf-lib';
import { applyToPoint, applyToVector, compose } from './geometry.js';
import { hashContent, packPage, unpackPage } from './store.js';
import { isRightToLeft, needsSpace } from './text.js';
import type { EngineId, Matrix, OcrLine, OcrPage, OcrResult, OcrWord, Point } from './types.js';

/**
 * The recognized text is added to a page as text that is not painted. It can be
 * searched, selected and copied, and the page itself is left as it was.
 *
 * The text uses a font without shapes, in which every character is half as wide as it
 * is tall, and stands for the Unicode character with the same number. So one small
 * font works for every writing system. This is what Tesseract does in the PDFs it
 * writes itself, and the font file is the one from the Tesseract project
 * (tessdata/pdf.ttf, Apache License 2.0).
 */
const FONT_FILE = 'AAEAAAAKAIAAAwAgT1MvMlbeyJQAAAEoAAAAYGNtYXAACgA0AAABkAAAAB5nbHlmFSJBJAAAAbgAAAAYaGVhZAt48WUAAACsAAAANmhoZWEMAgQC' +
    'AAAA5AAAACRobXR4BAAAAAAAAYgAAAAIbG9jYQAMAAAAAAGwAAAABm1heHAABAAFAAABCAAAACBuYW1l8usW2gAAAdAAAABLcG9zdAABAAEAAAIcAAAAIAAB' +
    'AAAAAQAAsJRxEF8PPPUEBwgAAAAAAM+a/G4AAAAA1MOn8gAAAAAEAAgAAAAAEAACAAAAAAAAAAEAAAgA//8AAAQAAAAAAAQAAAEAAAAAAAAAAAAAAAAAAAAC' +
    'AAEAAAACAAQAAQAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAwAAAZAABQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUAAQABAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'R09PRwBAAAAAAAAB//8AAAABAAGAAAAAAAAAAAAAAAAAAAABAAAAAAAABAAAAAAAAAIAAQAAAAAAFAADAAAAAAAUAAYACgAAAAAAAAAAAAAAAAAMAAAAAQAA' +
    'AAAEAAgAAAMAADEhESEEAPwACAAAAAADACoAAAADAAAABQAWAAAAAQAAAAAABQALABYAAwABBAkABQAWAAAAVgBlAHIAcwBpAG8AbgAgADEALgAwVmVyc2lv' +
    'biAxLjAAAAEAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAA=';

const FONT_NAME = 'GlyphLessFont';
const FONT_KEY = 'F1';
/** Width of every character, in thousandths of the font size. */
const CHARACTER_WIDTH = 500;

// The numbers D800 to DFFF are not characters. Each character above FFFF, which does
// not fit in the two bytes of a number, gets one of them, per document.
const EXTRA_START = 0xd800;
const EXTRA_END = 0xdfff;
const EXTRA_ENTRY = /<(D[89A-F][0-9A-F]{2})> <(D[89AB][0-9A-F]{2}D[C-F][0-9A-F]{2})>/g;
const UNKNOWN_CHARACTER = 0xfffd;

const hex = (value: number) => value.toString(16).toUpperCase().padStart(4, '0');

/** Tells programs that read the PDF which character each number of the font stands for. */
function describeCharacters(extra: Map<number, number>) {
    const entries = [...extra].map(([character, code]) => {
        const pair = String.fromCodePoint(character);
        return `<${hex(code)}> <${hex(pair.charCodeAt(0))}${hex(pair.charCodeAt(1))}>`;
    });
    const lists: string[] = [];
    for (let i = 0; i < entries.length; i += 100) {
        const part = entries.slice(i, i + 100);
        lists.push(`${part.length} beginbfchar\n${part.join('\n')}\nendbfchar\n`);
    }
    return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identify-UCS def
/CMapType 2 def
1 begincodespacerange
<0000> <FFFF>
endcodespacerange
2 beginbfrange
<0000> <${hex(EXTRA_START - 1)}> <0000>
<${hex(EXTRA_END + 1)}> <FFFF> <${hex(EXTRA_END + 1)}>
endbfrange
${lists.join('')}endcmap
CMapName currentdict /CMap defineresource pop
end
end
`;
}

/**
 * Marks the text layers and the font of this app, so that they can be found again,
 * replaced and removed. On a layer, the value is 0 when it was emptied. The place where
 * a page draws its layer has the mark too: analyze.ts and render.ts look for it there.
 */
export const MARK = 'BentoPdfOcr';
/** On a layer: the words that its text was written from, see store.ts. */
const DATA = PDFName.of('BentoPdfOcrData');
const LAYER_NAME = 'BentoOcr';
const LAYER_USE = /^\s*q\s*\/BentoPdfOcr\s+BMC\s*\/BentoOcr[^\s/]*\s+Do\s*EMC\s*Q\s*$/;
const X_OBJECT = PDFName.of('XObject');

// Hebrew, Arabic and the other writing systems that are read from right to left.
const RIGHT_TO_LEFT_RUNS = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]+|[^\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]+/g;

export class ProtectedPdfError extends Error {
    constructor() {
        super('The PDF is protected.');
        this.name = 'ProtectedPdfError';
    }
}

interface Font {
    ref: PDFRef;
    characters: PDFRef;
    /** The characters above FFFF that are used, and their numbers in the font. */
    extra: Map<number, number>;
}

const fonts = new WeakMap<PDFDocument, Font>();

/** The content of a stream as it is before it is packed. */
function streamBytes(stream: PDFStream) {
    if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode();
    return stream instanceof PDFContentStream ? stream.getUnencodedContents() : stream.getContents();
}

const streamText = (stream: PDFStream) => new TextDecoder('latin1').decode(streamBytes(stream));

/** All pages use the same font. A document that has it from an earlier time gets no second one. */
function embedFont(doc: PDFDocument): Font {
    if (fonts.has(doc)) return fonts.get(doc);
    const { context } = doc;
    for (const [ref, object] of context.enumerateIndirectObjects()) {
        if (!(object instanceof PDFDict) || !object.has(PDFName.of(MARK))) continue;
        const characters = object.get(PDFName.of('ToUnicode'));
        const description = context.lookup(characters);
        if (!(characters instanceof PDFRef) || !(description instanceof PDFStream)) continue;
        const extra = new Map<number, number>();
        for (const [, code, pair] of streamText(description).matchAll(EXTRA_ENTRY)) {
            extra.set(String.fromCharCode(parseInt(pair.slice(0, 4), 16), parseInt(pair.slice(4), 16)).codePointAt(0), parseInt(code, 16));
        }
        fonts.set(doc, { ref, characters, extra });
        return fonts.get(doc);
    }

    const file = Uint8Array.from(atob(FONT_FILE), character => character.charCodeAt(0));
    const descriptor = context.register(context.obj({
        Type: 'FontDescriptor',
        FontName: FONT_NAME,
        Flags: 5,
        FontBBox: [0, 0, CHARACTER_WIDTH, 1000],
        ItalicAngle: 0,
        Ascent: 1000,
        Descent: -1,
        CapHeight: 1000,
        StemV: 80,
        FontFile2: context.register(context.flateStream(file, { Length1: file.length })),
    }));
    // Every character uses the one shape that the font has, which is empty.
    const everyCharacter = new Uint8Array(2 * 65536);
    for (let i = 1; i < everyCharacter.length; i += 2) everyCharacter[i] = 1;
    const descendant = context.register(context.obj({
        Type: 'Font',
        Subtype: 'CIDFontType2',
        BaseFont: FONT_NAME,
        CIDSystemInfo: { Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 },
        FontDescriptor: descriptor,
        CIDToGIDMap: context.register(context.flateStream(everyCharacter)),
        DW: CHARACTER_WIDTH,
    }));
    const characters = context.register(context.flateStream(describeCharacters(new Map())));
    const ref = context.register(context.obj({
        Type: 'Font',
        Subtype: 'Type0',
        BaseFont: FONT_NAME,
        Encoding: 'Identity-H',
        DescendantFonts: [descendant],
        ToUnicode: characters,
        [MARK]: 1,
    }));
    fonts.set(doc, { ref, characters, extra: new Map() });
    return fonts.get(doc);
}

const length = ({ x, y }: Point) => Math.hypot(x, y);
const round = (value: number) => Math.round(value * 1000) / 1000;

/** The numbers of the characters of a text in the font. */
function encode(doc: PDFDocument, text: string) {
    const font = embedFont(doc);
    return Array.from(text, character => {
        const point = character.codePointAt(0);
        if (point >= EXTRA_START && point <= EXTRA_END) return UNKNOWN_CHARACTER; // Half of a character.
        if (point <= 0xffff) return point;
        if (!font.extra.has(point)) {
            if (font.extra.size > EXTRA_END - EXTRA_START) return UNKNOWN_CHARACTER;
            font.extra.set(point, EXTRA_START + font.extra.size);
            doc.context.assign(font.characters, doc.context.flateStream(describeCharacters(font.extra)));
        }
        return font.extra.get(point);
    });
}

/**
 * Programs that read a PDF expect the characters of a line from left to right, as they
 * are seen, and turn the parts that are read from right to left around themselves. So
 * the words of a line are stored from left to right, and such parts turned around.
 * Numbers and Latin words inside them are not.
 */
function toVisualOrder(text: string) {
    if (!isRightToLeft(text)) return text;
    const runs = text.match(RIGHT_TO_LEFT_RUNS).map(run => (isRightToLeft(run) ? Array.from(run).reverse().join('') : run));
    return runs.reverse().join('');
}

/**
 * A line of which the ends differ by less than this part of the height of its letters
 * is written level.
 */
const LEVEL = 0.1;

/**
 * No engine finds a line exactly level, also when it is. Viewers take text that is
 * tilted a little for pieces that do not belong together, and then break the line
 * in the middle when its text is copied. So what is nearly level is made level.
 */
function levelBaseline(line: OcrLine): OcrLine {
    const { x0, y0, x1, y1 } = line.baseline;
    const across = Math.abs(x1 - x0);
    const down = Math.abs(y1 - y0);
    const limit = LEVEL * (line.ascent + Math.max(0, line.descent ?? 0));
    if (Math.min(across, down) === 0 || Math.min(across, down) > limit) return line;
    const baseline = across > down
        ? { x0, y0: (y0 + y1) / 2, x1, y1: (y0 + y1) / 2 }
        : { x0: (x0 + x1) / 2, y0, x1: (x0 + x1) / 2, y1 };
    return { ...line, baseline };
}

/** Where on the baseline of its line a word begins and ends, in pixels of the image. */
function placeWord({ baseline }: OcrLine, { box }: OcrWord) {
    const size = Math.hypot(baseline.x1 - baseline.x0, baseline.y1 - baseline.y0) || 1;
    const direction = { x: (baseline.x1 - baseline.x0) / size, y: (baseline.y1 - baseline.y0) / size };
    // How far along the baseline each corner of the box of the word is. The baseline
    // is tilted very little compared to the box, so the two corners of one side are
    // almost equally far. The middle of each pair is used.
    const distances = [[box.x0, box.y0], [box.x0, box.y1], [box.x1, box.y0], [box.x1, box.y1]]
        .map(([x, y]) => (x - baseline.x0) * direction.x + (y - baseline.y0) * direction.y)
        .sort((a, b) => a - b);
    const at = (distance: number) => ({ x: baseline.x0 + direction.x * distance, y: baseline.y0 + direction.y * distance });
    const offset = (distances[0] + distances[1]) / 2;
    return { offset, start: at(offset), end: at((distances[2] + distances[3]) / 2), direction };
}

function describeLine(doc: PDFDocument, page: OcrPage, found: OcrLine) {
    const operators: PDFOperator[] = [];
    const line = levelBaseline(found);
    const words = line.words.filter(word => word.text.trim())
        .map(word => ({ text: word.text.trim(), ...placeWord(line, word) }))
        .sort((a, b) => a.offset - b.offset);
    // A character of the font is as tall as the font size, and stands on the line on
    // which the text is placed. So that a selection covers the whole word, that line
    // is the bottom of the letters like "p", not the baseline.
    const descent = Math.max(0, line.descent ?? 0);
    words.forEach(({ text, start, end, direction }, index) => {
        // On the image, "up" is to the left of the direction of the baseline.
        const above = { x: direction.y, y: -direction.x };
        const lower = ({ x, y }: Point) => ({ x: x - above.x * descent, y: y - above.y * descent });
        const from = applyToPoint(page.imageToPdf, lower(start));
        const to = applyToPoint(page.imageToPdf, lower(end));
        const up = applyToVector(page.imageToPdf, above);
        const width = length({ x: to.x - from.x, y: to.y - from.y });
        const fontSize = (line.ascent + descent) * length(up);
        if (!(width > 0) || !(fontSize > 0)) return;

        const right = { x: (to.x - from.x) / width, y: (to.y - from.y) / width };
        const codes = encode(doc, toVisualOrder(text));
        // The characters are squeezed or stretched to the width of the word.
        const characterWidth = width / codes.length;
        // The space is what separates the words when the text is copied.
        if (index < words.length - 1 && needsSpace(text, words[index + 1].text)) codes.push(0x20);

        operators.push(
            setTextMatrix(
                round(right.x), round(right.y), round(up.x / length(up)), round(up.y / length(up)),
                round(from.x), round(from.y),
            ),
            setFontAndSize(FONT_KEY, round(fontSize)),
            setCharacterSqueeze(round((100 * characterWidth) / ((fontSize * CHARACTER_WIDTH) / 1000))),
            showText(PDFHexString.of(codes.map(hex).join(''))),
        );
    });
    return operators;
}

function describePage(doc: PDFDocument, page: OcrPage) {
    const text = page.lines.flatMap(line => describeLine(doc, page, line));
    if (!text.length) return [];
    return [beginText(), setTextRenderingMode(TextRenderingMode.Invisible), ...text, endText()];
}

function findLayer(page: PDFPage) {
    const xObjects = page.node.Resources()?.lookupMaybe(X_OBJECT, PDFDict);
    for (const [key, ref] of xObjects?.entries() ?? []) {
        if (!(ref instanceof PDFRef)) continue;
        const stream = page.doc.context.lookup(ref);
        if (stream instanceof PDFStream && stream.dict.has(PDFName.of(MARK))) return { key, ref, stream };
    }
    return undefined;
}

/** Whether the page has text that this app recognized, and did not remove since. */
export function hasTextLayer(doc: PDFDocument, pageIndex: number) {
    const mark = findLayer(doc.getPage(pageIndex))?.stream.dict.lookupMaybe(PDFName.of(MARK), PDFNumber);
    return (mark?.asNumber() ?? 0) > 0;
}

/** Which engine recognized a page, and in which languages. Kept with the words of the page. */
export interface RecognizedBy {
    engine: EngineId;
    languages: string[];
}

function createLayer(doc: PDFDocument, page: PDFPage, operators: PDFOperator[], words?: { page: OcrPage; by: RecognizedBy }) {
    const { x, y, width, height } = page.getMediaBox();
    const layer = doc.context.formXObject(operators, {
        BBox: [x, y, x + width, y + height],
        Resources: operators.length ? { Font: { [FONT_KEY]: embedFont(doc).ref } } : {},
        [MARK]: operators.length ? 1 : 0,
    });
    if (operators.length && words) {
        const packed = packPage(words.page, words.by.engine, words.by.languages, hashContent(layer.getUnencodedContents()));
        // As bytes: characters that are not Latin would be lost as text.
        layer.dict.set(DATA, doc.context.register(doc.context.flateStream(new Uint8Array(new TextEncoder().encode(packed)))));
    }
    return layer;
}

/** Removes the stored words of a layer that is replaced or removed, so that they do not stay in the file. */
function dropWords(doc: PDFDocument, layer: PDFStream) {
    const words = layer.dict.get(DATA);
    if (words instanceof PDFRef) doc.context.delete(words);
}

/**
 * Pages often share the list of the things they use. The layer of one page must not
 * get into the list of the others, where it would be taken for theirs.
 */
function separateResources(page: PDFPage) {
    const { context } = page.doc;
    const resources = (page.node.Resources() ?? context.obj({})).clone(context);
    resources.set(X_OBJECT, (resources.lookupMaybe(X_OBJECT, PDFDict) ?? context.obj({})).clone(context));
    page.node.set(PDFName.of('Resources'), resources);
}

/**
 * Adds the recognized text of a page, or replaces the text that this app added
 * before. Returns whether there was text to add.
 *
 * @param by When given, the words are kept in the PDF too, see readStoredPages.
 */
export function writeTextLayer(doc: PDFDocument, result: OcrPage, by?: RecognizedBy) {
    const page = doc.getPage(result.pageIndex);
    const operators = describePage(doc, result);
    const words = by && { page: result, by };
    const existing = findLayer(page);
    if (existing) {
        dropWords(doc, existing.stream);
        doc.context.assign(existing.ref, createLayer(doc, page, operators, words));
        return operators.length > 0;
    }
    if (!operators.length) return false;

    separateResources(page);
    // Puts the content that is there between "q" and "Q". Whatever it leaves behind,
    // such as a scaled coordinate system, then does not move the new text.
    page.node.normalize();
    const key = page.node.newXObject(LAYER_NAME, doc.context.register(createLayer(doc, page, operators, words)));
    const use = doc.context.contentStream([
        pushGraphicsState(), beginMarkedContent(MARK), drawObject(key), endMarkedContent(), popGraphicsState(),
    ]);
    page.node.addContentStream(doc.context.register(use));
    return true;
}

/** Removes the text that this app added to a page. Returns whether there was any. */
export function removeTextLayer(doc: PDFDocument, pageIndex: number) {
    if (!hasTextLayer(doc, pageIndex)) return false;
    const page = doc.getPage(pageIndex);
    const { key, ref, stream: layer } = findLayer(page);
    dropWords(doc, layer);

    // The part of the page that draws the layer is removed with it, if it still is a
    // part of its own. Another program may have merged it with the rest of the page:
    // then the layer stays, without text.
    const contents = page.node.Contents();
    const parts = contents instanceof PDFArray ? contents.asArray() : [];
    const use = parts.findIndex(part => {
        try {
            const stream = doc.context.lookup(part);
            if (!(stream instanceof PDFStream)) return false;
            const text = streamText(stream);
            return LAYER_USE.test(text) && text.includes(key.asString());
        } catch {
            return false; // Packed in a way that cannot be read here.
        }
    });
    if (use < 0) {
        doc.context.assign(ref, createLayer(doc, page, []));
        return true;
    }
    (contents as PDFArray).remove(use);
    doc.context.delete(parts[use] as PDFRef);
    page.node.Resources().lookup(X_OBJECT, PDFDict).delete(key);
    doc.context.delete(ref);
    return true;
}

export async function loadPdf(bytes: Uint8Array | ArrayBuffer) {
    try {
        return await PDFDocument.load(bytes, { updateMetadata: false });
    } catch (e) {
        // pdf-lib has a class for this error, but its errors are not instances of it.
        if (/is encrypted/.test(String(e?.message))) throw new ProtectedPdfError();
        throw e;
    }
}

export interface ApplyOptions {
    /** Turn pages that were scanned sideways or upside down, so that they are upright. */
    fixOrientation: boolean;
}

const BOXES = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'].map(name => PDFName.of(name));
/** What makes a place on a page more than its content: notes, links, form fields, threads and measures. */
const PLACES = ['B', 'VP'].map(name => PDFName.of(name));
/** Which of the numbers of a link to a place on a page are x, and which are y. */
const DESTINATIONS: Record<string, string> = { XYZ: 'xy', FitH: 'y', FitBH: 'y', FitV: 'x', FitBV: 'x', FitR: 'xyxy' };

const turns = (page: PDFPage) => ((page.getRotation().angle % 360) + 360) % 360;

/** A box as left, bottom, right and top, whichever way it is written in the PDF. */
function readBox(box: PDFArray | undefined) {
    if (!box || box.size() !== 4) return undefined;
    const [a, b, c, d] = [0, 1, 2, 3].map(index => box.lookupMaybe(index, PDFNumber)?.asNumber() ?? 0);
    return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
}

/** The part of the page that is shown: where its two main boxes overlap, as in pdf.js. */
function visiblePart(page: PDFPage) {
    const media = readBox(page.node.MediaBox());
    const crop = readBox(page.node.CropBox());
    if (!media || !crop) return media ?? crop ?? [0, 0, 612, 792];
    const both = [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])];
    return both[2] > both[0] && both[3] > both[1] ? both : media;
}

/** Whether the page is still as it was when its text was recognized. */
function isUnchanged(page: PDFPage, { view, rotation }: OcrPage) {
    if (!view) return true;
    const now = visiblePart(page);
    return turns(page) === rotation && view.every((value, index) => Math.abs(value - now[index]) < 1);
}

/** Links to a place on the page, from the bookmarks and from other pages, follow the page. */
function turnDestinations(doc: PDFDocument, page: PDFPage, turn: Matrix) {
    const visit = (object: PDFObject) => {
        if (object instanceof PDFStream) return visit(object.dict);
        if (object instanceof PDFDict) return object.values().forEach(visit);
        if (!(object instanceof PDFArray)) return undefined;

        const kind = object.get(1);
        const axes = object.get(0) === page.ref && kind instanceof PDFName ? DESTINATIONS[kind.decodeText()] : undefined;
        if (!axes) return object.asArray().forEach(visit);
        const numbers = Array.from(axes, (_, index) => object.get(2 + index));
        numbers.forEach((number, index) => {
            if (!(number instanceof PDFNumber)) return; // Not given: "as it is now".
            // In a box, what was the right side is the left side now.
            const other = axes.length === 4 ? numbers[(index + 2) % 4] : number;
            const value = other instanceof PDFNumber ? other.asNumber() : number.asNumber();
            object.set(2 + index, PDFNumber.of(axes[index] === 'x' ? turn[4] - value : turn[5] - value));
        });
        return undefined;
    };
    doc.context.enumerateIndirectObjects().forEach(([, object]) => visit(object));
}

/**
 * A page that is shown turned upside down is stored upright instead: its content is
 * turned, and the page is no longer shown turned. It looks the same. This is because
 * some programs, among them the viewer of the PDF editor, read the text of a page as
 * it is stored. Text that is upside down there, they read from the last word of each
 * line to the first.
 *
 * Returns how the content was moved, or nothing when the page is left as it is: when
 * it has notes, links or form fields, which have a place of their own on the page.
 */
function storeUpright(doc: PDFDocument, page: PDFPage): Matrix | undefined {
    const { context } = doc;
    const annotations = page.node.Annots();
    if ((annotations && annotations.size() > 0) || PLACES.some(key => page.node.has(key))) return undefined;
    // Text of this app that is there is written again. If its place in the content
    // cannot be found, it would be turned with the content, and no longer fit.
    removeTextLayer(doc, doc.getPages().indexOf(page));
    if (findLayer(page)) return undefined;

    const [left, bottom, right, top] = visiblePart(page);
    const turn: Matrix = [-1, 0, 0, -1, left + right, bottom + top];
    page.node.normalize();
    page.node.wrapContentStreams(
        context.register(context.contentStream([pushGraphicsState(), concatTransformationMatrix(...turn)])),
        context.register(context.contentStream([popGraphicsState()])),
    );
    for (const name of BOXES) {
        // The two main boxes may come from the list of pages, the others not.
        const box = readBox(name === BOXES[0] ? page.node.MediaBox() : name === BOXES[1] ? page.node.CropBox() : page.node.lookupMaybe(name, PDFArray));
        if (box) page.node.set(name, context.obj([turn[4] - box[2], turn[5] - box[3], turn[4] - box[0], turn[5] - box[1]]));
    }
    page.node.delete(PDFName.of('Thumb')); // A small picture of the page as it was.
    page.setRotation(degrees(0));
    turnDestinations(doc, page, turn);
    return turn;
}

/**
 * Writes the recognized text into a copy of the PDF. Also returns which pages got
 * text, which were skipped because they changed or are gone, counted from 0, and the
 * recognized pages as they are in the new PDF: a page that was turned upright does
 * not have to be turned again.
 */
export async function applyTextLayer(bytes: Uint8Array | ArrayBuffer, result: OcrResult, { fixOrientation }: ApplyOptions) {
    const doc = await loadPdf(bytes);
    const written: number[] = [];
    const skipped: number[] = [];
    const pages = result.pages.map((page) => {
        const pdfPage = page.pageIndex < doc.getPageCount() ? doc.getPage(page.pageIndex) : null;
        if (!pdfPage || !isUnchanged(pdfPage, page)) {
            skipped.push(page.pageIndex);
            return page;
        }
        const orientation = fixOrientation ? page.orientation : 0;
        if (orientation) pdfPage.setRotation(degrees((turns(pdfPage) + orientation) % 360));
        const turn = turns(pdfPage) === 180 ? storeUpright(doc, pdfPage) : undefined;
        const placed: OcrPage = {
            ...page,
            imageToPdf: turn ? compose(page.imageToPdf, turn) : page.imageToPdf,
            orientation: fixOrientation ? 0 : page.orientation,
            rotation: page.view ? turns(pdfPage) : page.rotation,
        };
        if (writeTextLayer(doc, placed, result)) written.push(page.pageIndex);
        return placed;
    });
    return { bytes: await doc.save(), written, skipped, pages };
}

/**
 * The words that are kept in a PDF, of the pages whose invisible text is still the one
 * that was written from them. A page is where it is in the document now.
 */
export function readStoredPages(doc: PDFDocument) {
    return doc.getPages().flatMap((page, pageIndex) => {
        const layer = findLayer(page)?.stream;
        const words = layer?.dict.lookupMaybe(DATA, PDFStream);
        if (!words || !hasTextLayer(doc, pageIndex)) return [];
        try {
            const stored = unpackPage(new TextDecoder().decode(streamBytes(words)), pageIndex);
            return stored && stored.layerHash === hashContent(streamBytes(layer)) ? [stored] : [];
        } catch {
            return []; // Packed in a way that cannot be read here.
        }
    });
}

/**
 * What was recognized in a PDF at an earlier time, from the words that are kept in
 * it. Nothing when it has none.
 */
export async function readStoredResult(bytes: Uint8Array | ArrayBuffer): Promise<OcrResult | null> {
    const stored = readStoredPages(await loadPdf(bytes));
    if (!stored.length) return null;
    return {
        engine: stored[0].engine,
        languages: [...new Set(stored.flatMap(({ languages }) => languages))],
        pages: stored.map(({ page }) => page),
        failed: [],
    };
}

/** Removes the text that this app added, from all pages or from these (counted from 0). Returns nothing when there was none. */
export async function removeTextLayers(bytes: Uint8Array | ArrayBuffer, only?: number[]) {
    const doc = await loadPdf(bytes);
    const removed = doc.getPages().map((_, index) => (!only || only.includes(index)) && removeTextLayer(doc, index));
    return removed.some(Boolean) ? doc.save() : null;
}
