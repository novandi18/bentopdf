import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { degrees, PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { forget } from '@/js/ocr/checkpoint';
import { applyToPoint } from '@/js/ocr/geometry';
import { enhance } from '@/js/ocr/enhance';
import { isAbortError, recognizeDocument, recognizeImage } from '@/js/ocr/pipeline';
import type { Progress, RecognizeOptions } from '@/js/ocr/pipeline';
import type { EngineOptions, OcrEngine, OcrLine, OcrPage, OrientationGuess } from '@/js/ocr/types';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
// The real one, watched: what it does to a picture is tried in ocr-enhance.test.ts.
vi.mock('@/js/ocr/enhance', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/js/ocr/enhance')>();
  return { ...real, enhance: vi.fn(real.enhance) };
});
// What the browser keeps of pages that were read, in the place of its store.
const kept = vi.hoisted(() => new Map<string, unknown>());
vi.mock('idb-keyval', () => ({
  createStore: () => 'the store',
  get: async (key: string) => kept.get(key),
  getMany: async (keys: string[]) => keys.map(key => kept.get(key)),
  setMany: async (entries: [string, unknown][]) => entries.forEach(([key, value]) => kept.set(key, value)),
  delMany: async (keys: string[]) => keys.forEach(key => kept.delete(key)),
  keys: async () => [...kept.keys()],
}));
// Without a real worker, pdf.js runs this code on the main thread.
(globalThis as any).pdfjsWorker = pdfjsWorker;

// -------------------- HELPERS --------------------
const WIDTH = 360;
const HEIGHT = 720;
// "fast" is 200 pixels per inch, and a page is measured in 72 points per inch.
const SCALE = 200 / 72;
const OPTIONS: RecognizeOptions = { pages: [0], languages: ['eng'], engine: 'tesseract', quality: 'fast', autoRotate: false, deskew: false };

/** A PDF of scans. A dark page stands for one that the engine cannot read. Each page of `shades` looks a little different. */
async function pdf(pageCount = 1, { dark = [] as number[], turned = 0, shades = false } = {}) {
  const doc = await PDFDocument.create();
  for (let index = 0; index < pageCount; index++) {
    const canvas = createCanvas(4, 4);
    const context = canvas.getContext('2d');
    context.fillStyle = dark.includes(index) ? '#000000' : shades ? `rgb(${255 - index * 8}, 255, 255)` : '#ffffff';
    context.fillRect(0, 0, 4, 4);
    const page = doc.addPage([WIDTH, HEIGHT]);
    page.drawImage(await doc.embedPng(new Uint8Array(canvas.toBuffer('image/png'))), { x: 0, y: 0, width: WIDTH, height: HEIGHT });
    page.setRotation(degrees(turned));
  }
  return new Uint8Array(await doc.save());
}

const isDark = (canvas: any) => canvas.getContext('2d').getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data[0] < 128;

const LINE: OcrLine = {
  words: [{ text: 'Found', confidence: 90, box: { x0: 10, y0: 10, x1: 110, y1: 40 } }],
  box: { x0: 10, y0: 10, x1: 110, y1: 40 },
  baseline: { x0: 10, y0: 34, x1: 110, y1: 34 },
  ascent: 24,
  paragraph: 0,
};

interface FakeEngine extends OcrEngine {
  sizes: [number, number][];
  options: EngineOptions;
  /** The most pictures that it worked on at the same time. */
  busiest: number;
}

/** An engine that finds the same line on every page, and cannot read dark pages. */
function fakeEngine(more: Partial<OcrEngine> & { orientation?: OrientationGuess | null; wait?: Promise<void> } = {}) {
  let busy = 0;
  const engine: FakeEngine = {
    id: 'tesseract',
    concurrency: 1,
    sizes: [],
    options: null,
    busiest: 0,
    recognize: vi.fn(async (canvas: HTMLCanvasElement) => {
      engine.sizes.push([canvas.width, canvas.height]);
      const cannotRead = isDark(canvas);
      engine.busiest = Math.max(engine.busiest, ++busy);
      await (more.wait ?? new Promise((resolve) => setTimeout(resolve)));
      busy--;
      if (cannotRead) throw new Error('unreadable');
      return { lines: [LINE] };
    }),
    detectOrientation: vi.fn(async () => more.orientation ?? null),
    dispose: vi.fn(async () => {}),
    ...more,
  };
  const createEngine = vi.fn(async (options: EngineOptions) => {
    engine.options = options;
    return engine;
  });
  return { engine, createEngine };
}

