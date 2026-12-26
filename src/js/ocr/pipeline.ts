import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { analyzePage } from './analyze.js';
import { compose, invert } from './geometry.js';
import { estimateSkew, release, shrink, toGray, turn } from './preprocess.js';
import { renderPage, RESOLUTION } from './render.js';
import type { Quality } from './render.js';
import { ProtectedPdfError } from './text-layer.js';
import type { EngineId, EngineOptions, Matrix, OcrEngine, OcrPage, OcrResult, Orientation, PageInfo } from './types.js';

export { applyTextLayer, removeTextLayers, ProtectedPdfError } from './text-layer.js';
export { selectPages } from './pages.js';
export type { PageChoice } from './pages.js';
export type { Quality } from './render.js';

/** Longest side of the picture in which the orientation is looked for. Smaller is faster. */
const ORIENTATION_SIZE = 2000;
/** Longest side of the picture in which the tilt is looked for. */
const SKEW_SIZE = 1000;
/** A smaller tilt does no harm, and straightening blurs the picture a little. */
const MIN_SKEW = 0.3;

export function abortError() {
    return new DOMException('The work was stopped.', 'AbortError');
}

export const isAbortError = (e: unknown) => (e as Error)?.name === 'AbortError';

function checkAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw abortError();
}

async function openPdf(bytes: Uint8Array | ArrayBuffer) {
    try {
        // A copy: pdf.js takes the bytes it is given away.
        return await pdfjsLib.getDocument({ data: new Uint8Array(bytes).slice() }).promise;
    } catch (e) {
        if (e?.name === 'PasswordException') throw new ProtectedPdfError();
        throw e;
    }
}

export interface AnalyzeHooks {
    signal?: AbortSignal;
    onProgress?: (done: number, total: number) => void;
}

/** Finds out for each page whether it is a scan, has text, or was recognized before. */
export async function analyzeDocument(bytes: Uint8Array | ArrayBuffer, { signal, onProgress }: AnalyzeHooks = {}) {
    const pdf = await openPdf(bytes);
    try {
        const infos: PageInfo[] = [];
        for (let number = 1; number <= pdf.numPages; number++) {
            checkAborted(signal);
            const page = await pdf.getPage(number);
            infos.push(await analyzePage(page));
            page.cleanup();
            onProgress?.(number, pdf.numPages);
        }
        return infos;
    } finally {
        await pdf.destroy();
    }
}

export interface RecognizeOptions {
    /** Counted from 0. */
    pages: number[];
    languages: string[];
    engine: EngineId;
    quality: Quality;
    /** Turn pages that are sideways or upside down before they are recognized. */
    autoRotate: boolean;
    /** Straighten pages that were scanned at a slight angle before they are recognized. */
    deskew: boolean;
}

export type Progress =
    | { stage: 'download'; name: string }
    | { stage: 'start' }
    | { stage: 'recognize'; done: number; total: number; secondsLeft: number | null };

export interface RecognizeHooks {
    signal?: AbortSignal;
    onProgress?: (progress: Progress) => void;
    /** In place of the engine named in the options. */
    createEngine?: (options: EngineOptions) => Promise<OcrEngine>;
}

async function createEngine(id: EngineId, options: EngineOptions): Promise<OcrEngine> {
    if (id === 'paddle') return (await import('./engines/paddle.js')).createPaddleEngine(options);
    return (await import('./engines/tesseract.js')).createTesseractEngine(options);
}

async function recognizePage(pdf: PDFDocumentProxy, pageIndex: number, engine: OcrEngine, options: RecognizeOptions): Promise<OcrPage> {
    const page = await pdf.getPage(pageIndex + 1);
    let { canvas, imageToPdf } = await renderPage(page, options.quality);
    // The words are found on the turned picture. This keeps track of where that is on the page.
    const turnTo = (degrees: number) => {
        const turned = turn(canvas, degrees);
        release(canvas);
        canvas = turned.canvas;
        imageToPdf = compose(invert(turned.matrix), imageToPdf);
    };
    try {
        let orientation: Orientation = 0;
        if (options.autoRotate) {
            const small = shrink(canvas, ORIENTATION_SIZE);
            orientation = (await engine.detectOrientation(small))?.degrees ?? 0;
            if (small !== canvas) release(small);
            if (orientation) turnTo(orientation);
        }
        let skew = 0;
        if (options.deskew) {
            const tilt = estimateSkew(toGray(canvas, SKEW_SIZE));
            if (Math.abs(tilt) >= MIN_SKEW) {
                skew = tilt;
                turnTo(-tilt);
            }
        }
        const { lines } = await engine.recognize(canvas);
        return {
            pageIndex, width: canvas.width, height: canvas.height, imageToPdf, lines, orientation, skew,
            view: [...page.view], rotation: ((page.rotate % 360) + 360) % 360,
        };
    } finally {
        release(canvas);
        page.cleanup();
    }
}

/**
 * Recognizes the text on pages of a PDF. The PDF itself is not changed: applyTextLayer
 * adds the result to it. Rejects with an "AbortError" when it is stopped.
 */
