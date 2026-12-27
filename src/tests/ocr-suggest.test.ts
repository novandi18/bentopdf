import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument } from 'pdf-lib';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { chooseReader, samplePages, suggestLanguages, toWritingSystem } from '@/js/ocr/suggest';
import type { SuggestHooks } from '@/js/ocr/suggest';
import type { OcrEngine, OcrLine, OrientationGuess } from '@/js/ocr/types';
import { getStoredLanguages } from '@/js/utils/ocr-languages';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
vi.mock('@/js/utils/ocr-languages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/js/utils/ocr-languages')>()),
  getStoredLanguages: vi.fn(async () => []),
}));
// Without a real worker, pdf.js runs this code on the main thread.
(globalThis as any).pdfjsWorker = pdfjsWorker;

// -------------------- HELPERS --------------------
/** A PDF of scans: each page a picture, which is taller than wide. */
async function pdf(pageCount = 1) {
  const doc = await PDFDocument.create();
  const canvas = createCanvas(4, 4);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, 4, 4);
  const picture = await doc.embedPng(new Uint8Array(canvas.toBuffer('image/png')));
  for (let index = 0; index < pageCount; index++) doc.addPage([360, 720]).drawImage(picture, { x: 0, y: 0, width: 360, height: 720 });
  return new Uint8Array(await doc.save());
}

const guess = (script: string, scriptConfidence = 5, degrees: OrientationGuess['degrees'] = 0): OrientationGuess => ({ degrees, script, scriptConfidence });

/** What the engine reads on a picture: one line of the words. */
function line(text: string): OcrLine {
  const words = text.split(' ').map((word, index) => ({ text: word, confidence: 90, box: { x0: index * 60, y0: 0, x1: index * 60 + 50, y1: 20 } }));
  return { words, box: { x0: 0, y0: 0, x1: words.length * 60, y1: 20 }, baseline: { x0: 0, y0: 16, x1: words.length * 60, y1: 16 }, ascent: 14, paragraph: 0 };
}

const GERMAN = 'Die Sitzung wurde von dem Vorsitzenden eröffnet und das Protokoll der letzten Sitzung wurde verlesen und nicht geändert';
const RUSSIAN = 'Собрание открыл председатель и был зачитан протокол прошлого собрания который не был изменен но только для членов';

/** The engines that are used to look at the pages, with what they are to find on each picture, in turn. */
function fakes(guesses: (OrientationGuess | null)[], texts: Record<string, string> = {}) {
  const sizes: [number, number][] = [];
  const detector = {
    detect: vi.fn(async (canvas: HTMLCanvasElement) => {
      sizes.push([canvas.width, canvas.height]);
      return guesses.shift() ?? null;
    }),
    dispose: vi.fn(),
  };
  const readers: (OcrEngine & { language: string; pictures: [number, number][] })[] = [];
  const createReader = vi.fn(async (language: string) => {
    const reader = {
      id: 'tesseract' as const,
      concurrency: 1,
      language,
      pictures: [] as [number, number][],
      recognize: vi.fn(async (canvas: HTMLCanvasElement) => {
        reader.pictures.push([canvas.width, canvas.height]);
        return { lines: [line(texts[language] ?? '')] };
      }),
      detectOrientation: vi.fn(async () => null),
      dispose: vi.fn(async () => {}),
    };
    readers.push(reader);
    return reader;
  });
  const hooks: SuggestHooks = { createDetector: () => detector, createReader };
  return { hooks, detector, createReader, readers, sizes };
}

