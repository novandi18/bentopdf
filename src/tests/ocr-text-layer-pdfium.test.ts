import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { degrees, PDFDocument, PDFName } from 'pdf-lib';
import { init } from '@embedpdf/pdfium';
import { PdfiumNative } from '@embedpdf/engines/pdfium';
import { applyTextLayer, readStoredResult, writeTextLayer } from '@/js/ocr/text-layer';
import { compose, invert, rotation } from '@/js/ocr/geometry';
import type { OcrLine } from '@/js/ocr/types';

// PDFium is what the PDF editor, Chrome and Edge read PDFs with. This checks that it
// finds the recognized text, where the words are on the page.

/** A line of words that are each 200 pixels wide and 20 pixels apart, on a picture with 2 pixels per point. */
function line(top: number, texts: string[], isRightToLeft = false): OcrLine {
  const boxes = texts.map((_, index) => ({ x0: 100 + index * 220, y0: top, x1: 300 + index * 220, y1: top + 50 }));
  if (isRightToLeft) boxes.reverse();
  const right = 80 + texts.length * 220;
  return {
    words: texts.map((text, index) => ({ text, confidence: 90, box: boxes[index] })),
    box: { x0: 100, y0: top, x1: right, y1: top + 50 },
    baseline: { x0: 100, y0: top + 40, x1: right, y1: top + 40 },
    ascent: 40,
    descent: 8,
    paragraph: 0,
  };
}

const LINES = [
  line(200, ['Hello', 'world', 'again']),
  line(300, ['שלום', 'עולם', 'טוב'], true),
  line(400, ['你好', '世界']),
  line(500, ['Привет', 'мир', '😀']),
  line(600, ['السعر', '250', 'دولار'], true),
];

