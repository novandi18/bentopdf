import * as ort from 'onnxruntime-web';
import { PaddleOCR } from '@paddleocr/paddleocr-js';
import { addNumbers, columnInk, matchLines, modelWidths, readBatch, readingsOf, unreadParts, wordsOf } from './ctc.js';
import type { Batch, Crop, Heard, ReadPart, WordPlace } from './ctc.js';
import { alphabetOf, isBetter, isForeign } from './scripts.js';
import type { Alphabet, ReadLine } from './scripts.js';

/**
 * Runs PP-OCRv5 away from the page, which stays usable meanwhile. PaddleOCR.js has a
 * worker of its own, but that one downloads the models itself. Here they are handed
 * over by the page, which keeps them on the device (src/js/utils/ocr-models.ts).
 */

/** A model as PaddleOCR publishes it: a .tar file with the network and its settings. */
export interface ModelFile {
    name: string;
    data: ArrayBuffer;
}

/** A model that reads lines, and how it is used. */
export interface ReaderFile extends ModelFile {
    /** The writing systems that it is for, by their names in Unicode. */
    scripts: string[];
    /** Its letters that look like Latin ones. */
    alike: string;
    /** Read again, by themselves, the numbers that the model leaves out of a line: see unreadParts in ctc.ts. */
    numbers: boolean;
}

export type WorkerRequest =
    | {
        type: 'start';
        id: number;
        detection: ModelFile;
        /**
         * The first reads every line. The second, when there is one, reads again the
         * lines that are not in the writing system of the first: see scripts.ts.
         */
        recognitions: ReaderFile[];
        /** The WebAssembly program of ONNX Runtime, and the folder with its script. */
        runtime: ArrayBuffer;
        runtimeUrl: string;
        /** Longest side of the picture in which the lines are looked for, in pixels. */
        detectionSize: number;
    }
    | { type: 'recognize'; id: number; image: ImageBitmap | Pixels };

/** A picture as its pixels: four bytes for each, red, green, blue and how opaque it is. */
export interface Pixels {
    width: number;
    height: number;
    data: ArrayBuffer;
}

/** A line of text: its corners from the top left, clockwise, and how sure the engine is, 0 to 1. */
export interface RecognizedLine {
    poly: [number, number][];
    text: string;
    score: number;
    /**
     * Its words and where they are, from the left end of the line to the right end.
     * Not there when the model could not be listened to: see `listen` below.
     */
    words?: WordPlace[];
}

export type WorkerReply =
    | { id: number; error: string }
    | { id: number; backend: string }
    | { id: number; lines: RecognizedLine[] };

type Engine = Awaited<ReturnType<typeof PaddleOCR.create>>;

/** The parts of ONNX Runtime and of PaddleOCR.js 0.4.2 that are used here and that their types do not show. */
interface Tensor {
    data: ArrayLike<number>;
    dims: readonly number[];
}
interface Session {
    outputNames: readonly string[];
    run(feeds: Record<string, Tensor>, ...rest: unknown[]): Promise<Record<string, Tensor>>;
}
interface Mat {
    data: Uint8Array;
    cols: number;
    rows: number;
    channels(): number;
    /** A part of the picture, which shares its pixels. */
    roi(part: object): Mat;
    delete(): void;
}
interface OpenCv {
    Rect: new (x: number, y: number, width: number, height: number) => object;
}
interface RecognitionModel {
    config: { charDict: string[]; imageShape: number[] };
    predict(cv: OpenCv, mats: Mat[], overrides?: unknown): Promise<ReadLine[]>;
}

/** A model that reads lines, as it is used here. */
interface Reader {
    model: RecognitionModel;
    /** How the model reads lines itself, from before it was listened to. */
    predict: RecognitionModel['predict'];
    alphabet: Alphabet;
    numbers: boolean;
}

/** What a model read of some lines, and of each what it said: nothing where it could not be listened to. */
interface Reading {
    lines: ReadLine[];
    crops: (Crop | null)[];
    said: (Heard | null)[];
}

/** Of one page, no more parts of lines than this are read again. */
const MOST_PARTS = 400;

/** The engine that reads the pages. */
let engine: Engine | null = null;
/** An engine of which only the model that reads lines is used. Kept, so that the model is. */
let second: Engine | null = null;

/** While the lines of a page are read: what the model says of them, and the characters that it knows. */
let heard: { batches: Batch[]; dictionary: string[] } | null = null;
/** The lines of the page that was read last, with the places of their words. */
let lastRead: (ReadLine & { value: WordPlace[] | null })[] = [];

/**
 * PaddleOCR.js turns a picture into pixels with a canvas of the page, which a worker
 * does not have. This does the same with the canvas that workers have. Where workers
 * have no canvas, as in Safari before 16.4, the page sends the pixels.
 */