/** A line of words of five letters, in a picture of the page at 200 pixels per inch. */
function lineAt(texts: string[], x: number, y: number, paragraph = 0): OcrLine {
  const words = texts.map((text, index) => ({ text, confidence: 90, box: { x0: x + index * 60, y0: y, x1: x + index * 60 + 50, y1: y + 20 } }));
  const box = { x0: x, y0: y, x1: words.at(-1).box.x1, y1: y + 20 };
  return { words, box, baseline: { x0: box.x0, y0: y + 16, x1: box.x1, y1: y + 16 }, ascent: 14, paragraph };
}

const WORDS = ['alpha', 'gamma', 'delta', 'theta', 'kappa'];
/** Two columns of text, as an engine gives them that reads a page from the top down: row by row. */
const COLUMNS = [0, 1, 2, 3].flatMap((row) => [lineAt(WORDS, 60, 100 + row * 30, row), lineAt(WORDS.slice().reverse(), 560, 100 + row * 30, row)]);
/** A table of three rows, each row given as one line. */
const TABLE = [['Item', 'Price'], ['Paper', '12.50'], ['Ink', '8.00']].map(([name, price], row) => {
  const [first] = lineAt([name], 30, 20 + row * 30).words;
  const [second] = lineAt([price], 200, 20 + row * 30).words;
  return { ...lineAt([name], 30, 20 + row * 30), words: [first, second], box: { ...first.box, x1: second.box.x1 } };
});

