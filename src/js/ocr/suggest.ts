import { tesseractLanguages } from '../config/tesseract-languages.js';
import { getStoredLanguages } from '../utils/ocr-languages.js';
import { hasCommonWords, identifyLanguage } from './common-words.js';
import { createOrientationDetector, createTesseractEngine } from './engines/tesseract.js';
import { abortError, checkAborted, openPdf } from './pipeline.js';
import { release, shrink, turn } from './preprocess.js';
import { renderPage } from './render.js';
import { readableWords } from './text.js';
import type { OcrEngine } from './types.js';

/**
 * Finds out which languages a scan is in, so that they can be suggested to someone who
 * chose others, or none. A suggestion is all it is: the languages that someone chose
 * are never changed here.
 *
 * Tesseract tells the writing system of a page from the shapes of its letters. Where
 * several languages of this app use that writing system, a part of the text is read,
 * and its common words tell the language: see common-words.ts.
 */

/** A writing system, as Tesseract names it, and the languages of this app that are written in it. */
interface WritingSystem {
    /** As it is named to someone, after "the" and before "alphabet" or "script". */
    name: string;
    languages: string[];
    /** The language that nearly every text in it is in, when its common words do not tell. */
    usual?: string;
    /** The language with which a part of a page is read, when no language of the writing system is chosen or on the device. */
    reader?: string;
}

const LATIN: WritingSystem = {
    name: 'Latin alphabet',
    languages: [
        'eng', 'afr', 'aze', 'bos', 'cat', 'ceb', 'ces', 'cym', 'dan', 'deu', 'enm', 'epo', 'est', 'eus', 'fil', 'fin', 'fra', 'frk', 'frm',
        'gle', 'glg', 'hat', 'hrv', 'hun', 'ind', 'isl', 'ita', 'ita_old', 'jav', 'kmr', 'lat', 'lav', 'lit', 'mlt', 'msa', 'nld', 'nor',
        'pol', 'por', 'ron', 'slk', 'slv', 'spa', 'spa_old', 'sqi', 'srp_latn', 'swa', 'swe', 'tur', 'uzb', 'vie',
    ],
    reader: 'eng',
};

const WRITING_SYSTEMS: Record<string, WritingSystem> = {
    Latin: LATIN,
    // Tesseract takes some bold and old typefaces for it. Text in it is told by its words, as other text in Latin letters.
    Fraktur: LATIN,
    Cyrillic: {
        name: 'Cyrillic alphabet',
        languages: ['rus', 'ukr', 'bel', 'bul', 'srp', 'mkd', 'kaz', 'kir', 'tgk', 'uzb_cyrl', 'aze_cyrl'],
        reader: 'rus',
    },
    Arabic: { name: 'Arabic alphabet', languages: ['ara', 'fas', 'urd', 'uig', 'pus'], reader: 'ara' },
    Devanagari: { name: 'Devanagari script', languages: ['hin', 'mar', 'nep', 'san'], reader: 'hin' },
    Greek: { name: 'Greek alphabet', languages: ['ell', 'grc'], usual: 'ell' },
    Hebrew: { name: 'Hebrew alphabet', languages: ['heb', 'yid'], usual: 'heb' },
    // Which of the two forms of the characters a text has, their shapes do not tell.
    Han: { name: 'Chinese script', languages: ['chi_sim', 'chi_tra'] },
    Japanese: { name: 'Japanese script', languages: ['jpn'] },
    Korean: { name: 'Korean script', languages: ['kor'] },
    Hangul: { name: 'Korean script', languages: ['kor'] },
    Thai: { name: 'Thai script', languages: ['tha'] },
    Bengali: { name: 'Bengali script', languages: ['ben', 'asm'], usual: 'ben' },
    Gurmukhi: { name: 'Gurmukhi script', languages: ['pan'] },
    Gujarati: { name: 'Gujarati script', languages: ['guj'] },
    Oriya: { name: 'Oriya script', languages: ['ori'] },
    Tamil: { name: 'Tamil script', languages: ['tam'] },
    Telugu: { name: 'Telugu script', languages: ['tel'] },
    Kannada: { name: 'Kannada script', languages: ['kan'] },
    Malayalam: { name: 'Malayalam script', languages: ['mal'] },
    Sinhala: { name: 'Sinhala script', languages: ['sin'] },
    Khmer: { name: 'Khmer script', languages: ['khm'] },
    Lao: { name: 'Lao script', languages: ['lao'] },
    Myanmar: { name: 'Burmese script', languages: ['mya'] },
    Tibetan: { name: 'Tibetan script', languages: ['bod', 'dzo'], usual: 'bod' },
    Georgian: { name: 'Georgian alphabet', languages: ['kat', 'kat_old'], usual: 'kat' },
    Ethiopic: { name: 'Ethiopic script', languages: ['amh', 'tir'], usual: 'amh' },
    Syriac: { name: 'Syriac alphabet', languages: ['syr'] },
    Cherokee: { name: 'Cherokee script', languages: ['chr'] },
    Canadian_Aboriginal: { name: 'Inuktitut script', languages: ['iku'] },
};

