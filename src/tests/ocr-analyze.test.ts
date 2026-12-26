import { describe, it, expect, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, setTextRenderingMode, StandardFonts, TextRenderingMode } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist';
import { OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { classify, readContent } from '@/js/ocr/analyze';
import { applyToPoint, applyToVector, compose, IDENTITY, invert, rotation, toOrientation, transformBox } from '@/js/ocr/geometry';
import { selectPages } from '@/js/ocr/pages';
import { analyzeDocument, isAbortError, ProtectedPdfError } from '@/js/ocr/pipeline';
import { applyTextLayer, MARK } from '@/js/ocr/text-layer';
import type { Matrix, OcrPage, PageInfo, PageKind } from '@/js/ocr/types';

// The build of pdf.js for browsers does not load here. Opening a file can be made to fail.
vi.mock('pdfjs-dist', async () => {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return { ...pdfjs, getDocument: vi.fn(pdfjs.getDocument) };
});
// Without a real worker, pdf.js runs this code on the main thread.
(globalThis as any).pdfjsWorker = pdfjsWorker;

// -------------------- HELPERS --------------------
const WIDTH = 600;
const HEIGHT = 800;
const VIEW = [0, 0, WIDTH, HEIGHT];
const SENTENCE = 'This page has text that can be selected already.';

function picture() {
  const canvas = createCanvas(20, 20);
  const context = canvas.getContext('2d');
  context.fillStyle = '#808080';
  context.fillRect(0, 0, 20, 20);
  return new Uint8Array(canvas.toBuffer('image/png'));
}

type Draw = 'text' | 'scan' | 'half picture' | 'logo' | 'hidden text';

/** A PDF with one page for each list of things to draw on it. */
async function pdf(...pages: Draw[][]) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const image = await doc.embedPng(picture());
  for (const draws of pages) {
    const page = doc.addPage([WIDTH, HEIGHT]);
    for (const draw of draws) {
      if (draw === 'text') page.drawText(SENTENCE, { x: 50, y: 700, size: 12, font });
      if (draw === 'scan') page.drawImage(image, { x: 0, y: 0, width: WIDTH, height: HEIGHT });
      if (draw === 'half picture') page.drawImage(image, { x: 0, y: 0, width: WIDTH, height: HEIGHT * 0.4 });
      if (draw === 'logo') page.drawImage(image, { x: 20, y: 20, width: 60, height: 60 });
      if (draw === 'hidden text') {
        page.pushOperators(setTextRenderingMode(TextRenderingMode.Invisible));
        page.drawText(SENTENCE, { x: 50, y: 400, size: 12, font });
        page.pushOperators(setTextRenderingMode(TextRenderingMode.Fill));
      }
    }
  }
  return new Uint8Array(await doc.save());
}

const info = (pageIndex: number, kind: PageKind, isOwn = false): PageInfo => ({ pageIndex, kind, textLength: 0, imageCoverage: 0, isOwn });
const glyphs = (text: string) => Array.from(text).map((unicode) => ({ unicode }));
const near = (values: number[]) => values.map((value) => Math.round(value * 1e6) / 1e6 + 0);

// -------------------- TESTS --------------------
describe('Places on a page', () => {
  const matrix: Matrix = [2, 0, 0, -2, 10, 100];

  it('should apply one transform after another', () => {
    const both = compose(matrix, [1, 0, 0, 1, 5, 5]);
    expect(applyToPoint(both, { x: 3, y: 4 })).toEqual({ x: 21, y: 97 });
    expect(applyToVector(both, { x: 3, y: 4 })).toEqual({ x: 6, y: -8 });
    expect(compose(matrix, IDENTITY)).toEqual(matrix);
  });

  it('should undo a transform', () => {
    expect(near(compose(matrix, invert(matrix)))).toEqual(IDENTITY);
    expect(applyToPoint(invert(matrix), applyToPoint(matrix, { x: 7, y: 9 }))).toEqual({ x: 7, y: 9 });
  });

  it('should turn a picture by quarter turns without cutting anything off', () => {
    const quarter = rotation(400, 300, 90);
    expect(quarter).toMatchObject({ width: 300, height: 400 });
    // Clockwise: the top left corner gets to the top right.
    expect(applyToPoint(quarter.matrix, { x: 0, y: 0 })).toEqual({ x: 300, y: 0 });
    expect(applyToPoint(quarter.matrix, { x: 400, y: 300 })).toEqual({ x: 0, y: 400 });

    const half = rotation(400, 300, 180);
    expect(half).toMatchObject({ width: 400, height: 300 });
    expect(applyToPoint(half.matrix, { x: 0, y: 0 })).toEqual({ x: 400, y: 300 });
    expect(applyToPoint(rotation(400, 300, 270).matrix, { x: 0, y: 0 })).toEqual({ x: 0, y: 400 });
    expect(applyToPoint(rotation(400, 300, -90).matrix, { x: 0, y: 0 })).toEqual({ x: 0, y: 400 });
  });

  it('should turn a picture a little around its center, at the same size', () => {
    const turned = rotation(400, 300, 2);
    expect(turned).toMatchObject({ width: 400, height: 300 });
    const center = applyToPoint(turned.matrix, { x: 200, y: 150 });
    expect(center.x).toBeCloseTo(200);
    expect(center.y).toBeCloseTo(150);
    // Clockwise on a picture: what is right of the center goes down.
    expect(applyToPoint(turned.matrix, { x: 400, y: 150 }).y).toBeGreaterThan(150);
  });

  it('should give the upright box around a turned box', () => {
    const box = transformBox(rotation(400, 300, 90).matrix, { x0: 0, y0: 0, x1: 100, y1: 50 });
    expect(box).toEqual({ x0: 250, y0: 0, x1: 300, y1: 100 });
  });

  it('should round an angle to quarter turns', () => {
    expect([0, 89, 180, 270, 360, -90, 44].map(toOrientation)).toEqual([0, 90, 180, 270, 0, 270, 0]);
  });
});

