import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { applyToPoint, invert } from '@/js/ocr/geometry';
import { renderPage, textCorners } from '@/js/ocr/render';
import { applyTextLayer } from '@/js/ocr/text-layer';
import type { Matrix, OcrResult } from '@/js/ocr/types';

vi.mock('pdfjs-dist', () => import('pdfjs-dist/legacy/build/pdf.mjs'));
// Without a real worker, pdf.js runs this code on the main thread.
(globalThis as any).pdfjsWorker = pdfjsWorker;

// -------------------- HELPERS --------------------
const WIDTH = 400;
const HEIGHT = 200;
// "fast" is 200 pixels per inch, and a page is measured in 72 points per inch.
const SCALE = 200 / 72;
const GRAY = 128;
const WHITE = 255;

/** A page that is gray all over, as a scan with a dark background. */
async function grayPage(draw?: (doc: PDFDocument) => Promise<void> | void, size = [WIDTH, HEIGHT] as [number, number]) {
  const doc = await PDFDocument.create();
  const page = doc.addPage(size);
  page.drawRectangle({ x: 0, y: 0, width: size[0], height: size[1], color: rgb(GRAY / 255, GRAY / 255, GRAY / 255) });
  await draw?.(doc);
  return new Uint8Array(await doc.save());
}

async function render(bytes: Uint8Array) {
  const pdf = await getDocument({ data: bytes.slice() }).promise;
  const rendered = await renderPage(await pdf.getPage(1), 'fast');
  await pdf.destroy();
  return rendered;
}

/** The shade of the picture at a place of the page, which is given in points from its bottom left. */
function shadeAt({ canvas, imageToPdf }: { canvas: HTMLCanvasElement; imageToPdf: Matrix }, x: number, y: number) {
  const pixel = applyToPoint(invert(imageToPdf), { x, y });
  return canvas.getContext('2d').getImageData(Math.round(pixel.x), Math.round(pixel.y), 1, 1).data[0];
}

// -------------------- TESTS --------------------
describe('The picture of a page that is recognized', () => {
  beforeAll(() => {
    // The code makes its canvases as a page does. Here, they have to be ones that can draw.
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => (tag === 'canvas' ? createCanvas(1, 1) as any : createElement(tag)));
  });
  afterAll(() => vi.restoreAllMocks());

  it('should have the size of the page at the resolution, and know where its pixels are on the page', async () => {
    const rendered = await render(await grayPage());
    expect([rendered.canvas.width, rendered.canvas.height]).toEqual([Math.round(WIDTH * SCALE), Math.round(HEIGHT * SCALE)]);
    expect(shadeAt(rendered, 200, 100)).toBeCloseTo(GRAY, -1);

    // The top left of the picture is the top left of the page, which is measured from its bottom.
    const corner = applyToPoint(rendered.imageToPdf, { x: 0, y: 0 });
    expect(corner.x).toBeCloseTo(0);
    expect(corner.y).toBeCloseTo(HEIGHT);
    const end = applyToPoint(rendered.imageToPdf, { x: rendered.canvas.width, y: rendered.canvas.height });
    expect(end.x).toBeCloseTo(WIDTH, 0);
    expect(end.y).toBeCloseTo(0, 0);
  });

  it('should not be larger than a device has memory for', async () => {
    // At 200 pixels per inch, this page would be 23 million pixels.
    const rendered = await render(await grayPage(undefined, [2000, 1500]));
    expect([rendered.canvas.width, rendered.canvas.height]).toEqual([4000, 3000]);
    expect(applyToPoint(rendered.imageToPdf, { x: 4000, y: 0 }).x).toBeCloseTo(2000);
  });

  it('should paint over the text that the page has already, and leave the rest', async () => {
    const rendered = await render(await grayPage(async (doc) => {
      const font = await doc.embedFont(StandardFonts.Helvetica);
      doc.getPage(0).drawText('HHHHHH', { x: 50, y: 80, size: 40, font, color: rgb(0, 0, 0) });
    }));

    // In the letters, between them, and a little under the line, for letters like "p".
    expect(shadeAt(rendered, 60, 95)).toBe(WHITE);
    expect(shadeAt(rendered, 120, 110)).toBe(WHITE);
    expect(shadeAt(rendered, 120, 72)).toBe(WHITE);
    // Not around the text.
    expect(shadeAt(rendered, 120, 50)).toBeCloseTo(GRAY, -1);
    expect(shadeAt(rendered, 30, 95)).toBeCloseTo(GRAY, -1);
    expect(shadeAt(rendered, 300, 95)).toBeCloseTo(GRAY, -1);
    expect(shadeAt(rendered, 120, 140)).toBeCloseTo(GRAY, -1);
  });

  it('should paint over text that is turned', async () => {
    const rendered = await render(await grayPage(async (doc) => {
      const font = await doc.embedFont(StandardFonts.Helvetica);
      // Read from the bottom of the page to its top.
      doc.getPage(0).drawText('HHHH', { x: 200, y: 40, size: 40, font, color: rgb(0, 0, 0), rotate: degrees(90) });
    }));

    expect(shadeAt(rendered, 185, 60)).toBe(WHITE);
    expect(shadeAt(rendered, 185, 120)).toBe(WHITE);
    expect(shadeAt(rendered, 230, 100)).toBeCloseTo(GRAY, -1);
    expect(shadeAt(rendered, 140, 100)).toBeCloseTo(GRAY, -1);
  });

  it('should leave the scan as it is where this app added its invisible text', async () => {
    const result: OcrResult = {
      engine: 'tesseract',
      languages: ['eng'],
      failed: [],
      pages: [{
        pageIndex: 0,
        width: WIDTH,
        height: HEIGHT,
        imageToPdf: [1, 0, 0, -1, 0, HEIGHT],
        lines: [{
          words: [{ text: 'Recognized', confidence: 90, box: { x0: 50, y0: 80, x1: 300, y1: 120 } }],
          box: { x0: 50, y0: 80, x1: 300, y1: 120 },
          baseline: { x0: 50, y0: 112, x1: 300, y1: 112 },
          ascent: 32,
          paragraph: 0,
        }],
        orientation: 0,
        skew: 0,
      }],
    };
    const { bytes, written } = await applyTextLayer(await grayPage(), result, { fixOrientation: false });
    expect(written).toEqual([0]);
    const rendered = await render(bytes);
    for (const x of [60, 150, 290]) expect(shadeAt(rendered, x, 100)).toBeCloseTo(GRAY, -1);
  });

  it('should tell the place of a piece of text from where it starts and how large it is', () => {
    // Letters of 12 points, 60 points of them, from left to right.
    const [bottomLeft, bottomRight, topRight, topLeft] = textCorners([12, 0, 0, 12, 100, 200], 60, 12);
    expect(bottomLeft).toEqual({ x: 100, y: 200 - 3.6 });
    expect(bottomRight).toEqual({ x: 160, y: 200 - 3.6 });
    expect(topRight).toEqual({ x: 160, y: 212 });
    expect(topLeft).toEqual({ x: 100, y: 212 });

    // The same, read from the bottom of the page to its top.
    const turned = textCorners([0, 12, -12, 0, 100, 200], 60, 12);
    expect(turned[0].x).toBeCloseTo(103.6);
    expect(turned[0].y).toBeCloseTo(200);
    expect(turned[2].x).toBeCloseTo(88);
    expect(turned[2].y).toBeCloseTo(260);

    // Text without a size has a place without one, and no broken numbers.
    expect(textCorners([0, 0, 0, 0, 5, 5], 0, 0)).toEqual(Array(4).fill({ x: 5, y: 5 }));
  });
});
