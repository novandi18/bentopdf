import { ENGINE_URL, getStoredModelPacks, loadModelPacks, RUNTIME_URL } from '../../utils/ocr-models.js';
import { isRightToLeft } from '../text.js';
import type { EngineOptions, OcrEngine, OcrLine, OcrWord, Point } from '../types.js';
import { choosePacks, DETECTION_MODEL, MODEL_DOWNLOAD } from './paddle-models.js';
import type { Pixels, RecognizedLine, WorkerReply, WorkerRequest } from './paddle-worker.js';
import { createOrientationDetector } from './tesseract.js';

/**
 * Longest side of the picture in which the lines of text are looked for, in pixels.
 * Larger finds smaller letters and takes longer. The lines themselves are read from
 * the picture as it is.
 */
const DETECTION_SIZE = 1920;

// The engine gives a box around each line, which is a little larger than the letters.
// These say where the letters are in it, as parts of the height of the box.
/** From the bottom of the box to the line on which the letters stand. */
const BASELINE = 0.22;
const ASCENT = 0.62;
const DESCENT = 0.14;
/** The white before the first and after the last letter. */
const MARGIN = 0.1;
/** A box this many times taller than wide, with several characters, is text written downwards. */
const TALL = 1.5;
/** Lines that are further apart than this, in line heights, are different paragraphs. */
const PARAGRAPH_GAP = 0.7;
/** How wide a space is, compared to a letter. */
const SPACE_WIDTH = 0.6;