describe('OCR text layer in PDFium', () => {
  let engine: any;
  let opened: any;

  beforeAll(async () => {
    const made = await PDFDocument.create();
    made.addPage([600, 800]).drawRectangle({ x: 10, y: 10, width: 50, height: 50 });
    const doc = await PDFDocument.load(await made.save());
    writeTextLayer(doc, { pageIndex: 0, width: 1200, height: 1600, imageToPdf: [0.5, 0, 0, -0.5, 0, 800], orientation: 0, skew: 0, lines: LINES });
    const bytes = await doc.save();

    const wasm = readFileSync('node_modules/@embedpdf/pdfium/dist/pdfium.wasm');
    const module = await init({ wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) } as any);
    engine = new PdfiumNative(module as any, { fontFallback: null } as any);
    opened = await engine.openDocumentBuffer({ id: 'test', content: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }).toPromise();
  });

  /** Where the text is found on the page: the left sides of its parts, in points. */
  async function search(text: string) {
    const results = await engine.searchInPage(opened, opened.pages[0], text, 0).toPromise();
    return results.map((result: any) => result.rects.map((rect: any) => Math.round(rect.origin.x)));
  }

  it('should read the text of every writing system in the order in which it is read', async () => {
    const text: string = await engine.extractText(opened, [0]).toPromise();
    expect(text.trim().split(/\r?\n/)).toEqual([
      'Hello world again',
      'שלום עולם טוב',
      '你好世界',
      'Привет мир 😀',
      'السعر 250 دولار',
    ]);
  });

  it('should read the columns of a page one after the other, as the lines are given', async () => {
    const moved = (from: OcrLine, by: number): OcrLine => ({
      ...from,
      words: from.words.map(word => ({ ...word, box: { ...word.box, x0: word.box.x0 + by, x1: word.box.x1 + by } })),
      box: { ...from.box, x0: from.box.x0 + by, x1: from.box.x1 + by },
      baseline: { ...from.baseline, x0: from.baseline.x0 + by, x1: from.baseline.x1 + by },
    });
    // Two columns with their lines at the same heights. The lines of the second are given after those of the first.
    const lines = [
      line(200, ['First', 'column']), line(300, ['goes', 'on']),
      moved(line(200, ['Second', 'column']), 1100), moved(line(300, ['ends', 'here']), 1100),
    ];
    const made = await PDFDocument.create();
    made.addPage([1200, 800]);
    const doc = await PDFDocument.load(await made.save());
    writeTextLayer(doc, { pageIndex: 0, width: 2400, height: 1600, imageToPdf: [0.5, 0, 0, -0.5, 0, 800], orientation: 0, skew: 0, lines });
    const bytes = await doc.save();
    const columns = await engine.openDocumentBuffer({ id: 'columns', content: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }).toPromise();

    const text: string = await engine.extractText(columns, [0]).toPromise();
    expect(text.trim().split(/\r?\n/)).toEqual(['First column', 'goes on', 'Second column', 'ends here']);
  });

  it('should find words that follow each other, at their places', async () => {
    expect(await search('world again')).toEqual([[160, 270]]);
    expect(await search('мир')).toEqual([[160]]);
    expect(await search('世界')).toEqual([[160]]);
  });

  it('should find words of right to left text, of which the first is the rightmost', async () => {
    expect(await search('שלום עולם')).toEqual([[270, 160]]);
    expect(await search('دولار')).toEqual([[50]]);
    expect(await search('250')).toEqual([[160]]);
  });

  describe('on a page that is shown turned', () => {
    /** A page that is shown turned, with text that is upright as the page is seen. */
    async function turnedPage(turned: number, more: { hasNote?: boolean } = {}) {
      const made = await PDFDocument.create();
      const page = made.addPage([600, 800]);
      page.drawRectangle({ x: 10, y: 10, width: 50, height: 50 });
      page.setRotation(degrees(turned));
      if (more.hasNote) {
        page.node.set(PDFName.of('Annots'), made.context.obj([
          made.context.register(made.context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [10, 10, 30, 30] })),
        ]));
      }
      // The picture of the page as it is seen: the picture of the stored page, turned.
      const seen = rotation(1200, 1600, turned);
      const applied = await applyTextLayer(await made.save(), {
        engine: 'tesseract', languages: ['eng'], failed: [],
        pages: [{
          pageIndex: 0, width: seen.width, height: seen.height, orientation: 0, skew: 0,
          imageToPdf: compose(invert(seen.matrix), [0.5, 0, 0, -0.5, 0, 800]),
          lines: [line(200, ['Alpha', 'beta', 'gamma']), line(300, ['delta', 'epsilon', 'zeta'])],
          view: [0, 0, 600, 800], rotation: turned,
        }],
      }, { fixOrientation: false });
      return applied.bytes;
    }

    /** The text as a program reads it that uses the page as it is shown, or as it is stored. */
    async function readText(bytes: Uint8Array, id: string, normalizeRotation: boolean) {
      const content = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const document = await engine.openDocumentBuffer({ id, content }, { normalizeRotation }).toPromise();
      const text: string = await engine.extractText(document, [0]).toPromise();
      return text.trim().split(/\r?\n/);
    }

    it.each([0, 90, 180, 270])('should read the words in their order when the page is turned by %i degrees', async (turned) => {
      const bytes = await turnedPage(turned);
      const lines = ['Alpha beta gamma', 'delta epsilon zeta'];
      expect(await readText(bytes, `shown-${turned}`, false)).toEqual(lines);
      // The viewer of the PDF editor reads the page as it is stored.
      expect(await readText(bytes, `stored-${turned}`, true)).toEqual(lines);
    });

    it('should keep a page with notes as it is, which the viewer of the editor then reads backwards', async () => {
      // This is why other pages are stored upright. When this starts to fail, PDFium
      // has changed, and storing pages upright may no longer be needed.
      const bytes = await turnedPage(180, { hasNote: true });
      expect(await readText(bytes, 'note-shown', false)).toEqual(['Alpha beta gamma', 'delta epsilon zeta']);
      expect(await readText(bytes, 'note-stored', true)).toEqual(['gamma beta Alpha', 'zeta epsilon delta']);
    });
  });

  it('should keep the words that are stored with the text when PDFium saves the file', async () => {
    // As the PDF editor does when it gives its PDF to the text recognition, or to a download.
    const made = await PDFDocument.create();
    made.addPage([600, 800]).drawRectangle({ x: 10, y: 10, width: 50, height: 50 });
    const applied = await applyTextLayer(await made.save(), {
      engine: 'tesseract', languages: ['eng'], failed: [],
      pages: [{ pageIndex: 0, width: 1200, height: 1600, imageToPdf: [0.5, 0, 0, -0.5, 0, 800], orientation: 0, skew: 0, lines: LINES }],
    }, { fixOrientation: false });

    const content = applied.bytes.buffer.slice(applied.bytes.byteOffset, applied.bytes.byteOffset + applied.bytes.byteLength);
    const document = await engine.openDocumentBuffer({ id: 'stored', content }).toPromise();
    const saved = new Uint8Array(await engine.saveAsCopy(document).toPromise());

    const stored = await readStoredResult(saved);
    expect(stored.pages).toEqual(applied.pages);
    expect(stored.pages[0].lines[4].words.map((word) => word.text)).toEqual(['السعر', '250', 'دولار']);
  });

  it('should select words from the bottom of letters like "p" to the top of the tall letters', async () => {
    const [{ rects }] = await engine.searchInPage(opened, opened.pages[0], 'Hello', 0).toPromise();
    // 20 points above and 4 under the baseline, which is 120 points from the top.
    expect(Math.round(rects[0].origin.y)).toBe(100);
    expect(Math.round(rects[0].size.height)).toBeGreaterThanOrEqual(24);
    expect(Math.round(rects[0].size.height)).toBeLessThanOrEqual(25);
  });
});