/** No more pages than this are looked at. Each takes a second or two. */
const MOST_PAGES = 3;
/** No more writing systems than this are told of a document. */
const MOST_SCRIPTS = 2;
/** Longest side of the pictures that are looked at, in pixels. Enough to read the words of a page with ordinary print. */
const PICTURE_SIZE = 2000;
/** Pixels per inch of such a picture of a page of the usual size. */
const PICTURE_RESOLUTION = 170;
/**
 * Tesseract has to find the writing system this much likelier than the next one.
 * Lower, and pages in the Latin alphabet with few words are taken for other alphabets.
 */
const MIN_SCRIPT_CONFIDENCE = 1;

/** A writing system that was found on the pages. */
export interface FoundScript {
    name: string;
    /** The languages of this build that are written in it. */
    languages: string[];
    /** The language that its text is in, when that could be told. */
    language: string | null;
}

export interface Suggestion {
    scripts: FoundScript[];
}

export interface SuggestHooks {
    signal?: AbortSignal;
    /** The languages that are chosen now. One of them reads the page, when it is in the writing system. */
    selected?: string[];
    /** In place of the engines of this app. */
    createDetector?: typeof createOrientationDetector;
    createReader?: (language: string) => Promise<OcrEngine>;
}

/** The pages that are looked at: the first, the last, and evenly between them. */
export function samplePages(pages: number[], most = MOST_PAGES) {
    if (pages.length <= most) return [...pages];
    return Array.from({ length: most }, (_, index) => pages[Math.round((index * (pages.length - 1)) / (most - 1))]);
}

/** The writing system that Tesseract found, with the languages that this build has for it. */
export function toWritingSystem(script: string | null, confidence: number): WritingSystem | null {
    const system = script && confidence >= MIN_SCRIPT_CONFIDENCE ? WRITING_SYSTEMS[script] : null;
    const languages = system?.languages.filter(code => code in tesseractLanguages) ?? [];
    return languages.length ? { ...system, languages } : null;
}

/**
 * The language with which a page in a writing system is read to find its language:
 * one that someone chose, else one that is on the device, else the usual one, which
 * is then downloaded. Nothing when common words would not tell the language.
 */
export function chooseReader({ languages, reader }: WritingSystem, selected: string[], stored: string[]) {
    if (languages.filter(hasCommonWords).length < 2) return null;
    const known = [...selected, ...stored].find(code => languages.includes(code));
    return known ?? (languages.includes(reader) ? reader : null);
}

/**
 * Looks at up to three of the pages, and tells the writing systems that they are in
 * and, where it can, their languages. Nothing when the pages do not tell.
 * @param pages The pages that will be recognized, counted from 0.
 */
export async function suggestLanguages(bytes: Uint8Array | ArrayBuffer, pages: number[], hooks: SuggestHooks = {}): Promise<Suggestion | null> {
    const { signal, selected = [] } = hooks;
    checkAborted(signal);
    const detector = (hooks.createDetector ?? createOrientationDetector)();
    const readers: Promise<OcrEngine>[] = [];
    /** Of each writing system, a page that is in it, upright. */
    const pictures = new Map<WritingSystem, HTMLCanvasElement>();
    let pdf: Awaited<ReturnType<typeof openPdf>> | undefined;

    const work = async (): Promise<Suggestion | null> => {
        pdf = await openPdf(bytes);
        for (const pageIndex of samplePages(pages)) {
            checkAborted(signal);
            const page = await pdf.getPage(pageIndex + 1);
            const { canvas } = await renderPage(page, 'fast');
            page.cleanup();
            const picture = shrink(canvas, PICTURE_SIZE);
            if (picture !== canvas) release(canvas);
            const guess = await detector.detect(picture);
            const system = guess && toWritingSystem(guess.script, guess.scriptConfidence);
            const known = system && [...pictures.keys()].find(({ name }) => name === system.name);
            if (!system || known || pictures.size >= MOST_SCRIPTS) {
                release(picture);
                continue;
            }
            if (guess.degrees) {
                pictures.set(system, turn(picture, guess.degrees).canvas);
                release(picture);
            } else {
                pictures.set(system, picture);
            }
        }

        const stored = await getStoredLanguages();
        const scripts: FoundScript[] = [];
        for (const [system, picture] of pictures) {
            checkAborted(signal);
            const { name, languages, usual } = system;
            let language = languages.length === 1 ? languages[0] : null;
            const reader = language ? null : chooseReader(system, selected, stored);
            if (reader) {
                const starting = hooks.createReader?.(reader)
                    ?? createTesseractEngine({ languages: [reader], pageCount: 1, resolution: PICTURE_RESOLUTION });
                readers.push(starting);
                const engine = await starting;
                checkAborted(signal);
                const { lines } = await engine.recognize(picture);
                const text = lines.map(line => readableWords(line).map(word => word.text).join(' ')).join('\n');
                language = identifyLanguage(text, languages);
                await engine.dispose();
            }
            scripts.push({ name, languages, language: language ?? (languages.includes(usual) ? usual : null) });
        }
        return scripts.length ? { scripts } : null;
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
        detector.dispose();
        readers.forEach(starting => starting.then(engine => engine.dispose()).catch(() => {}));
        pictures.forEach(release);
        pdf?.destroy().catch(() => {});
    }
}
