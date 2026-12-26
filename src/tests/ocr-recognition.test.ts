import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { degrees, PDFDocument } from 'pdf-lib';
import Tesseract from 'tesseract.js';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { toLines, toOrientationGuess } from '@/js/ocr/engines/tesseract';
import { analyzeDocument, applyTextLayer, recognizeDocument, selectPages } from '@/js/ocr/pipeline';
import { toText } from '@/js/ocr/export';
import type { OcrEngine } from '@/js/ocr/types';

// The real thing: pictures of pages are recognized by Tesseract, and the text is read
// back from the PDF. Needs the languages that "npm run dev" and "npm run build" download.
const LANGUAGES = 'public/tessdata/4.0.0_best_int';
const hasLanguages = existsSync(join(LANGUAGES, 'eng.traineddata.gz')) && existsSync(join(LANGUAGES, 'osd.traineddata.gz'));

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
(globalThis as any).pdfjsWorker = pdfjsWorker;

const LINES = [
  'The quick brown fox jumps over the lazy dog.',
  'Invoice number 48213 was paid on 14 March.',
  'Open source software runs entirely in the browser.',
  'Scanned pages become text that can be searched.',
  'Every page keeps its pictures, bookmarks and forms.',
  'Languages are downloaded once and stored on the device.',
  'A tilted scan is straightened before it is read.',
  'Pages that are upside down are turned around.',
  'Nothing is sent to a server at any time.',
  'The result can be saved as text or as a PDF.',
];
// A4 at 200 pixels per inch.
const WIDTH = 1654;
const HEIGHT = 2339;
const PAGE = { width: 595.28, height: 841.89 };
const LEFT = 200;
const FIRST_BASELINE = 400;
const LINE_DISTANCE = 110;

function scan() {
  const canvas = createCanvas(WIDTH, HEIGHT);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, WIDTH, HEIGHT);
  context.fillStyle = '#000000';
  context.font = '44px Arial, Helvetica, sans-serif';
  LINES.forEach((text, index) => context.fillText(text, LEFT, FIRST_BASELINE + index * LINE_DISTANCE));
  return new Uint8Array(canvas.toBuffer('image/png'));
}

/** A PDF with one page that is a picture of text, turned counterclockwise by the given angle. */
async function scannedPdf(turned = 0) {
  const doc = await PDFDocument.create();
  const image = await doc.embedPng(scan());
  const isSideways = turned === 90;
  const page = doc.addPage(isSideways ? [PAGE.height, PAGE.width] : [PAGE.width, PAGE.height]);
  const corner = { 0: { x: 0, y: 0 }, 90: { x: PAGE.height, y: 0 }, 180: { x: PAGE.width, y: PAGE.height } }[turned] ?? { x: 0, y: 0 };
  page.drawImage(image, { ...corner, ...PAGE, rotate: degrees(turned) });
  return new Uint8Array(await doc.save());
}

async function readPage(bytes: Uint8Array) {
  const pdf = await pdfjsLib.getDocument({ data: bytes.slice() }).promise;
  const page = await pdf.getPage(1);
  const items = ((await page.getTextContent()).items as any[]).filter((item) => item.str.trim());
  const rotation = page.rotate;
  await pdf.destroy();
  return { items, rotation, text: items.map((item) => item.str.trim()).join('\n') };
}

/** Like the engine of the app, with the Tesseract for Node.js in place of the one for browsers. */
async function createEngine(langPath: string): Promise<OcrEngine> {
  const options = { langPath, cacheMethod: 'none' };
  const worker = await Tesseract.createWorker('eng', 1, options);
  const orientation = await Tesseract.createWorker('osd', 0, { ...options, legacyCore: true, legacyLang: true });
  const toImage = (canvas: any) => canvas.toBuffer('image/png');
  return {
    id: 'tesseract',
    concurrency: 1,
    recognize: async (canvas) => ({ lines: toLines((await worker.recognize(toImage(canvas), {}, { blocks: true })).data.blocks) }),
    detectOrientation: async (canvas) => toOrientationGuess((await orientation.detect(toImage(canvas))).data),
    dispose: async () => { await worker.terminate(); await orientation.terminate(); },
  };
}

const SETTINGS = { languages: ['eng'], engine: 'tesseract' as const, quality: 'fast' as const, autoRotate: true, deskew: true };

/** Part of the words of the page that are in the text, 0 to 1. */
function found(text: string) {
  const words = LINES.join(' ').split(' ');
  const got = new Set(text.split(/\s+/));
  return words.filter((word) => got.has(word)).length / words.length;
}