// -------------------- TESTS --------------------
describe('Recognizing the pages of a document', () => {
  beforeAll(() => {
    // The code makes its canvases as a page does. Here, they have to be ones that can draw.
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => (tag === 'canvas' ? createCanvas(1, 1) as any : createElement(tag)));
  });
  afterAll(() => vi.restoreAllMocks());
  beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));

  it('should give the engine a picture of the page, and keep track of where the picture is on the page', async () => {
    const { engine, createEngine } = fakeEngine();
    const result = await recognizeDocument(await pdf(), OPTIONS, { createEngine });

    expect(engine.options).toMatchObject({ languages: ['eng'], pageCount: 1, resolution: 200 });
    expect(engine.sizes).toEqual([[Math.round(WIDTH * SCALE), Math.round(HEIGHT * SCALE)]]);
    expect(result).toMatchObject({ engine: 'tesseract', languages: ['eng'], failed: [] });
    const [page] = result.pages;
    expect(page).toMatchObject({
      pageIndex: 0, width: 1000, height: 2000, lines: [LINE], orientation: 0, skew: 0, view: [0, 0, WIDTH, HEIGHT], rotation: 0,
    });
    // The top left of the picture is the top left of the page, where y is the height.
    expect(applyToPoint(page.imageToPdf, { x: 0, y: 0 })).toEqual({ x: 0, y: HEIGHT });
    const corner = applyToPoint(page.imageToPdf, { x: 1000, y: 2000 });
    expect(corner.x).toBeCloseTo(WIDTH);
    expect(corner.y).toBeCloseTo(0);
    expect(engine.detectOrientation).not.toHaveBeenCalled();
    expect(engine.dispose).toHaveBeenCalledTimes(1);
  });

  it('should render a page as it is shown, also when it is turned', async () => {
    const { engine, createEngine } = fakeEngine();
    const result = await recognizeDocument(await pdf(1, { turned: 90 }), OPTIONS, { createEngine });
    expect(engine.sizes).toEqual([[2000, 1000]]);
    expect(result.pages[0].rotation).toBe(90);
    // Turned clockwise, the top left of the picture shows the bottom left of the page.
    const corner = applyToPoint(result.pages[0].imageToPdf, { x: 0, y: 0 });
    expect(corner.x).toBeCloseTo(0);
    expect(corner.y).toBeCloseTo(0);
  });

  it('should report what it is doing', async () => {
    const { createEngine } = fakeEngine();
    const seen: Progress[] = [];
    createEngine.mockImplementationOnce(async (options) => {
      options.onDownload('ind');
      return fakeEngine().engine;
    });
    await recognizeDocument(await pdf(2), { ...OPTIONS, pages: [0, 1] }, { createEngine, onProgress: (progress) => seen.push(progress) });

    expect(seen.map(({ stage }) => stage)).toEqual(['start', 'download', 'recognize', 'recognize', 'recognize']);
    expect(seen[1]).toEqual({ stage: 'download', name: 'ind' });
    expect(seen[2]).toEqual({ stage: 'recognize', done: 0, total: 2, secondsLeft: null });
    expect(seen[3]).toMatchObject({ done: 1, total: 2, secondsLeft: expect.any(Number) });
    expect(seen[4]).toMatchObject({ done: 2, total: 2, secondsLeft: 0 });
  });

  it('should work on as many pages at once as the engine can, and give them in the order of the document', async () => {
    const { engine, createEngine } = fakeEngine({ concurrency: 3 });
    const result = await recognizeDocument(await pdf(5), { ...OPTIONS, pages: [4, 0, 2, 3] }, { createEngine });
    expect(engine.busiest).toBe(3);
    expect(result.pages.map(({ pageIndex }) => pageIndex)).toEqual([0, 2, 3, 4]);
    expect(engine.options.pageCount).toBe(4);
  });

  it('should go on when one page cannot be read', async () => {
    const { createEngine } = fakeEngine();
    const result = await recognizeDocument(await pdf(3, { dark: [1] }), { ...OPTIONS, pages: [0, 1, 2] }, { createEngine });
    expect(result.pages.map(({ pageIndex }) => pageIndex)).toEqual([0, 2]);
    expect(result.failed).toEqual([1]);
  });

  it('should fail when no page could be read, and stop the engine', async () => {
    const { engine, createEngine } = fakeEngine();
    await expect(recognizeDocument(await pdf(2, { dark: [0, 1] }), { ...OPTIONS, pages: [0, 1] }, { createEngine })).rejects.toThrow('unreadable');
    expect(engine.dispose).toHaveBeenCalledTimes(1);
  });

  it('should fail when the engine does not start', async () => {
    const createEngine = vi.fn().mockRejectedValue(new Error('no engine'));
    await expect(recognizeDocument(await pdf(), OPTIONS, { createEngine })).rejects.toThrow('no engine');
  });

  describe('as each engine reads best', () => {
    const places = (lines: OcrLine[]) => lines.map((line) => `${line.box.x0 < 500 ? 'left' : 'right'} ${line.box.y0}`);
    const BY_COLUMN = ['left 100', 'left 130', 'left 160', 'left 190', 'right 100', 'right 130', 'right 160', 'right 190'];
    const columns = (id: OcrEngine['id']) => fakeEngine({ id, recognize: vi.fn(async () => ({ lines: COLUMNS })) });

    it('should clean up the picture for the standard engine, and keep its order of the lines', async () => {
      const { createEngine } = columns('tesseract');
      const { pages: [page] } = await recognizeDocument(await pdf(), OPTIONS, { createEngine });
      expect(vi.mocked(enhance).mock.calls.at(-1)[1]).toBe('auto');
      expect(page.lines).toEqual(COLUMNS);
      expect(page.tables).toBeUndefined();
    });

    it('should give the AI engine the picture as it is, and find the columns of the page', async () => {
      const { createEngine } = columns('paddle');
      const { pages: [page] } = await recognizeDocument(await pdf(), { ...OPTIONS, engine: 'paddle' }, { createEngine });
      expect(vi.mocked(enhance).mock.calls.at(-1)[1]).toBe('off');
      expect(places(page.lines)).toEqual(BY_COLUMN);
      expect(page.lines.map((line) => line.block)).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    });

    it('should do what the options say instead', async () => {
      const standard = columns('tesseract');
      const first = await recognizeDocument(await pdf(), { ...OPTIONS, enhance: 'off', layout: 'full' }, { createEngine: standard.createEngine });
      expect(vi.mocked(enhance).mock.calls.at(-1)[1]).toBe('off');
      expect(places(first.pages[0].lines)).toEqual(BY_COLUMN);

      const ai = columns('paddle');
      const second = await recognizeDocument(await pdf(), { ...OPTIONS, engine: 'paddle', enhance: ['level'], layout: 'off' }, { createEngine: ai.createEngine });
      expect(vi.mocked(enhance).mock.calls.at(-1)[1]).toEqual(['level']);
      expect(second.pages[0].lines).toEqual(COLUMNS);
    });

    it('should find the tables of a page for both engines', async () => {
      for (const id of ['tesseract', 'paddle'] as const) {
        const { createEngine } = fakeEngine({ id, recognize: vi.fn(async () => ({ lines: TABLE })) });
        const { pages: [page] } = await recognizeDocument(await pdf(), { ...OPTIONS, engine: id }, { createEngine });
        expect(page.tables).toHaveLength(1);
        expect(page.lines.map((line) => line.cell)).toEqual([0, 1, 2].flatMap((row) => [{ table: 0, row, column: 0 }, { table: 0, row, column: 1 }]));
      }
    });
  });

  it('should not start when it was stopped before', async () => {
    const { createEngine } = fakeEngine();
    const controller = new AbortController();
    controller.abort();
    await expect(recognizeDocument(await pdf(), OPTIONS, { createEngine, signal: controller.signal })).rejects.toSatisfy(isAbortError);
    expect(createEngine).not.toHaveBeenCalled();
  });

  it('should stop at once in the middle of a page, and stop the engine', async () => {
    const controller = new AbortController();
    // A page that takes forever.
    const { engine, createEngine } = fakeEngine({ wait: new Promise(() => {}) });
    const onProgress = vi.fn();
    const work = recognizeDocument(await pdf(2), { ...OPTIONS, pages: [0, 1] }, { createEngine, signal: controller.signal, onProgress });
    await vi.waitFor(() => expect(engine.recognize).toHaveBeenCalled());
    controller.abort();

    await expect(work).rejects.toSatisfy(isAbortError);
    await vi.waitFor(() => expect(engine.dispose).toHaveBeenCalledTimes(1));
    expect(engine.recognize).toHaveBeenCalledTimes(1);
  });

  it('should stop the engine that was still starting when the work was stopped', async () => {
    const controller = new AbortController();
    const { engine } = fakeEngine();
    let start: (engine: OcrEngine) => void;
    const createEngine = vi.fn(() => new Promise<OcrEngine>((resolve) => (start = resolve)));
    const work = recognizeDocument(await pdf(), OPTIONS, { createEngine, signal: controller.signal });
    await vi.waitFor(() => expect(createEngine).toHaveBeenCalled());
    controller.abort();
    await expect(work).rejects.toSatisfy(isAbortError);

    start(engine);
    await vi.waitFor(() => expect(engine.dispose).toHaveBeenCalledTimes(1));
    expect(engine.recognize).not.toHaveBeenCalled();
  });

  describe('with what was read kept on the device', () => {
    const SOME: RecognizeOptions = { ...OPTIONS, pages: [0, 1, 2] };
    beforeEach(() => kept.clear());

    it('should keep nothing unless it is asked to, and nothing of a single page', async () => {
      const { createEngine } = fakeEngine();
      await recognizeDocument(await pdf(3, { shades: true }), SOME, { createEngine });
      await recognizeDocument(await pdf(), OPTIONS, { createEngine, resume: true });
      expect(kept.size).toBe(0);
    });

    it('should not read a page again that it read before with the same settings', async () => {
      const file = await pdf(3, { shades: true });
      const first = fakeEngine();
      const told: OcrPage[] = [];
      const before = await recognizeDocument(file, SOME, { createEngine: first.createEngine, resume: true, onPage: page => told.push(page) });
      expect(first.engine.recognize).toHaveBeenCalledTimes(3);
      expect(told).toEqual(before.pages);
      // Each page, and the time at which it was read.
      expect(kept.size).toBe(6);

      const second = fakeEngine();
      const seen: Progress[] = [];
      const again = await recognizeDocument(file, SOME, { createEngine: second.createEngine, resume: true, onProgress: progress => seen.push(progress) });
      expect(second.engine.recognize).not.toHaveBeenCalled();
      expect(again).toEqual(before);
      // No time can be told for what is left, from pages that took none.
      expect(seen.at(-1)).toEqual({ stage: 'recognize', done: 3, total: 3, secondsLeft: null, resumed: 3 });

      // Another language reads other words on the same picture.
      const third = fakeEngine();
      await recognizeDocument(file, { ...SOME, languages: ['deu'] }, { createEngine: third.createEngine, resume: true });
      expect(third.engine.recognize).toHaveBeenCalledTimes(3);
      expect(kept.size).toBe(12);

      // Whoever has the text in the PDF forgets what was kept of its pages.
      await forget(again.pages);
      expect(kept.size).toBe(6);
    });

    it('should know a page by its picture, wherever it is in the file', async () => {
      const first = fakeEngine();
      await recognizeDocument(await pdf(3, { shades: true }), SOME, { createEngine: first.createEngine, resume: true });

      // The same pictures in a file with a page more in front: as when a page was added.
      const longer = await PDFDocument.load(await pdf(3, { shades: true }));
      longer.insertPage(0, [WIDTH, HEIGHT]);
      const second = fakeEngine();
      const { pages } = await recognizeDocument(new Uint8Array(await longer.save()), { ...OPTIONS, pages: [1, 2, 3] }, { createEngine: second.createEngine, resume: true });
      expect(second.engine.recognize).not.toHaveBeenCalled();
      expect(pages.map(({ pageIndex }) => pageIndex)).toEqual([1, 2, 3]);
    });

    it('should go on after the work was stopped, with the pages that were not read', async () => {
      const file = await pdf(3, { shades: true });
      const controller = new AbortController();
      const first = fakeEngine();
      const told: OcrPage[] = [];
      const work = recognizeDocument(file, SOME, {
        createEngine: first.createEngine,
        signal: controller.signal,
        resume: true,
        // Stopped as soon as the first page is read.
        onPage: (page) => {
          told.push(page);
          controller.abort();
        },
      });
      await expect(work).rejects.toSatisfy(isAbortError);
      expect(told.map(({ pageIndex }) => pageIndex)).toEqual([0]);
      // The page that was told is kept, also when the work was stopped at that moment.
      await vi.waitFor(() => expect(kept.size).toBe(2));

      const second = fakeEngine();
      const seen: Progress[] = [];
      const { pages } = await recognizeDocument(file, SOME, { createEngine: second.createEngine, resume: true, onProgress: progress => seen.push(progress) });
      expect(second.engine.recognize).toHaveBeenCalledTimes(2);
      expect(pages.map(({ pageIndex }) => pageIndex)).toEqual([0, 1, 2]);
      expect(seen.at(-1)).toMatchObject({ done: 3, total: 3, resumed: 1 });
      // The time for what is left is told from the pages that were read now.
      expect(seen.at(-2)).toMatchObject({ done: 2, resumed: 1, secondsLeft: expect.any(Number) });
    });

    it('should not tell or keep a page that got ready after the work was stopped', async () => {
      const controller = new AbortController();
      let finish: () => void;
      const { engine, createEngine } = fakeEngine({ wait: new Promise<void>((resolve) => (finish = resolve)) });
      const onPage = vi.fn();
      const work = recognizeDocument(await pdf(2, { shades: true }), { ...OPTIONS, pages: [0, 1] }, { createEngine, signal: controller.signal, resume: true, onPage });
      await vi.waitFor(() => expect(engine.recognize).toHaveBeenCalled());
      controller.abort();
      await expect(work).rejects.toSatisfy(isAbortError);

      finish();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(onPage).not.toHaveBeenCalled();
      expect(kept.size).toBe(0);
    });
  });

  it('should turn a page that is sideways before it is read', async () => {
    const { engine, createEngine } = fakeEngine({ orientation: { degrees: 90, script: 'Latin', scriptConfidence: 2 } });
    const result = await recognizeDocument(await pdf(), { ...OPTIONS, autoRotate: true }, { createEngine });

    expect(engine.detectOrientation).toHaveBeenCalledTimes(1);
    // The orientation is looked for on a smaller picture, the text on the full one.
    expect(vi.mocked(engine.detectOrientation).mock.calls[0][0]).not.toBe(vi.mocked(engine.recognize).mock.calls[0][0]);
    expect(engine.sizes).toEqual([[2000, 1000]]);
    const [page] = result.pages;
    expect(page).toMatchObject({ orientation: 90, width: 2000, height: 1000 });
    // The top left of the turned picture was the bottom left of the page.
    const corner = applyToPoint(page.imageToPdf, { x: 0, y: 0 });
    expect(corner.x).toBeCloseTo(0);
    expect(corner.y).toBeCloseTo(0);
    const opposite = applyToPoint(page.imageToPdf, { x: 2000, y: 1000 });
    expect(opposite.x).toBeCloseTo(WIDTH);
    expect(opposite.y).toBeCloseTo(HEIGHT);
  });

  it('should leave a page as it is when the engine cannot tell which way up it is', async () => {
    const { engine, createEngine } = fakeEngine({ orientation: null });
    const result = await recognizeDocument(await pdf(), { ...OPTIONS, autoRotate: true, deskew: true }, { createEngine });
    expect(engine.sizes).toEqual([[1000, 2000]]);
    // A page of one shade has no lines to straighten either.
    expect(result.pages[0]).toMatchObject({ orientation: 0, skew: 0 });
  });
});