function toPixels(cv: { matFromImageData(data: { data: Uint8ClampedArray; width: number; height: number }): { delete(): void } }, image: ImageBitmap | Pixels) {
    const { width, height } = image;
    let data: Uint8ClampedArray;
    if ('data' in image) {
        data = new Uint8ClampedArray(image.data);
    } else {
        const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        data = context.getImageData(0, 0, width, height).data;
    }
    const mat = cv.matFromImageData({ data, width, height });
    return { width, height, mat, dispose: () => mat.delete() };
}

/**
 * Changes the sessions that PaddleOCR.js starts, in two ways for which it has no setting.
 *
 * ONNX Runtime warns about each part of a model that is not used, which is dozens of
 * lines for every model, and nothing that can be changed here. So the sessions are
 * told to report errors only.
 *
 * And what the model says of the lines of a page is kept while they are read: see `listen`.
 */
function watchSessions() {
    const sessions = ort.InferenceSession as unknown as { create(model: unknown, options?: object): Promise<Session>; isWatched?: boolean };
    if (sessions.isWatched) return;
    const create = sessions.create.bind(sessions);
    sessions.create = async (model, options) => {
        const session = await create(model, { ...options, logSeverityLevel: 3 });
        const run = session.run.bind(session);
        session.run = async (feeds, ...rest) => {
            const outputs = await run(feeds, ...rest);
            if (heard) {
                try {
                    const output = outputs[session.outputNames[0]];
                    const input = feeds[Object.keys(feeds)[0]];
                    heard.batches.push(readBatch(output.data, output.dims, input.dims[3], heard.dictionary));
                } catch {
                    // Without it the words are spread over their line, as before.
                    heard = null;
                }
            }
            return outputs;
        };
        return session;
    };
    sessions.isWatched = true;
}

/**
 * Has a model read lines, and keeps what it says of them. The lines come without that
 * where the model cannot be listened to.
 */
async function readWith(reader: Reader, cv: OpenCv, mats: Mat[], overrides: unknown): Promise<Reading> {
    let crops: Crop[] | null = null;
    try {
        crops = mats.map((mat) => {
            const { padded, content } = modelWidths(mat.cols, mat.rows, reader.model.config.imageShape);
            return { padded, content, ink: columnInk(mat.data, mat.cols, mat.rows, mat.channels()) };
        });
        heard = { batches: [], dictionary: reader.model.config.charDict };
    } catch {
        heard = null;
    }
    let batches: Batch[] | null = null;
    let lines: ReadLine[];
    try {
        lines = await reader.predict(cv, mats, overrides);
    } finally {
        batches = heard?.batches ?? null;
        heard = null;
    }
    let said: (Heard | null)[] = [];
    try {
        if (crops && batches) said = readingsOf(lines.map(line => line.text), crops, batches);
    } catch {
        said = [];
    }
    return { lines: [...lines], crops: lines.map((_, index) => crops?.[index] ?? null), said: lines.map((_, index) => said[index] ?? null) };
}

/**
 * Reads the lines again that the first model did not read as its own writing system,
 * with the model for the other one, and keeps of each line the better reading.
 */
async function readForeign([first, other]: Reader[], cv: OpenCv, mats: Mat[], read: Reading, by: Reader[], overrides: unknown) {
    const foreign = read.lines.flatMap((found, line) => (isForeign(found, first.alphabet, other.alphabet) ? [line] : []));
    if (!foreign.length) return;
    const again = await readWith(other, cv, foreign.map(line => mats[line]), overrides);
    foreign.forEach((line, index) => {
        if (!isBetter(again.lines[index], other.alphabet, read.lines[line], first.alphabet)) return;
        read.lines[line] = again.lines[index];
        read.crops[line] = again.crops[index];
        read.said[line] = again.said[index];
        by[line] = other;
    });
}

/**
 * Reads the parts of the lines of a model again that have ink and of which nothing
 * was read, each by itself, and puts the numbers among them into their lines.
 */
async function readNumbers(reader: Reader, cv: OpenCv, mats: Mat[], { lines, crops, said }: Reading, by: Reader[], overrides: unknown) {
    const parts: { line: number; from: number; to: number; mat: Mat }[] = [];
    try {
        said.forEach((reading, line) => {
            if (!reading || !crops[line] || by[line] !== reader) return;
            for (const { from, to } of unreadParts(reading, crops[line], mats[line].rows)) {
                if (parts.length >= MOST_PARTS) return;
                parts.push({ line, from, to, mat: mats[line].roi(new cv.Rect(from, 0, to - from, mats[line].rows)) });
            }
        });
        if (!parts.length) return;
        const read = await reader.predict(cv, parts.map(part => part.mat), overrides);
        said.forEach((reading, line) => {
            const found: ReadPart[] = parts.flatMap(({ line: of, from, to }, index) => (of === line ? [{ from, to, ...read[index] }] : []));
            if (!reading || !found.length) return;
            const added = addNumbers(reading, crops[line], found);
            if (added === reading) return;
            said[line] = added;
            lines[line] = { text: added.reading.text, score: added.reading.score };
        });
    } finally {
        parts.forEach(part => part.mat.delete());
    }
}