describe('Kind of a page', () => {
  const content = { textLength: 0, hiddenLength: 0, ownLength: 0, imageCoverage: 0 };

  it.each<[string, Partial<typeof content>, PageKind]>([
    ['a picture of a page', { imageCoverage: 1 }, 'scanned'],
    ['a scan with a header that was added', { imageCoverage: 0.9, textLength: 30 }, 'scanned'],
    ['a page of text', { textLength: 2000 }, 'text'],
    ['text with a logo', { textLength: 2000, imageCoverage: 0.05 }, 'text'],
    ['text with a large picture', { textLength: 2000, imageCoverage: 0.3 }, 'mixed'],
    ['a large picture with a caption', { textLength: 60, imageCoverage: 0.7 }, 'mixed'],
    ['a picture and a page number', { textLength: 3, imageCoverage: 0.3 }, 'scanned'],
    ['an empty page', {}, 'blank'],
    ['a drawing with a page number', { textLength: 3 }, 'blank'],
    ['a scan with text of this app', { imageCoverage: 1, hiddenLength: 500, ownLength: 500 }, 'recognized'],
    ['a scan with text of another program', { imageCoverage: 1, hiddenLength: 500 }, 'recognized'],
    ['text with a few invisible characters', { textLength: 2000, hiddenLength: 5 }, 'text'],
    ['mostly visible text', { textLength: 2000, hiddenLength: 100 }, 'text'],
  ])('should take %s for what it is', (_, found, kind) => {
    expect(classify({ ...content, ...found })).toBe(kind);
  });

  it('should measure how much of the page pictures cover, also inside saved states and forms', () => {
    const { imageCoverage } = readContent(
      [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore,
        OPS.paintFormXObjectBegin, OPS.transform, OPS.paintInlineImageXObject, OPS.paintFormXObjectEnd,
        // After the form, its place no longer counts: this is far outside the page.
        OPS.save, OPS.transform, OPS.paintImageMaskXObject, OPS.restore],
      [null, [300, 0, 0, 400, 0, 0], ['image'], null,
        [[1, 0, 0, 1, 300, 400]], [300, 0, 0, 400, 0, 0], ['image'], null,
        null, [300, 0, 0, 400, 5000, 5000], ['image'], null],
      VIEW,
    );
    // The bottom left and the top right quarter of the page.
    expect(imageCoverage).toBe(0.5);
  });

  it('should count pictures that overlap only once, and only what is on the page', () => {
    const cover = (matrix: number[]) => [OPS.save, OPS.transform, OPS.paintImageXObject, OPS.restore].map((op) => ({ op, args: op === OPS.transform ? matrix : null }));
    const steps = [...cover([600, 0, 0, 400, 0, 0]), ...cover([600, 0, 0, 400, 0, 200]), ...cover([2000, 0, 0, 100, -500, -50])];
    const { imageCoverage } = readContent(steps.map(({ op }) => op), steps.map(({ args }) => args), VIEW);
    // From the bottom of the page to 600 of its 800 points.
    expect(imageCoverage).toBe(0.75);
  });

  it('should count visible and invisible characters apart, and know those of this app', () => {
    const found = readContent(
      [OPS.showText, OPS.setTextRenderingMode, OPS.showText,
        OPS.beginMarkedContent, OPS.showText, OPS.endMarkedContent,
        OPS.beginMarkedContentProps, OPS.showText, OPS.endMarkedContent,
        OPS.setTextRenderingMode, OPS.showText],
      [[[...glyphs('Hello'), -20, ...glyphs(' you')]], [3], [glyphs('hidden')],
        [MARK], [glyphs('own')], null,
        [{ name: 'Span' }], [glyphs('other')], null,
        [0], [glyphs('seen')]],
      VIEW,
    );
    expect(found).toMatchObject({ textLength: 12, hiddenLength: 14, ownLength: 3 });
  });
});

