import Tesseract from 'tesseract.js';
import { version } from 'tesseract.js/package.json';
import { ensureLanguages, LANGUAGE_URL, ORIENTATION_DATA } from '../../utils/ocr-languages.js';
import { toOrientation } from '../geometry.js';
import { isRightToLeft, needsSpace } from '../text.js';
import type { EngineOptions, OcrEngine, OcrLine, OcrWord, OrientationGuess } from '../types.js';

// Put here by scripts/prepare-engines.mjs.
const ENGINE_URL = `${import.meta.env.BASE_URL}tesseract/${version}`;

const LSTM_ENGINE = 1;
/**
 * How the lines of a page are looked for: 3 lets Tesseract find the columns and the
 * pictures of the page itself. tesseract.js takes a page for one block of text (6),
 * and then reads the lines of columns that are side by side as one line.
 */
const PAGE_MODE = 3;
const LEGACY_ENGINE = 0;

/** More workers each need their own copy of the languages in memory. */
const MAX_WORKERS = 4;
/** In gigabytes. Browsers that do not tell are taken to have this much. */
const USUAL_MEMORY = 4;
const MEMORY_PER_WORKER = 2;

/**
 * Below this, the orientation that Tesseract found is a guess. A page turned the wrong
 * way is worse than a page that stays as it was.
 */
const MIN_ORIENTATION_CONFIDENCE = 5;

export function workerCount(pageCount: number) {
    const cores = navigator.hardwareConcurrency || 2;
    const memory = (navigator as any).deviceMemory || USUAL_MEMORY;
    // One core stays free for the page itself.
    return Math.max(1, Math.min(MAX_WORKERS, pageCount, cores - 1, Math.floor(memory / MEMORY_PER_WORKER)));
}

function startWorker(languages: string, engine: number, options: Partial<Tesseract.WorkerOptions> = {}) {
    return new Promise<Tesseract.Worker>((resolve, reject) => {
        Tesseract.createWorker(languages, engine, {
            workerPath: `${ENGINE_URL}/worker.min.js`,
            corePath: ENGINE_URL,
            // Without this, Tesseract gets languages that are not stored from a CDN.
            langPath: LANGUAGE_URL,
            workerBlobURL: false,
            // By default, one bad language makes Tesseract delete all the selected ones.
            cacheMethod: 'readOnly',
            // createWorker() itself never settles when a language cannot be loaded.
            errorHandler: reject,
            ...options,
        }).then(resolve, reject);
    });
}

const distance = (x: number, y: number) => Math.hypot(x, y);

/**
 * Where the letters of a line stand and how tall they are. Tesseract gives the
 * baseline. The height comes from the box around the line.
 */
export function measureLine({ baseline, bbox }: Pick<Tesseract.Line, 'baseline' | 'bbox'>) {
    const height = bbox.y1 - bbox.y0;
    let line = baseline;
    // Some lines come without a baseline. Most letters stand a fifth above the bottom.
    if (!line || distance(line.x1 - line.x0, line.y1 - line.y0) < 1) {
        line = { x0: bbox.x0, y0: bbox.y1 - height * 0.2, x1: bbox.x1, y1: bbox.y1 - height * 0.2 };
    }
    const length = distance(line.x1 - line.x0, line.y1 - line.y0);
    const along = { x: (line.x1 - line.x0) / length, y: (line.y1 - line.y0) / length };
    // On the image, "up" is to the left of the direction of the baseline.
    const up = { x: along.y, y: -along.x };
    const heights = [[bbox.x0, bbox.y0], [bbox.x1, bbox.y0], [bbox.x0, bbox.y1], [bbox.x1, bbox.y1]]
        .map(([x, y]) => (x - line.x0) * up.x + (y - line.y0) * up.y);
    // The box around a tilted line is taller than its letters, by this much at each side.
    const tilt = (Math.min(Math.abs(along.x), Math.abs(along.y)) / Math.max(Math.abs(along.x), Math.abs(along.y))) * length;
    const ascent = Math.max(...heights) - tilt;
    const descent = -Math.min(...heights) - tilt;
    return {
        baseline: { x0: line.x0, y0: line.y0, x1: line.x1, y1: line.y1 },
        ascent: ascent >= 1 ? ascent : Math.max(1, height * 0.75),
        descent: Math.max(0, descent),
    };
}

/** Spaces, and the marks that say in which direction text is read. */
const BETWEEN_WORDS = /^[\s\u200E\u200F\u202A-\u202E]*$/;

/**
 * Tesseract writes the Thai and Lao vowel "am" as its two parts. People type it, and
 * so search for it, as the one character that Unicode has for it.
 */
const toUsualText = (text: string) => text.normalize('NFC').replace(/\u0E4D\u0E32/g, '\u0E33').replace(/\u0ECD\u0EB2/g, '\u0EB3');

/**
 * The words of a line. Tesseract gives every character of Thai as a word of its own,
 * and so every digit in Chinese or Japanese. The text of the line says which of them
 * have a space between them. Those that have none become one word.
 */
