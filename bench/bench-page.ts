/**
 * The page of the accuracy benchmark. It is for development only and is not part of
 * the site: bench/run.mjs opens it with the development server and calls window.bench.
 * It reads its samples with the same code as the site.
 */
import * as pdfjsLib from 'pdfjs-dist';
import { PDFDocument } from 'pdf-lib';
import { applyTextLayer, recognizeDocument } from '../src/js/ocr/pipeline.js';
import type { RecognizeOptions } from '../src/js/ocr/pipeline.js';
import { measure } from '../src/js/ocr/enhance.js';
import { release, toGray } from '../src/js/ocr/preprocess.js';
import { renderPage } from '../src/js/ocr/render.js';
import { lineText } from '../src/js/ocr/text.js';
import { toText } from '../src/js/ocr/export.js';
import type { EngineId, OcrResult } from '../src/js/ocr/types.js';
import { characterErrorRate, normalize, numbersFound, orderKept, placement, wordErrorRate, wordsLost } from './metrics.js';
import type { PlacedWord } from './metrics.js';
import { CONDITIONS, drawPage, random } from './samples.js';
import { suggestLanguages } from '../src/js/ocr/suggest.js';
import { createOrientationDetector } from '../src/js/ocr/engines/tesseract.js';
import type { OrientationGuess } from '../src/js/ocr/types.js';
import { LANGUAGE_TEXTS, TEXTS } from './texts.js';
import type { SampleText } from './texts.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();

const A4 = { width: 595.28, height: 841.89 };

export interface SampleRequest {
    script: string;
    condition: string;
    columns?: number;
    seed?: number;
}

export interface RunRequest extends SampleRequest {
    engine: EngineId;
    /** Settings of the text recognition other than the defaults of the site. */
    options?: Partial<RecognizeOptions>;
}

export interface Scores {
    /** Wrong characters for each character that was written. */
    cer: number;
    /** Wrong words for each word that was written. Not meaningful without spaces between words. */
    wer: number;
    /** Part of the written words that was not read, in whatever order. */
    lost: number;
    /** Part of the numbers that was read. */
    numbers: number;
    /** Part of the lines that was read in the written order. */
    order: number;
    /**
     * How well the words are placed, 0 to 1: see placement in metrics.ts. Nothing where
     * the places of the written words are not known.
     */
    places: number | null;
    seconds: number;
    words: number;
    confidence: number;
    text: string;
}

const loadedFonts = new Map<string, Promise<unknown>>();

function loadFont({ family, url }: SampleText['font']) {
    if (!loadedFonts.has(url)) {
        const face = new FontFace(family, `url(${url})`);
        loadedFonts.set(url, face.load().then(loaded => document.fonts.add(loaded)));
    }
    return loadedFonts.get(url);
}

const toBlob = (canvas: HTMLCanvasElement, quality: number) => new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('The picture could not be made.'))), 'image/jpeg', quality);
});

/** A PDF as a scanner makes it: one page that is one picture. */
async function pictureToPdf(picture: Blob) {
    const doc = await PDFDocument.create();
    const image = await doc.embedJpg(await picture.arrayBuffer());
    doc.addPage([A4.width, A4.height]).drawImage(image, { x: 0, y: 0, ...A4 });
    return doc.save();
}

interface Sample {
    pdf: Uint8Array;
    picture: Blob;
    lines: string[];
    text: SampleText;
    /** Where the words were drawn, as parts of the width and of the height of the page. Nothing where the damage moved them. */
    words: PlacedWord[] | null;
}

const samples = new Map<string, Promise<Sample>>();

function makeSample({ script, condition, columns = 1, seed = 1 }: SampleRequest) {
    const key = [script, condition, columns, seed].join('|');
    if (!samples.has(key)) {
        samples.set(key, (async () => {
            const text = TEXTS[script] ?? LANGUAGE_TEXTS[script];
            const { dpi, jpeg, damage, size } = CONDITIONS[condition];
            await loadFont(text.font);
            const drawn = drawPage(text, dpi, columns, size);
            const canvas = damage ? damage(drawn.canvas, random(seed)) : drawn.canvas;
            const picture = await toBlob(canvas, jpeg);
            const { width, height } = drawn.canvas;
            const words = CONDITIONS[condition].moves || !drawn.words.length ? null
                : drawn.words.map(({ text: word, x0, x1, y0, y1 }) => ({ text: word, x0: x0 / width, x1: x1 / width, y0: y0 / height, y1: y1 / height }));
            return { pdf: await pictureToPdf(picture), picture, lines: drawn.lines, text, words };
        })());
    }
    return samples.get(key);
}