/**
 * PaddleOCR.js gives the text of a line, and not where its words are. The model that
 * reads the line does say it (see ctc.ts), so the model is listened to while the
 * library reads the lines of a page. And the library reads a page with one model,
 * where a document in two writing systems needs two (see scripts.ts).
 *
 * So the lines of a page are read here, in place of the first model. This relies on
 * how PaddleOCR.js 0.4.2 works inside, which is why its version is fixed in
 * package.json. Where it works otherwise, the first model reads the lines as the
 * library has it, which come without the places of their words.
 */
function listen(readers: Reader[]) {
    const [first] = readers;
    first.model.predict = async (cv, mats, overrides) => {
        lastRead = [];
        const read = await readWith(first, cv, mats, overrides);
        const by = read.lines.map(() => first);
        // Each of these is extra: where one fails, the lines stay as they were read before it.
        if (readers.length > 1) await readForeign(readers, cv, mats, read, by, overrides).catch(() => {});
        for (const reader of readers) {
            if (reader.numbers) await readNumbers(reader, cv, mats, read, by, overrides).catch(() => {});
        }
        try {
            lastRead = read.lines.map(({ text, score }, line) => ({
                text, score, value: read.said[line] && read.crops[line] ? wordsOf(read.said[line], read.crops[line]) : null,
            }));
        } catch {
            lastRead = [];
        }
        return read.lines;
    };
}

async function start(request: Extract<WorkerRequest, { type: 'start' }>) {
    const files = new Map([request.detection, ...request.recognitions].map(({ name, data }) => [name, data]));
    // The program is given, and so not downloaded. Its script is loaded from this site.
    ort.env.wasm.wasmBinary = request.runtime;
    watchSessions();
    const create = (recognition: ModelFile) => PaddleOCR.create({
        worker: false,
        fetch: async name => new Response(files.get(String(name))),
        textDetectionModelName: request.detection.name,
        textDetectionModelAsset: { url: request.detection.name },
        textRecognitionModelName: recognition.name,
        textRecognitionModelAsset: { url: recognition.name },
        // The default is for photos. The small letters of a page need a larger picture.
        textDetLimitSideLen: request.detectionSize,
        textDetLimitType: 'max',
        ortOptions: { backend: 'auto', wasmPaths: request.runtimeUrl },
    });
    type Inside = { sourceToMat: typeof toPixels; recModel?: RecognitionModel };
    const readerOf = (made: Engine, { scripts, alike, numbers }: ReaderFile): Reader | null => {
        const model = (made as unknown as Inside).recModel;
        if (typeof model?.predict !== 'function') return null;
        return { model, predict: model.predict.bind(model), alphabet: alphabetOf(scripts, alike), numbers };
    };

    const [main, other] = request.recognitions;
    engine = await create(main);
    (engine as unknown as Inside).sourceToMat = toPixels;
    const readers = [readerOf(engine, main)];
    if (readers[0] && other) {
        // The library has no way to load a model by itself. Of this engine, the model that finds the lines is not used.
        second = await create(other);
        readers.push(readerOf(second, other));
    }
    if (readers[0]) listen(readers.filter(Boolean));
    return { backend: engine.getInitializationSummary()?.recProvider ?? '' };
}

async function recognize({ image }: Extract<WorkerRequest, { type: 'recognize' }>) {
    try {
        lastRead = [];
        const [result] = await engine.predict(image);
        const words = matchLines(result.items, lastRead);
        return {
            lines: result.items.map(({ poly, text, score }, index): RecognizedLine => (
                words[index] ? { poly, text, score, words: words[index] } : { poly, text, score })),
        };
    } finally {
        lastRead = [];
        if ('close' in image) image.close();
    }
}

// The types of a worker are not loaded: they would change those of the whole app.
const scope = self as unknown as {
    onmessage: (event: MessageEvent<WorkerRequest>) => void;
    postMessage(reply: WorkerReply): void;
};

scope.onmessage = async ({ data }) => {
    try {
        const reply = data.type === 'start' ? await start(data) : await recognize(data);
        scope.postMessage({ id: data.id, ...reply });
    } catch (e) {
        scope.postMessage({ id: data.id, error: String(e instanceof Error ? e.message : e) });
    }
};