// -------------------- TESTS --------------------
describe('The languages that a scan looks like', () => {
  beforeAll(() => {
    // The code makes its canvases as a page does. Here, they have to be ones that can draw.
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => (tag === 'canvas' ? createCanvas(1, 1) as any : createElement(tag)));
  });
  afterAll(() => vi.restoreAllMocks());
  beforeEach(() => vi.mocked(getStoredLanguages).mockResolvedValue([]));

  it('should look at the first and the last page, and evenly between them', () => {
    expect(samplePages([4])).toEqual([4]);
    expect(samplePages([0, 1, 2])).toEqual([0, 1, 2]);
    expect(samplePages([0, 1, 2, 3, 4, 5, 6])).toEqual([0, 3, 6]);
    expect(samplePages([2, 3, 5, 8, 13, 21, 34, 55, 89, 144])).toEqual([2, 21, 144]);
    expect(samplePages([])).toEqual([]);
  });

  it('should know the languages of a writing system that Tesseract is sure of', () => {
    expect(toWritingSystem('Cyrillic', 4)).toMatchObject({ name: 'Cyrillic alphabet', languages: expect.arrayContaining(['rus', 'ukr']), reader: 'rus' });
    expect(toWritingSystem('Japanese', 4)).toMatchObject({ languages: ['jpn'] });
    // Text in old typefaces is told by its words, as other text in Latin letters.
    expect(toWritingSystem('Fraktur', 4).name).toBe('Latin alphabet');
    // A guess, a writing system that the app has no language for, and no writing system at all.
    expect(toWritingSystem('Cyrillic', 0.4)).toBeNull();
    expect(toWritingSystem('Armenian', 9)).toBeNull();
    expect(toWritingSystem(null, 9)).toBeNull();
  });

  it('should read a page with a language that is chosen or on the device, before it downloads one', () => {
    const latin = toWritingSystem('Latin', 4);
    expect(chooseReader(latin, [], [])).toBe('eng');
    expect(chooseReader(latin, ['rus', 'ind'], ['deu'])).toBe('ind');
    expect(chooseReader(latin, ['rus'], ['ara', 'deu'])).toBe('deu');
    expect(chooseReader(toWritingSystem('Cyrillic', 4), ['eng'], [])).toBe('rus');
    // Its words would not tell which of its languages a text is in.
    expect(chooseReader(toWritingSystem('Han', 4), [], [])).toBeNull();
    expect(chooseReader(toWritingSystem('Greek', 4), [], [])).toBeNull();
  });

  it('should tell the language of a page by its words, read with a language of its alphabet', async () => {
    const { hooks, detector, createReader, readers, sizes } = fakes([guess('Latin')], { eng: GERMAN });
    const found = await suggestLanguages(await pdf(), [0], hooks);

    expect(found).toEqual({ scripts: [{ name: 'Latin alphabet', languages: expect.arrayContaining(['eng', 'deu', 'ind']), language: 'deu' }] });
    expect(createReader).toHaveBeenCalledWith('eng');
    // A picture of the page at 200 pixels per inch, made small enough to be quick.
    expect(sizes).toEqual([[1000, 2000]]);
    expect(readers[0].pictures).toEqual([[1000, 2000]]);
    expect(readers[0].dispose).toHaveBeenCalled();
    expect(detector.dispose).toHaveBeenCalledTimes(1);
  });

  it('should read the page with a language that someone chose', async () => {
    const { hooks, createReader } = fakes([guess('Latin')], { ind: GERMAN });
    const found = await suggestLanguages(await pdf(), [0], { ...hooks, selected: ['rus', 'ind'] });
    expect(createReader).toHaveBeenCalledWith('ind');
    expect(found.scripts[0].language).toBe('deu');
  });

  it('should read the page upright', async () => {
    const { hooks, readers } = fakes([guess('Latin', 5, 90)], { eng: GERMAN });
    await suggestLanguages(await pdf(), [0], hooks);
    expect(readers[0].pictures).toEqual([[2000, 1000]]);
  });

  it('should tell the writing system when the words do not tell the language', async () => {
    const { hooks } = fakes([guess('Latin')], { eng: 'Blake 48250 Quist 39104 Jonathan 9146 Evelyn 2360 Room 204 Thursday June March Hospital' });
    expect(await suggestLanguages(await pdf(), [0], hooks)).toMatchObject({ scripts: [{ name: 'Latin alphabet', language: null }] });
  });

  it('should tell the language of a writing system that has one, without reading the page', async () => {
    const { hooks, createReader } = fakes([guess('Thai'), guess('Greek')]);
    const found = await suggestLanguages(await pdf(2), [0, 1], hooks);
    expect(found.scripts).toEqual([
      { name: 'Thai script', languages: ['tha'], language: 'tha' },
      // Nearly all Greek text is in the Greek of today.
      { name: 'Greek alphabet', languages: ['ell', 'grc'], language: 'ell' },
    ]);
    expect(createReader).not.toHaveBeenCalled();
  });

  it('should not tell which Chinese a page is in', async () => {
    const { hooks, createReader } = fakes([guess('Han')]);
    expect((await suggestLanguages(await pdf(), [0], hooks)).scripts).toEqual([{ name: 'Chinese script', languages: ['chi_sim', 'chi_tra'], language: null }]);
    expect(createReader).not.toHaveBeenCalled();
  });

  it('should look at three pages at most, and tell each writing system once', async () => {
    const { hooks, detector, createReader } = fakes([guess('Latin'), guess('Cyrillic'), guess('Latin')], { eng: GERMAN, rus: RUSSIAN });
    const found = await suggestLanguages(await pdf(7), [0, 1, 2, 3, 4, 5, 6], hooks);

    expect(detector.detect).toHaveBeenCalledTimes(3);
    expect(found.scripts.map(({ name, language }) => [name, language])).toEqual([['Latin alphabet', 'deu'], ['Cyrillic alphabet', 'rus']]);
    expect(createReader.mock.calls).toEqual([['eng'], ['rus']]);
  });

  it('should tell nothing of pages of which Tesseract cannot tell the writing system', async () => {
    const { hooks, createReader } = fakes([null, guess('Cyrillic', 0.3)]);
    expect(await suggestLanguages(await pdf(2), [0, 1], hooks)).toBeNull();
    expect(createReader).not.toHaveBeenCalled();
    expect(await suggestLanguages(await pdf(), [], fakes([]).hooks)).toBeNull();
  });

  it('should stop at once when it is told to, and let go of its engines', async () => {
    const controller = new AbortController();
    const { hooks, detector, readers } = fakes([guess('Latin')], { eng: GERMAN });
    let release: () => void;
    const createReader = vi.fn(async (language: string) => {
      const reader = await hooks.createReader(language);
      reader.recognize = vi.fn(() => new Promise<{ lines: OcrLine[] }>((resolve) => { release = () => resolve({ lines: [] }); }));
      return reader;
    });
    const looking = suggestLanguages(await pdf(), [0], { ...hooks, createReader, signal: controller.signal });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    controller.abort();

    await expect(looking).rejects.toMatchObject({ name: 'AbortError' });
    expect(detector.dispose).toHaveBeenCalled();
    await vi.waitFor(() => expect(readers[0].dispose).toHaveBeenCalled());
    release();

    const stopped = new AbortController();
    stopped.abort();
    await expect(suggestLanguages(await pdf(), [0], { ...hooks, signal: stopped.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('should fail when the engine that reads the page cannot start', async () => {
    const { hooks, detector } = fakes([guess('Latin')]);
    const createReader = vi.fn(async () => {
      throw new Error('offline');
    });
    await expect(suggestLanguages(await pdf(), [0], { ...hooks, createReader })).rejects.toThrow('offline');
    expect(detector.dispose).toHaveBeenCalled();
  });
});