function score(written: string[], isUnspaced: boolean, result: OcrResult, seconds: number, drawn: PlacedWord[] | null = null): Scores {
    const expected = normalize(written.join(' '), isUnspaced);
    const text = toText(result);
    const read = normalize(text, isUnspaced);
    const words = result.pages.flatMap(page => page.lines.flatMap(line => line.words));
    // The places of the words that were read, as parts of the width and of the height of the page.
    const placed = result.pages.flatMap(page => page.lines.flatMap(line => line.words.map(({ text: word, box }) => ({
        text: word, x0: box.x0 / page.width, x1: box.x1 / page.width, y0: box.y0 / page.height, y1: box.y1 / page.height,
    }))));
    return {
        cer: characterErrorRate(expected, read),
        wer: wordErrorRate(expected, read),
        // Chinese has no words to count: there it is the same as the character error rate.
        lost: isUnspaced ? characterErrorRate(expected, read) : wordsLost(expected, read),
        numbers: numbersFound(expected, read),
        order: orderKept(
            written.map(line => normalize(line, isUnspaced)),
            result.pages.flatMap(page => page.lines.map(line => normalize(lineText(line), isUnspaced))),
        ),
        places: drawn ? placement(drawn, placed) : null,
        seconds,
        words: words.length,
        confidence: words.length ? words.reduce((sum, word) => sum + word.confidence, 0) / words.length : 0,
        text,
    };
}

async function read(pdf: Uint8Array, languages: string[], engine: EngineId, options: Partial<RecognizeOptions> = {}) {
    const startedAt = performance.now();
    const result = await recognizeDocument(pdf, {
        pages: [0], languages, engine, quality: 'balanced', autoRotate: false, deskew: true, ...options,
    });
    return { result, seconds: (performance.now() - startedAt) / 1000 };
}

/** Reads one drawn sample, and tells how far the result is from what was drawn. */
async function run(request: RunRequest): Promise<Scores> {
    const sample = await makeSample(request);
    const { result, seconds } = await read(sample.pdf, sample.text.languages, request.engine, request.options);
    return score(sample.lines, Boolean(sample.text.isUnspaced), result, seconds, sample.words);
}

export interface PictureRequest {
    /** Address of a picture of a page, from bench/data. */
    url: string;
    /** What is written on it. */
    text: string;
    languages: string[];
    engine: EngineId;
    options?: Partial<RecognizeOptions>;
}

const pictures = new Map<string, Promise<Uint8Array>>();

/** A real scan as a PDF. Pictures that are not JPEG are made JPEG, as scanners save them. */
function pictureOf(url: string) {
    if (!pictures.has(url)) {
        pictures.set(url, (async () => {
            const bitmap = await createImageBitmap(await (await fetch(url)).blob());
            const canvas = document.createElement('canvas');
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
            const context = canvas.getContext('2d');
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(bitmap, 0, 0);
            bitmap.close();
            const doc = await PDFDocument.create();
            const image = await doc.embedJpg(await (await toBlob(canvas, 0.95)).arrayBuffer());
            // As large as a page on which the picture has 300 pixels per inch, at most A3.
            const scale = Math.min(72 / 300, 1190 / canvas.width, 1684 / canvas.height);
            const size = { width: canvas.width * scale, height: canvas.height * scale };
            doc.addPage([size.width, size.height]).drawImage(image, { x: 0, y: 0, ...size });
            return doc.save();
        })());
    }
    return pictures.get(url);
}

/** Reads a real scan. */
async function runPicture({ url, text, languages, engine, options }: PictureRequest): Promise<Scores> {
    const { result, seconds } = await read(await pictureOf(url), languages, engine, options);
    return score(text.split(/\n+/), false, result, seconds);
}

/** Which languages are suggested for a sample or a real scan, and what Tesseract said of its writing system. */
async function suggest(request: SampleRequest | { url: string }) {
    const pdf = 'url' in request ? await pictureOf(request.url) : (await makeSample(request)).pdf;
    const seen: (OrientationGuess | null)[] = [];
    const startedAt = performance.now();
    const suggestion = await suggestLanguages(pdf, [0], {
        createDetector: () => {
            const detector = createOrientationDetector();
            return {
                detect: async (image) => {
                    seen.push(await detector.detect(image));
                    return seen.at(-1);
                },
                dispose: () => detector.dispose(),
            };
        },
    });
    return { seen, scripts: suggestion?.scripts ?? [], seconds: (performance.now() - startedAt) / 1000 };
}

/** The picture of a sample, to look at what the engines are given. */
async function preview(request: SampleRequest) {
    const { picture } = await makeSample(request);
    document.querySelector('img').src = URL.createObjectURL(picture);
    return picture.size;
}