describe.skipIf(!hasLanguages)('OCR of real pages', () => {
  let server: Server;
  let languageUrl: string;
  beforeAll(async () => {
    // Tesseract downloads its languages, as it does from the site.
    server = createServer((request, response) => {
      readFile(join(LANGUAGES, request.url)).then((data) => response.end(data), () => response.writeHead(404).end());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    languageUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    // The code makes its canvases as a page does. Here, they have to be ones that can draw.
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => (tag === 'canvas' ? createCanvas(1, 1) as any : createElement(tag)));
  });
  afterAll(() => {
    vi.restoreAllMocks();
    server.close();
  });

  const recognize = async (bytes: Uint8Array, settings = SETTINGS) => {
    const infos = await analyzeDocument(bytes);
    const pages = selectPages(infos, { includeMixed: false, redo: false });
    const result = await recognizeDocument(bytes, { ...settings, pages }, { createEngine: () => createEngine(languageUrl) });
    return { infos, result };
  };

  it('should make a scanned page searchable, with the words where they are on the page', async () => {
    const bytes = await scannedPdf();
    const { infos, result } = await recognize(bytes);
    expect(infos).toEqual([{ pageIndex: 0, kind: 'scanned', textLength: 0, imageCoverage: 1, isOwn: false }]);
    expect(result.failed).toEqual([]);
    expect(result.pages[0]).toMatchObject({ orientation: 0, skew: 0 });
    expect(found(toText(result))).toBeGreaterThan(0.95);

    const applied = await applyTextLayer(bytes, result, { fixOrientation: true });
    expect(applied.written).toEqual([0]);
    const { items, text } = await readPage(applied.bytes);
    expect(found(text.replace(/\n/g, ' '))).toBeGreaterThan(0.95);

    // The second line, in points from the bottom left of the page.
    const line = items.find((item) => item.str.includes('Invoice'));
    const scale = PAGE.width / WIDTH;
    expect(Math.abs(line.transform[4] - LEFT * scale)).toBeLessThan(3);
    expect(Math.abs(line.transform[5] - (PAGE.height - (FIRST_BASELINE + LINE_DISTANCE) * scale))).toBeLessThan(6);
    // It is as wide as the line on the picture.
    const width = createCanvas(1, 1).getContext('2d');
    width.font = '44px Arial, Helvetica, sans-serif';
    expect(Math.abs(line.width - width.measureText(LINES[1]).width * scale)).toBeLessThan(8);

    // The page is now one that was recognized, by this app.
    expect(await analyzeDocument(applied.bytes)).toMatchObject([{ kind: 'recognized', isOwn: true }]);
    // The file grew by the text only.
    expect(applied.bytes.length - bytes.length).toBeLessThan(6000);
  }, 120_000);

  it.each([90, 180])('should read a page that is turned by %i degrees, and turn it upright', async (turned) => {
    const bytes = await scannedPdf(turned);
    const { result } = await recognize(bytes);
    // It was turned counterclockwise, so it is turned back clockwise.
    expect(result.pages[0].orientation).toBe(turned);
    expect(found(toText(result))).toBeGreaterThan(0.95);

    const applied = await applyTextLayer(bytes, result, { fixOrientation: true });
    // A page that would be shown turned by half is stored upright instead.
    const page = await readPage(applied.bytes);
    expect(page.rotation).toBe(turned === 180 ? 0 : turned);
    expect(found(page.text)).toBeGreaterThan(0.95);
    // Shown upright now, it is read without being turned.
    const again = await recognizeDocument(applied.bytes, { ...SETTINGS, pages: [0], autoRotate: false }, { createEngine: () => createEngine(languageUrl) });
    expect(found(toText(again))).toBeGreaterThan(0.95);
  }, 120_000);

  it('should straighten a tilted scan, and put the text on the tilted lines', async () => {
    const doc = await PDFDocument.create();
    const image = await doc.embedPng(scan());
    // 3 degrees clockwise.
    doc.addPage([PAGE.width, PAGE.height]).drawImage(image, { x: 0, y: 30, ...PAGE, rotate: degrees(-3) });
    const bytes = new Uint8Array(await doc.save());

    const { result } = await recognize(bytes);
    expect(result.pages[0].skew).toBeGreaterThan(2.7);
    expect(result.pages[0].skew).toBeLessThan(3.3);
    expect(found(toText(result))).toBeGreaterThan(0.95);

    const applied = await applyTextLayer(bytes, result, { fixOrientation: true });
    const line = (await readPage(applied.bytes)).items.find((item) => item.str.includes('Invoice'));
    const angle = (Math.atan2(line.transform[1], line.transform[0]) * 180) / Math.PI;
    expect(angle).toBeGreaterThan(-3.4);
    expect(angle).toBeLessThan(-2.6);
  }, 120_000);
});