export async function recognizeDocument(
    bytes: Uint8Array | ArrayBuffer, options: RecognizeOptions, hooks: RecognizeHooks = {},
): Promise<OcrResult> {
    const { signal, onProgress } = hooks;
    checkAborted(signal);
    const total = options.pages.length;
    let pdf: PDFDocumentProxy | undefined;
    let starting: Promise<OcrEngine> | undefined;

    const work = async (): Promise<OcrResult> => {
        pdf = await openPdf(bytes);
        checkAborted(signal);
        onProgress?.({ stage: 'start' });
        const engineOptions: EngineOptions = {
            languages: options.languages,
            pageCount: total,
            resolution: RESOLUTION[options.quality],
            onDownload: name => onProgress?.({ stage: 'download', name }),
        };
        starting = hooks.createEngine ? hooks.createEngine(engineOptions) : createEngine(options.engine, engineOptions);
        const engine = await starting;
        checkAborted(signal);

        const queue = [...options.pages];
        const pages: OcrPage[] = [];
        const failed: number[] = [];
        let firstError: unknown;
        const startedAt = performance.now();
        const report = () => {
            const done = pages.length + failed.length;
            const perPage = (performance.now() - startedAt) / 1000 / (done || 1);
            onProgress?.({ stage: 'recognize', done, total, secondsLeft: done ? Math.ceil(perPage * (total - done)) : null });
        };
        report();
        await Promise.all(Array.from({ length: Math.min(engine.concurrency, total) }, async () => {
            while (queue.length) {
                const pageIndex = queue.shift();
                try {
                    pages.push(await recognizePage(pdf, pageIndex, engine, options));
                } catch (e) {
                    // One page that cannot be read does not stop the others.
                    console.error(`Page ${pageIndex + 1} could not be recognized.`, e);
                    firstError ??= e;
                    failed.push(pageIndex);
                }
                checkAborted(signal);
                report();
            }
        }));
        // When no page could be read, the cause is not the pages.
        if (total && !pages.length) throw firstError;
        return {
            engine: engine.id,
            languages: options.languages,
            pages: pages.sort((a, b) => a.pageIndex - b.pageIndex),
            failed: failed.sort((a, b) => a - b),
        };
    };

    let stop: () => void;
    const stopped = new Promise<never>((_, reject) => {
        stop = () => reject(abortError());
        signal?.addEventListener('abort', stop);
    });
    try {
        return await Promise.race([work(), stopped]);
    } finally {
        signal?.removeEventListener('abort', stop);
        // Stops the engine in the middle of its work, which then never ends.
        starting?.then(engine => engine.dispose()).catch(() => {});
        pdf?.destroy().catch(() => {});
    }
}

/** Pixels per inch that a captured area is taken to have. It only helps the engine to judge the size of the letters. */
const CAPTURE_RESOLUTION = 200;
/** White around a captured area, in pixels. Letters that touch the edge of a picture are read badly. */
const CAPTURE_MARGIN = 24;

/** Recognizes the text on one picture, such as an area that was captured from a page. */
export async function recognizeImage(
    image: Blob, { languages, engine: id }: Pick<RecognizeOptions, 'languages' | 'engine'>, hooks: RecognizeHooks = {},
): Promise<OcrPage> {
    const { signal, onProgress } = hooks;
    checkAborted(signal);
    let starting: Promise<OcrEngine> | undefined;

    const work = async (): Promise<OcrPage> => {
        const bitmap = await createImageBitmap(image);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width + 2 * CAPTURE_MARGIN;
        canvas.height = bitmap.height + 2 * CAPTURE_MARGIN;
        const context = canvas.getContext('2d');
        // Pictures can be see-through. Text is recognized dark on light.
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, CAPTURE_MARGIN, CAPTURE_MARGIN);
        bitmap.close();
        try {
            onProgress?.({ stage: 'start' });
            const engineOptions: EngineOptions = {
                languages, pageCount: 1, resolution: CAPTURE_RESOLUTION, onDownload: name => onProgress?.({ stage: 'download', name }),
            };
            starting = hooks.createEngine ? hooks.createEngine(engineOptions) : createEngine(id, engineOptions);
            const { lines } = await (await starting).recognize(canvas);
            // The places of the words are those in the picture that was given.
            const toPicture: Matrix = [1, 0, 0, 1, -CAPTURE_MARGIN, -CAPTURE_MARGIN];
            return { pageIndex: 0, width: canvas.width, height: canvas.height, imageToPdf: toPicture, lines, orientation: 0, skew: 0 };
        } finally {
            release(canvas);
        }
    };

    let stop: () => void;
    const stopped = new Promise<never>((_, reject) => {
        stop = () => reject(abortError());
        signal?.addEventListener('abort', stop);
    });
    try {
        return await Promise.race([work(), stopped]);
    } finally {
        signal?.removeEventListener('abort', stop);
        starting?.then(engine => engine.dispose()).catch(() => {});
    }
}