/** What the picture of a sample is like, as the code that prepares pictures measures it. */
async function stats(request: SampleRequest) {
    const { pdf } = await makeSample(request);
    const doc = await pdfjsLib.getDocument({ data: pdf.slice() }).promise;
    const { canvas } = await renderPage(await doc.getPage(1), 'balanced');
    const result = measure(toGray(canvas, Math.max(canvas.width, canvas.height)));
    await doc.destroy();
    return result;
}

export interface LongRequest {
    pages: number;
    engine: EngineId;
    /** Pixels per inch of the scans. */
    dpi?: number;
    /** Keeps what is read, and goes on with what was kept: as the site does. */
    resume?: boolean;
    /** Stops the work when this many pages are read, as someone who presses Cancel. */
    stopAfter?: number;
}

let long: { key: string; pdf: Uint8Array } | undefined;

/** A long PDF as a scanner makes it: each page a picture of its own, with the number of the sheet on it. */
async function makeLong(count: number, dpi: number) {
    const key = `${count}|${dpi}`;
    if (long?.key === key) return long.pdf;
    const text = TEXTS.latin;
    await loadFont(text.font);
    const doc = await PDFDocument.create();
    for (let index = 0; index < count; index++) {
        const { canvas } = drawPage(text, dpi, 1 + (index % 2));
        const context = canvas.getContext('2d');
        context.fillStyle = '#111111';
        context.font = `${Math.round(dpi / 6)}px sans-serif`;
        context.fillText(`Sheet ${index + 1} of ${count}`, canvas.width * 0.1, canvas.height * 0.975);
        const image = await doc.embedJpg(await (await toBlob(canvas, 0.85)).arrayBuffer());
        doc.addPage([A4.width, A4.height]).drawImage(image, { x: 0, y: 0, ...A4 });
        release(canvas);
    }
    long = { key, pdf: await doc.save() };
    return long.pdf;
}

/** How far the long file is, for whoever watches the memory from outside. */
const progress = { done: 0, stage: 'idle' };

/** Reads a long file as the site does, adds its text, and tells how long each step took. */
async function runLong({ pages: count, engine, dpi = 150, resume = false, stopAfter }: LongRequest) {
    progress.stage = 'drawing';
    progress.done = 0;
    const pdf = await makeLong(count, dpi);
    const controller = new AbortController();
    const told: number[] = [];
    let resumed = 0;
    progress.stage = 'reading';
    const startedAt = performance.now();
    let result: OcrResult;
    try {
        result = await recognizeDocument(pdf, {
            pages: Array.from({ length: count }, (_, index) => index), languages: ['eng'], engine, quality: 'balanced', autoRotate: true, deskew: true,
        }, {
            signal: controller.signal,
            resume,
            onPage: (page) => {
                told.push(page.pageIndex);
                if (told.length === stopAfter) controller.abort();
            },
            onProgress: (now) => {
                if (now.stage !== 'recognize') return;
                progress.done = now.done;
                resumed = now.resumed ?? 0;
            },
        });
    } catch (error) {
        progress.stage = 'idle';
        if ((error as Error).name !== 'AbortError') throw error;
        return { megabytes: pdf.length / 1e6, stoppedAfter: told.length, readSeconds: (performance.now() - startedAt) / 1000 };
    }
    const readSeconds = (performance.now() - startedAt) / 1000;

    progress.stage = 'writing';
    const writeStarted = performance.now();
    const applied = await applyTextLayer(pdf, result, { fixOrientation: true });
    const writeSeconds = (performance.now() - writeStarted) / 1000;
    progress.stage = 'idle';
    const sheets = result.pages.filter(page => page.lines.some(line => /Sheet/.test(lineText(line)))).length;
    return {
        megabytes: pdf.length / 1e6, readSeconds, writeSeconds, resumed,
        writtenMegabytes: applied.bytes.length / 1e6, written: applied.written.length,
        words: result.pages.reduce((sum, page) => sum + page.lines.reduce((count, line) => count + line.words.length, 0), 0),
        // The pages on which the line with the number of the sheet was read.
        sheets, failed: result.failed.length,
        resultMegabytes: JSON.stringify(result).length / 1e6,
    };
}

const bench = {
    run, runPicture, suggest, preview, stats, runLong, progress,
    scripts: Object.keys(TEXTS), languages: Object.keys(LANGUAGE_TEXTS), conditions: Object.keys(CONDITIONS),
};
declare global {
    interface Window { bench: typeof bench }
}
window.bench = bench;
document.body.dataset.ready = 'true';