describe('Recognizing an area that was captured', () => {
  beforeAll(() => {
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => (tag === 'canvas' ? createCanvas(1, 1) as any : createElement(tag)));
    // The picture of the area, as a browser decodes it.
    vi.stubGlobal('createImageBitmap', vi.fn(async () => Object.assign(createCanvas(300, 80), { close: vi.fn() })));
  });
  afterAll(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should put white around the picture, and give the places in the picture itself', async () => {
    const { engine, createEngine } = fakeEngine();
    const seen: Progress[] = [];
    const page = await recognizeImage(new Blob(['picture']), { languages: ['eng', 'ind'], engine: 'tesseract' }, {
      createEngine, onProgress: (progress) => seen.push(progress),
    });

    // What someone draws a box around is read as one block of text.
    expect(engine.options).toMatchObject({ languages: ['eng', 'ind'], pageCount: 1, tuning: { pageMode: 6 } });
    expect(engine.sizes).toEqual([[348, 128]]);
    expect(page).toMatchObject({ pageIndex: 0, width: 348, height: 128, lines: [LINE], orientation: 0, skew: 0 });
    // A word at the edge of the margin is at the edge of the picture.
    expect(applyToPoint(page.imageToPdf, { x: 24, y: 24 })).toEqual({ x: 0, y: 0 });
    expect(seen).toEqual([{ stage: 'start' }]);
    await vi.waitFor(() => expect(engine.dispose).toHaveBeenCalledTimes(1));
  });

  it('should find a table in the picture', async () => {
    const { createEngine } = fakeEngine({ recognize: vi.fn(async () => ({ lines: TABLE })) });
    const page = await recognizeImage(new Blob(['picture']), { languages: ['eng'], engine: 'tesseract' }, { createEngine });
    expect(page.tables).toHaveLength(1);
    expect(page.tables[0]).toMatchObject({ rows: 3, columns: 2 });
    expect(page.lines.map((line) => line.words[0].text)).toEqual(['Item', 'Price', 'Paper', '12.50', 'Ink', '8.00']);
  });

  it('should stop when asked to', async () => {
    const controller = new AbortController();
    const { engine, createEngine } = fakeEngine({ wait: new Promise(() => {}) });
    const work = recognizeImage(new Blob(['picture']), { languages: ['eng'], engine: 'tesseract' }, { createEngine, signal: controller.signal });
    await vi.waitFor(() => expect(engine.recognize).toHaveBeenCalled());
    controller.abort();
    await expect(work).rejects.toSatisfy(isAbortError);
    await vi.waitFor(() => expect(engine.dispose).toHaveBeenCalledTimes(1));
  });
});