export function toWords({ text, words }: Pick<Tesseract.Line, 'text' | 'words'>): OcrWord[] {
    const result: OcrWord[] = [];
    // In a line that is read from right to left, Tesseract leaves out the space
    // before the last word, so its text does not say where the spaces are.
    const lineText = isRightToLeft(text ?? '') ? '' : (text ?? '');
    let position = 0;
    for (const word of words) {
        const wordText = word.text.trim();
        if (!wordText) continue;
        const found = lineText.indexOf(wordText, position);
        const gap = found < 0 ? null : lineText.slice(position, found);
        // Text that is not as expected says nothing: there is a space between most words.
        const isKnown = gap !== null && BETWEEN_WORDS.test(gap);
        if (isKnown) position = found + wordText.length;
        const last = result.at(-1);
        // Chinese characters stay apart: they get no space anyway, and each has its place.
        if (last && isKnown && !/\s/.test(gap) && needsSpace(last.text, wordText)) {
            last.text = toUsualText(last.text + wordText);
            last.confidence = Math.min(last.confidence, word.confidence);
            last.box = {
                x0: Math.min(last.box.x0, word.bbox.x0),
                y0: Math.min(last.box.y0, word.bbox.y0),
                x1: Math.max(last.box.x1, word.bbox.x1),
                y1: Math.max(last.box.y1, word.bbox.y1),
            };
        } else {
            result.push({ text: toUsualText(wordText), confidence: word.confidence, box: { ...word.bbox } });
        }
    }
    return result;
}

/** The lines of text that Tesseract found, in the order in which they are read. */
export function toLines(blocks: Tesseract.Block[] | null): OcrLine[] {
    const lines: OcrLine[] = [];
    let paragraph = 0;
    for (const block of blocks ?? []) {
        for (const part of block.paragraphs) {
            for (const line of part.lines) {
                const words = toWords(line);
                if (words.length) lines.push({ words, box: { ...line.bbox }, ...measureLine(line), paragraph });
            }
            paragraph++;
        }
    }
    return lines;
}

export function toOrientationGuess(data: Tesseract.DetectData): OrientationGuess | null {
    if (data.orientation_degrees === null || !(data.orientation_confidence >= MIN_ORIENTATION_CONFIDENCE)) return null;
    // Tesseract tells how far the page has to be turned clockwise to be upright.
    return { degrees: toOrientation(data.orientation_degrees), script: data.script, scriptConfidence: data.script_confidence ?? 0 };
}

/**
 * Tells which way up a page is. Works for every engine: it looks at the shapes of the
 * letters, not at what they say.
 */
export function createOrientationDetector(onDownload?: (name: string) => void) {
    let worker: Promise<Tesseract.Worker | null> | null = null;
    const start = async () => {
        try {
            await ensureLanguages([ORIENTATION_DATA], () => onDownload?.(ORIENTATION_DATA));
            // Only the engine from before neural networks can tell the orientation. It
            // warns that the picture does not say how fine it is, which does no harm.
            return await startWorker(ORIENTATION_DATA, LEGACY_ENGINE, { legacyCore: true, legacyLang: true });
        } catch (e) {
            // Pages then stay as they are, which is right for nearly all of them.
            console.warn('The orientation of pages cannot be detected.', e);
            return null;
        }
    };
    return {
        async detect(image: HTMLCanvasElement): Promise<OrientationGuess | null> {
            worker ??= start();
            const result = await (await worker)?.detect(image);
            return result ? toOrientationGuess(result.data) : null;
        },
        dispose() {
            // Not awaited: a worker that is still starting may never finish.
            worker?.then(started => started?.terminate()).catch(() => {});
        },
    };
}

/** Starts Tesseract with the languages. Downloads those that are not stored on the device. */
export async function createTesseractEngine({ languages, pageCount, resolution, onDownload, tuning = {} }: EngineOptions): Promise<OcrEngine> {
    await ensureLanguages(languages, code => onDownload?.(code));

    const scheduler = Tesseract.createScheduler();
    const count = workerCount(pageCount);
    const orientation = createOrientationDetector(onDownload);
    let isDisposed = false;

    const dispose = async () => {
        if (isDisposed) return;
        isDisposed = true;
        orientation.dispose();
        await scheduler.terminate();
    };

    const started = await Promise.allSettled(Array.from({ length: count }, async () => {
        const worker = await startWorker(languages.join('+'), LSTM_ENGINE);
        scheduler.addWorker(worker);
        // Pictures from a canvas do not say how large a page they show. And the text of
        // a line is to have spaces only where the page has them: see toWords.
        await worker.setParameters({
            user_defined_dpi: String(resolution),
            preserve_interword_spaces: '1',
            tessedit_pageseg_mode: String(tuning.pageMode ?? PAGE_MODE) as Tesseract.PSM,
        });
    }));
    const failed = started.find((start): start is PromiseRejectedResult => start.status === 'rejected');
    if (failed) {
        await dispose();
        throw failed.reason;
    }

    return {
        id: 'tesseract',
        concurrency: count,
        async recognize(image) {
            const { data } = await scheduler.addJob('recognize', image, {}, { blocks: true });
            return { lines: toLines(data.blocks) };
        },
        detectOrientation: image => orientation.detect(image),
        dispose,
    };
}