describe('Analysis of a document', () => {
  it('should tell scans from pages with text', async () => {
    const infos = await analyzeDocument(await pdf(['scan'], ['text'], ['text', 'half picture'], [], ['text', 'logo'], ['scan', 'hidden text']));
    expect(infos.map(({ kind }) => kind)).toEqual(['scanned', 'text', 'mixed', 'blank', 'text', 'recognized']);
    expect(infos.map(({ pageIndex }) => pageIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(infos[0]).toEqual({ pageIndex: 0, kind: 'scanned', textLength: 0, imageCoverage: 1, isOwn: false });
    expect(infos[1].textLength).toBe(SENTENCE.replace(/ /g, '').length);
    expect(infos[2].imageCoverage).toBeCloseTo(0.4);
    // Text that another program added is not ours to replace.
    expect(infos[5].isOwn).toBe(false);
  });

  it('should know the pages that this app recognized before', async () => {
    const word = { text: 'Recognized', confidence: 90, box: { x0: 100, y0: 100, x1: 500, y1: 150 } };
    const page: OcrPage = {
      pageIndex: 0, width: 2 * WIDTH, height: 2 * HEIGHT, imageToPdf: [0.5, 0, 0, -0.5, 0, HEIGHT], orientation: 0, skew: 0,
      lines: [{ words: [word], box: word.box, baseline: { x0: 100, y0: 140, x1: 500, y1: 140 }, ascent: 40, paragraph: 0 }],
    };
    const recognized = { engine: 'tesseract' as const, languages: ['eng'], pages: [page], failed: [] as number[] };
    const { bytes } = await applyTextLayer(await pdf(['scan'], ['scan']), recognized, { fixOrientation: true });
    expect(await analyzeDocument(bytes)).toMatchObject([{ kind: 'recognized', isOwn: true }, { kind: 'scanned', isOwn: false }]);
  });

  it('should report how far it is, and stop when asked to', async () => {
    const bytes = await pdf(['scan'], ['text'], ['scan']);
    const onProgress = vi.fn();
    await analyzeDocument(bytes, { onProgress });
    expect(onProgress.mock.calls).toEqual([[1, 3], [2, 3], [3, 3]]);

    const controller = new AbortController();
    const stopped = analyzeDocument(bytes, { signal: controller.signal, onProgress: () => controller.abort() });
    await expect(stopped).rejects.toSatisfy(isAbortError);
  });

  it('should say that a PDF is protected, which is not a failure of the engine', async () => {
    // What pdf.js reports for a PDF that only opens with a password.
    const refuse = (name: string) => vi.mocked(getDocument).mockReturnValueOnce({ promise: Promise.reject(Object.assign(new Error('No'), { name })) } as any);
    refuse('PasswordException');
    await expect(analyzeDocument(new Uint8Array([1]))).rejects.toBeInstanceOf(ProtectedPdfError);
    refuse('InvalidPDFException');
    await expect(analyzeDocument(new Uint8Array([1]))).rejects.toMatchObject({ name: 'InvalidPDFException' });
  });
});

describe('Choice of the pages to recognize', () => {
  const infos = [info(0, 'scanned'), info(1, 'text'), info(2, 'mixed'), info(3, 'blank'), info(4, 'recognized', true), info(5, 'recognized'), info(6, 'scanned')];
  const choice = { includeMixed: false, redo: false };

  it('should take the scans, when nothing else is asked for', () => {
    expect(selectPages(infos, choice)).toEqual([0, 6]);
    expect(selectPages(infos, { ...choice, range: '  ' })).toEqual([0, 6]);
  });

  it('should also read the pictures on pages with text when asked to', () => {
    expect(selectPages(infos, { ...choice, includeMixed: true })).toEqual([0, 2, 6]);
  });

  it('should recognize pages again only when their text is from this app', () => {
    expect(selectPages(infos, { ...choice, redo: true })).toEqual([0, 4, 6]);
  });

  it('should keep to the pages that were named', () => {
    expect(selectPages(infos, { ...choice, range: '1-4' })).toEqual([0, 3]);
    expect(selectPages(infos, { includeMixed: true, redo: true, range: '2-6' })).toEqual([1, 2, 3, 4]);
    expect(selectPages(infos, { ...choice, range: '2' })).toEqual([]);
  });
});