const WIDE_CHARACTER = /[\u1100-\u11FF\u2E80-\uA4CF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/;
const DIGIT = '0-9\u0660-\u0669\u06F0-\u06F9';
/** Latin words and numbers, with what stands between them, inside Arabic text. */
const LEFT_TO_RIGHT_RUN = new RegExp(`[a-zA-Z${DIGIT}](?:[a-zA-Z${DIGIT} .,:;'*/%+@_\u066B\u066C-]*[a-zA-Z${DIGIT}])?`, 'g');
/** A number, also one like 1,250.00 or 14/03/2026. */
const NUMBER = new RegExp(`[${DIGIT}]+(?:[.,:/\u066B\u066C][${DIGIT}]+)*`, 'g');

const toPoint = ([x, y]: [number, number]): Point => ({ x, y });
const between = (from: Point, to: Point, part: number): Point => ({ x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part });
const distance = (from: Point, to: Point) => Math.hypot(to.x - from.x, to.y - from.y);
/** Chinese, Japanese and Korean characters are about twice as wide as letters. */
const width = (text: string) => Array.from(text).reduce((sum, character) => sum + (WIDE_CHARACTER.test(character) ? 2 : 1), 0);

/**
 * The engine gives the characters of a line from its left end to its right end, also
 * when the line is in a writing system that is read from right to left. This gives
 * the order in which they are read: for each character that is read, its place in
 * the line as the engine gave it.
 *
 * Inside such text, Latin words and the digits of a number still go from left to
 * right. Several numbers after each other do not: the first one is the rightmost.
 */
function readingOrder(characters: string[]) {
    const order = characters.map((_, index) => index);
    if (!isRightToLeft(characters.join(''))) return order;
    order.reverse();
    const turn = (from: number, count: number) => order.splice(from, count, ...order.slice(from, from + count).reverse());
    // The patterns give places in the text, where a character can take two places.
    const reversed = characters.slice().reverse();
    const places = new Map<number, number>();
    let place = 0;
    reversed.forEach((character, index) => {
        places.set(place, index);
        place += character.length;
    });
    // What the patterns find are letters, digits and signs that all take one place.
    for (const run of reversed.join('').matchAll(LEFT_TO_RIGHT_RUN)) {
        const from = places.get(run.index);
        if (/[a-zA-Z]/.test(run[0])) turn(from, run[0].length);
        else for (const number of run[0].matchAll(NUMBER)) turn(from + number.index, number[0].length);
    }
    return order;
}

/** The text of a line of the engine in the order in which it is read. */
export function toReadingOrder(text: string) {
    const characters = Array.from(text);
    return readingOrder(characters).map(place => characters[place]).join('');
}

/** The one that is there most often. */
function mostOften(values: number[]) {
    const counts = new Map<number, number>();
    values.forEach(value => counts.set(value, (counts.get(value) ?? 0) + 1));
    return [...counts].reduce((best, entry) => (entry[1] > best[1] ? entry : best))[0];
}

/** A line as the rest of the app uses it: its words with their places, and where the letters stand. */
export function toLine({ poly, text, score, words: places }: RecognizedLine, paragraph: number): OcrLine | null {
    const characters = Array.from(text.trim());
    // The words as they are read, each with the word of the engine that it was: from
    // the left, the how manyth one. In text from right to left these differ.
    const texts: string[] = [];
    const sources: number[] = [];
    {
        const wordOf: number[] = [];
        let count = 0;
        characters.forEach((character, index) => {
            const isSpace = /\s/.test(character);
            if (isSpace && index > 0 && wordOf[index - 1] >= 0) count++;
            wordOf.push(isSpace ? -1 : count);
        });
        let word = '';
        let from: number[] = [];
        const close = () => {
            if (!word) return;
            texts.push(word);
            sources.push(mostOften(from));
            word = '';
            from = [];
        };
        for (const place of readingOrder(characters)) {
            if (wordOf[place] < 0) {
                close();
            } else {
                word += characters[place];
                from.push(wordOf[place]);
            }
        }
        close();
    }
    if (!texts.length || poly.length !== 4) return null;
    const read = texts.join(' ');

    const [topLeft, topRight, bottomRight, bottomLeft] = poly.map(toPoint);
    const isTall = distance(topLeft, bottomLeft) >= TALL * distance(topLeft, topRight);
    const isDownwards = isTall && Array.from(read).length > 1;
    // The side from which the letters rise, from the first letter to the last, and
    // the side opposite of it.
    const [start, end, farStart, farEnd] = isDownwards
        ? [topLeft, bottomLeft, topRight, bottomRight]
        : [bottomLeft, bottomRight, topLeft, topRight];
    const height = (distance(start, farStart) + distance(end, farEnd)) / 2;
    const length = distance(start, end);
    if (!(height > 0) || !(length > 0)) return null;

    // Where a point is that is `along` of the way from the first letter to the last,
    // and `up` of the way from the side on which the letters stand to the other one.
    const at = (along: number, up: number) => between(between(start, end, along), between(farStart, farEnd, along), up);
    const margin = Math.min(0.25, (MARGIN * height) / length);
    const widths = texts.map(width);
    const total = widths.reduce((sum, value) => sum + value, 0) + SPACE_WIDTH * (texts.length - 1);
    const isReversed = isRightToLeft(read);
    // The places are those of the words that the engine gave. A single tall character
    // was read lying on its side, so its place is along the other side of the box.
    const given = text.trim().split(/\s+/);
    const isPlaced = places?.length === given.length && places.every((place, index) => place.text === given[index] && place.to > place.from)
        && isTall === isDownwards;
    let used = 0;
    const words: OcrWord[] = texts.map((word, index) => {
        const from = margin + (used / total) * (1 - 2 * margin);
        used += widths[index];
        const to = margin + (used / total) * (1 - 2 * margin);
        used += SPACE_WIDTH;
        const place = isPlaced ? places[sources[index]] : null;
        // Without the places, the words are spread over the line by their lengths. In
        // text that is read from right to left, the first word is then the rightmost.
        const [first, last] = place ? [place.from, place.to] : isReversed ? [1 - to, 1 - from] : [from, to];
        const corners = [at(first, 0), at(last, 0), at(first, 1), at(last, 1)];
        return {
            text: word,
            confidence: place ? place.confidence : Math.round(Math.max(0, Math.min(1, score)) * 100),
            box: {
                x0: Math.min(...corners.map(({ x }) => x)),
                y0: Math.min(...corners.map(({ y }) => y)),
                x1: Math.max(...corners.map(({ x }) => x)),
                y1: Math.max(...corners.map(({ y }) => y)),
            },
        };
    });

    const from = at(0, BASELINE);
    const to = at(1, BASELINE);
    return {
        words,
        box: {
            x0: Math.min(...poly.map(([x]) => x)),
            y0: Math.min(...poly.map(([, y]) => y)),
            x1: Math.max(...poly.map(([x]) => x)),
            y1: Math.max(...poly.map(([, y]) => y)),
        },
        baseline: { x0: from.x, y0: from.y, x1: to.x, y1: to.y },
        ascent: ASCENT * height,
        descent: DESCENT * height,
        paragraph,
    };
}

/** The lines in the order in which the engine gives them, which is from the top of the page. */
export function toLines(recognized: RecognizedLine[]): OcrLine[] {
    const lines: OcrLine[] = [];
    let paragraph = 0;
    for (const item of recognized) {
        const line = toLine(item, paragraph);
        if (!line) continue;
        const previous = lines.at(-1);
        if (previous) {
            const height = line.box.y1 - line.box.y0;
            const gap = line.box.y0 - previous.box.y1;
            // Further down than the next line of a paragraph would be, or not below at all.
            if (gap > PARAGRAPH_GAP * height || line.box.y1 < previous.box.y0) line.paragraph = ++paragraph;
        }
        lines.push(line);
    }
    return lines;
}

/**
 * The picture in the form in which the engine can take it. It reads a bitmap with a
 * canvas of its own, which workers do not have in every browser.
 */
async function toPicture(image: HTMLCanvasElement): Promise<ImageBitmap | Pixels> {
    if (typeof OffscreenCanvas !== 'undefined') return createImageBitmap(image);
    const { width, height } = image;
    const { data } = image.getContext('2d').getImageData(0, 0, width, height);
    return { width, height, data: data.buffer as ArrayBuffer };
}

/**
 * Starts PP-OCRv5 with the model for the languages, or with two models when the
 * languages are in two writing systems. Downloads the models that are not on the
 * device yet.
 */
export async function createPaddleEngine({ languages, onDownload, tuning = {} }: EngineOptions): Promise<OcrEngine> {
    const packs = choosePacks(languages);
    const stored = await getStoredModelPacks();
    if (packs.some(({ id }) => !stored.includes(id))) onDownload?.(MODEL_DOWNLOAD);
    const files = await loadModelPacks(packs);

    const worker = new Worker(ENGINE_URL, { type: 'module' });
    const calls = new Map<number, { resolve: (reply: WorkerReply) => void; reject: (error: Error) => void }>();
    let lastId = 0;
    let failure: Error | null = null;

    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        const call = calls.get(data.id);
        calls.delete(data.id);
        if ('error' in data) call?.reject(new Error(data.error));
        else call?.resolve(data);
    };
    // Running out of memory, for example. Nothing that was asked for will be answered.
    worker.onerror = (event) => {
        failure = new Error(event.message || 'The AI engine stopped.');
        calls.forEach(({ reject }) => reject(failure));
        calls.clear();
    };
    type Request = WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, 'id'> : never) : never;
    const call = <T extends WorkerReply>(request: Request, transfer: Transferable[]) => new Promise<T>((resolve, reject) => {
        if (failure) return reject(failure);
        const id = ++lastId;
        calls.set(id, { resolve: resolve as (reply: WorkerReply) => void, reject });
        return worker.postMessage({ ...request, id }, transfer);
    });

    // Which way up a page is, Tesseract tells from the shapes of the letters.
    const orientation = createOrientationDetector(onDownload);
    const dispose = async () => {
        orientation.dispose();
        worker.terminate();
    };

    try {
        await call({
            type: 'start',
            detection: { name: DETECTION_MODEL, data: files.detection },
            recognitions: packs.map((pack, index) => ({
                name: pack.model,
                data: files.recognitions[index],
                scripts: pack.scripts,
                alike: pack.alike ?? '',
                numbers: Boolean(pack.skipsNumbers) && tuning.numbers !== false,
            })),
            runtime: files.runtime,
            runtimeUrl: new URL(RUNTIME_URL, location.href).href,
            detectionSize: DETECTION_SIZE,
        }, [files.detection, ...files.recognitions, files.runtime]);
    } catch (e) {
        await dispose();
        throw e;
    }

    return {
        id: 'paddle',
        concurrency: 1,
        async recognize(image) {
            const picture = await toPicture(image);
            const { lines } = await call<Extract<WorkerReply, { lines: RecognizedLine[] }>>(
                { type: 'recognize', image: picture }, ['data' in picture ? picture.data : picture]);
            return { lines: toLines(tuning.wordPlaces === false ? lines.map(({ poly, text, score }) => ({ poly, text, score })) : lines) };
        },
        detectOrientation: image => orientation.detect(image),
        dispose,
    };
}
