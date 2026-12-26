import { ENGINE_URL, getStoredModelPacks, loadModelPack, RUNTIME_URL } from '../../utils/ocr-models.js';
import { isRightToLeft } from '../text.js';
import type { EngineOptions, OcrEngine, OcrLine, OcrWord, Point } from '../types.js';
import { choosePack, DETECTION_MODEL, MODEL_DOWNLOAD } from './paddle-models.js';
import type { RecognizedLine, WorkerReply, WorkerRequest } from './paddle-worker.js';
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
const reverse = (text: string) => Array.from(text).reverse().join('');

/**
 * The engine gives the characters of a line from its left end to its right end, also
 * when the line is in a writing system that is read from right to left. This is the
 * text in the order in which it is read.
 *
 * Inside such text, Latin words and the digits of a number still go from left to
 * right. Several numbers after each other do not: the first one is the rightmost.
 */
export function toReadingOrder(text: string) {
    if (!isRightToLeft(text)) return text;
    return reverse(text).replace(LEFT_TO_RIGHT_RUN, run => (/[a-zA-Z]/.test(run) ? reverse(run) : run.replace(NUMBER, reverse)));
}

/** A line as the rest of the app uses it: its words with their places, and where the letters stand. */
export function toLine({ poly, text, score }: RecognizedLine, paragraph: number): OcrLine | null {
    const read = toReadingOrder(text.trim());
    const texts = read.split(/\s+/).filter(Boolean);
    if (!texts.length || poly.length !== 4) return null;

    const [topLeft, topRight, bottomRight, bottomLeft] = poly.map(toPoint);
    const isDownwards = distance(topLeft, bottomLeft) > TALL * distance(topLeft, topRight) && Array.from(read).length > 1;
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
    let used = 0;
    const words: OcrWord[] = texts.map((word, index) => {
        const from = margin + (used / total) * (1 - 2 * margin);
        used += widths[index];
        const to = margin + (used / total) * (1 - 2 * margin);
        used += SPACE_WIDTH;
        // In text that is read from right to left, the first word is the rightmost.
        const [first, last] = isReversed ? [1 - to, 1 - from] : [from, to];
        const corners = [at(first, 0), at(last, 0), at(first, 1), at(last, 1)];
        return {
            text: word,
            confidence: Math.round(Math.max(0, Math.min(1, score)) * 100),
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
 * Starts PP-OCRv5 with the model for the languages. Downloads the model when it is not
 * on the device yet.
 */
export async function createPaddleEngine({ languages, onDownload }: EngineOptions): Promise<OcrEngine> {
    const pack = choosePack(languages);
    if (!(await getStoredModelPacks()).includes(pack.id)) onDownload?.(MODEL_DOWNLOAD);
    const files = await loadModelPack(pack);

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
            recognition: { name: pack.model, data: files.recognition },
            runtime: files.runtime,
            runtimeUrl: new URL(RUNTIME_URL, location.href).href,
            detectionSize: DETECTION_SIZE,
        }, [files.detection, files.recognition, files.runtime]);
    } catch (e) {
        await dispose();
        throw e;
    }

    return {
        id: 'paddle',
        concurrency: 1,
        async recognize(image) {
            const bitmap = await createImageBitmap(image);
            const { lines } = await call<Extract<WorkerReply, { lines: RecognizedLine[] }>>({ type: 'recognize', image: bitmap }, [bitmap]);
            return { lines: toLines(lines) };
        },
        detectOrientation: image => orientation.detect(image),
        dispose,
    };
}
