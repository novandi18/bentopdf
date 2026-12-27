import { describe, it, expect } from 'vitest';
import { degrees, PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import {
  applyTextLayer, hasTextLayer, loadPdf, ProtectedPdfError, readStoredPages, readStoredResult, removeTextLayer,
  removeTextLayers, writeTextLayer,
} from '@/js/ocr/text-layer';
import type { Matrix, OcrLine, OcrPage, OcrResult } from '@/js/ocr/types';

// Without a real worker, pdf.js runs this code on the main thread.
(globalThis as any).pdfjsWorker = pdfjsWorker;

// -------------------- HELPERS --------------------
const WIDTH = 600;
const HEIGHT = 800;
// The page as a picture with 2 pixels per point. On it, y points down.
const IMAGE_TO_PDF: Matrix = [0.5, 0, 0, -0.5, 0, HEIGHT];

/** A line of words that are each 200 pixels wide, 20 pixels apart, with letters 40 pixels tall. */
function line(top: number, ...texts: string[]): OcrLine {
  const words = texts.map((text, index) => ({
    text, confidence: 90, box: { x0: 100 + index * 220, y0: top, x1: 300 + index * 220, y1: top + 50 },
  }));
  return {
    words,
    box: { x0: 100, y0: top, x1: words.at(-1).box.x1, y1: top + 50 },
    baseline: { x0: 100, y0: top + 40, x1: words.at(-1).box.x1, y1: top + 40 },
    ascent: 40,
    paragraph: 0,
  };
}

const ocrPage = (pageIndex: number, lines: OcrLine[], more: Partial<OcrPage> = {}): OcrPage =>
  ({ pageIndex, width: 2 * WIDTH, height: 2 * HEIGHT, imageToPdf: IMAGE_TO_PDF, lines, orientation: 0, skew: 0, ...more });

const result = (...pages: OcrPage[]): OcrResult => ({ engine: 'tesseract', languages: ['eng'], pages, failed: [] });

async function newPdf(pageCount = 1) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) doc.addPage([WIDTH, HEIGHT]).drawRectangle({ x: 10, y: 10, width: 50, height: 50 });
  // As it is when a file is opened: pdf-lib treats the pages that it made itself differently.
  return PDFDocument.load(await doc.save());
}

/** The same line as it is in a right to left writing system: the first word is the rightmost. */
function rightToLeft(top: number, ...texts: string[]): OcrLine {
  const made = line(top, ...texts);
  const boxes = made.words.map((word) => word.box).reverse();
  made.words.forEach((word, index) => { word.box = boxes[index]; });
  return made;
}

/** What a program that reads the PDF finds on a page: the text, and where it is. */
async function read(bytes: Uint8Array, pageNumber = 1) {
  const pdf = await pdfjsLib.getDocument({ data: bytes.slice(), useSystemFonts: false }).promise;
  const page = await pdf.getPage(pageNumber);
  const { items } = await page.getTextContent();
  const runs = (items as any[]).filter((item) => item.str.trim());
  await pdf.destroy();
  return {
    text: runs.map((item) => item.str.trim()).join(' '),
    runs: runs.map(({ str, transform, width, height }) => ({ str, transform: transform.map((n: number) => Math.round(n * 10) / 10), width, height })),
  };
}

const save = async (doc: PDFDocument) => new Uint8Array(await doc.save());

/** What is drawn on a page, step by step. */
async function operators(bytes: Uint8Array, pageNumber = 1) {
  const pdf = await pdfjsLib.getDocument({ data: bytes.slice(), useSystemFonts: false }).promise;
  const list = await (await pdf.getPage(pageNumber)).getOperatorList();
  await pdf.destroy();
  return list;
}

// -------------------- TESTS --------------------
describe('OCR text layer', () => {
  it('should add text that can be read at the place of the words', async () => {
    const doc = await newPdf();
    expect(writeTextLayer(doc, ocrPage(0, [line(200, 'Hello', 'world')]))).toBe(true);

    const { text, runs } = await read(await save(doc));
    expect(text).toBe('Hello world');
    // The words of a line are read as one piece, with the space between them.
    expect(runs).toHaveLength(1);
    // 100 pixels from the left and 240 from the top are 50 and 800 - 120 points. The
    // letters are 20 points tall, and stretched to twice their width to fill the word.
    expect(runs[0].transform).toEqual([40, 0, 0, 20, 50, 680]);
    expect(runs[0].height).toBeCloseTo(20, 1);
    // From the left of "Hello" to the right of "world".
    expect(runs[0].width).toBeCloseTo(210, 0);
  });

  it('should put each word where it is on the page', async () => {
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [line(200, ' ', 'world'), line(400, 'a', ' ', 'wider')]));

    const { runs } = await read(await save(doc));
    expect(runs.map((run) => run.str.trim())).toEqual(['world', 'a', 'wider']);
    expect(runs[0].transform.slice(4)).toEqual([160, 680]);
    expect(runs[0].width).toBeCloseTo(100, 0);
    expect(runs[2].transform.slice(4)).toEqual([270, 580]);
  });

  it.each([
    ['Cyrillic', 'Привет мир'],
    ['Greek', 'Γειά σου'],
    ['Chinese', '你好世界'],
    ['Japanese', 'こんにちは世界'],
    ['Korean', '안녕하세요 세계'],
    ['Thai', 'สวัสดี ชาวโลก'],
    ['Devanagari', 'नमस्ते दुनिया'],
    ['characters outside the basic plane', '𝔘𝔫𝔦 😀'],
  ])('should keep %s text', async (_, words) => {
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [line(200, ...words.split(' '))]));
    expect((await read(await save(doc))).text).toBe(words);
  });

  it('should not put spaces between the pieces of Chinese or Japanese text', async () => {
    const doc = await newPdf();
    const pieces = line(200, '你好', '世界', 'OK', 'です');
    // As in such text, the pieces follow each other without a gap.
    pieces.words.forEach((word, index) => { word.box = { ...word.box, x0: 100 + index * 200, x1: 300 + index * 200 }; });
    writeTextLayer(doc, ocrPage(0, [pieces]));
    expect((await read(await save(doc))).runs.map((run) => run.str).join('|')).toBe('你好世界 OK です');
  });

  it('should make the text as tall as the line, down to the bottom of letters like "p"', async () => {
    const withTails = { ...line(200, 'pages'), descent: 10 };
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [withTails]));

    // 5 points under the baseline, and 20 + 5 points tall.
    const [{ transform, height }] = (await read(await save(doc))).runs;
    expect(transform.slice(4)).toEqual([50, 675]);
    expect(height).toBeCloseTo(25, 1);
  });

  it.each([
    ['Arabic', 'مرحبا'],
    ['Hebrew', 'שלום'],
  ])('should keep %s text, which is read from right to left', async (_, word) => {
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [line(200, word)]));

    const { text, runs } = await read(await save(doc));
    expect(text).toBe(word);
    // Like all text, it is placed from the left end of the word.
    expect(runs[0].transform.slice(1)).toEqual([0, 0, 20, 50, 680]);
    expect(runs[0].transform[0]).toBeGreaterThan(0);
  });

  it.each([
    ['Hebrew words', 'שלום עולם טוב'],
    ['Arabic words', 'مرحبا بالعالم'],
    ['a number between Arabic words', 'السعر 250 دولار'],
    ['brackets around a Hebrew word', 'ראה (שלום) כאן'],
  ])('should keep the order of %s in a line', async (_, words) => {
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [rightToLeft(200, ...words.split(' '))]));

    const { text, runs } = await read(await save(doc));
    expect(text).toBe(words);
    expect(runs).toHaveLength(1);
  });

  it('should follow a line that is not level', async () => {
    const tilted = line(200, 'Tilted');
    tilted.baseline = { x0: 100, y0: 240, x1: 300, y1: 220 }; // Rises to the right.
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [tilted]));

    const [{ transform }] = (await read(await save(doc))).runs;
    const angle = (Math.atan2(transform[1], transform[0]) * 180) / Math.PI;
    expect(angle).toBeCloseTo((Math.atan2(20, 200) * 180) / Math.PI, 0);
  });

  it('should use the picture as it was turned to be recognized', async () => {
    // A page that was scanned lying on its left side: the picture was turned a quarter.
    const turned: Matrix = [0, -0.5, -0.5, 0, WIDTH, HEIGHT];
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [line(200, 'Sideways')], { imageToPdf: turned }));

    // The line runs down the page, with its letters stretched 1.25 times.
    const [{ transform }] = (await read(await save(doc))).runs;
    expect(transform).toEqual([0, -25, 20, 0, 480, 750]);
  });

  it('should not be moved by what the content of the page leaves behind', async () => {
    const doc = await newPdf();
    const stream = doc.context.register(doc.context.stream('3 0 0 3 100 100 cm\n'));
    doc.getPage(0).node.addContentStream(stream);
    const loaded = await PDFDocument.load(await doc.save());
    writeTextLayer(loaded, ocrPage(0, [line(200, 'Hello')]));

    expect((await read(await save(loaded))).runs[0].transform.slice(4)).toEqual([50, 680]);
  });

  it('should skip words without text and pages without words', async () => {
    const doc = await newPdf(2);
    expect(writeTextLayer(doc, ocrPage(0, [line(200, 'Hello', '  ', 'world')]))).toBe(true);
    expect(writeTextLayer(doc, ocrPage(1, [line(200, ' ')]))).toBe(false);
    expect(writeTextLayer(doc, ocrPage(1, []))).toBe(false);

    const bytes = await save(doc);
    expect((await read(bytes)).text).toBe('Hello world');
    expect(hasTextLayer(await loadPdf(bytes), 1)).toBe(false);
  });

  it('should replace the text that it added before, also in a file that was saved', async () => {
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [line(200, 'First')]));
    const loaded = await loadPdf(await save(doc));
    expect(hasTextLayer(loaded, 0)).toBe(true);
    const partCount = (loaded.getPage(0).node.Contents() as PDFArray).size();

    writeTextLayer(loaded, ocrPage(0, [line(200, 'Second')]));
    expect((loaded.getPage(0).node.Contents() as PDFArray).size()).toBe(partCount);
    expect((await read(await save(loaded))).text).toBe('Second');
  });

  it('should remove its text and leave the page as it was', async () => {
    const doc = await newPdf();
    const partCount = 1;
    writeTextLayer(doc, ocrPage(0, [line(200, 'Hello')]));
    const loaded = await loadPdf(await save(doc));

    expect(removeTextLayer(loaded, 0)).toBe(true);
    expect(removeTextLayer(loaded, 0)).toBe(false);
    const bytes = await save(loaded);
    expect((await read(bytes)).text).toBe('');

    const page = (await loadPdf(bytes)).getPage(0);
    const names = page.node.Resources().lookup(PDFName.of('XObject'), PDFDict).keys().map(String);
    expect(names.filter((name) => name.includes('BentoOcr'))).toEqual([]);
    // The page content, between the "q" and "Q" that were put around it.
    expect((page.node.Contents() as PDFArray).size()).toBe(partCount + 2);
  });

  it('should empty its text when another program merged the content of the page', async () => {
    const doc = await newPdf();
    writeTextLayer(doc, ocrPage(0, [line(200, 'Hello')]));
    const page = doc.getPage(0);
    const key = page.node.Resources().lookup(PDFName.of('XObject'), PDFDict).keys().find((name) => String(name).includes('BentoOcr'));
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(`q /BentoPdfOcr BMC ${key} Do EMC Q 0 0 5 5 re f`)));

    expect(removeTextLayer(doc, 0)).toBe(true);
    expect(hasTextLayer(doc, 0)).toBe(false);
    expect((await read(await save(doc))).text).toBe('');

    // The emptied layer is filled again, not joined by a second one.
    writeTextLayer(doc, ocrPage(0, [line(200, 'Again')]));
    expect((await read(await save(doc))).text).toBe('Again');
  });

  it('should keep the text of pages apart that share their resources', async () => {
    const doc = await newPdf(2);
    const shared = doc.context.register(doc.context.obj({}));
    doc.getPages().forEach((page) => page.node.set(PDFName.of('Resources'), shared));
    const loaded = await PDFDocument.load(await doc.save());

    writeTextLayer(loaded, ocrPage(0, [line(200, 'One')]));
    writeTextLayer(loaded, ocrPage(1, [line(200, 'Two')]));
    const bytes = await save(loaded);
    expect((await read(bytes, 1)).text).toBe('One');
    expect((await read(bytes, 2)).text).toBe('Two');
  });

  it('should store the font once, also when text is added again later', async () => {
    const countFonts = (doc: PDFDocument) => doc.context.enumerateIndirectObjects()
      .filter(([, object]) => object instanceof PDFDict && object.get(PDFName.of('Subtype')) === PDFName.of('Type0')).length;

    const doc = await newPdf(3);
    writeTextLayer(doc, ocrPage(0, [line(200, 'One')]));
    writeTextLayer(doc, ocrPage(1, [line(200, 'Two')]));
    const loaded = await loadPdf(await save(doc));
    writeTextLayer(loaded, ocrPage(2, [line(200, 'Three')]));
    expect(countFonts(loaded)).toBe(1);
  });

  it('should add little to the size of the file', async () => {
    const doc = await newPdf();
    const before = (await save(doc)).length;
    const lines = Array.from({ length: 40 }, (_, index) => line(20 + index * 38, 'Lorem', 'ipsum', 'dolor', 'sit'));
    writeTextLayer(doc, ocrPage(0, lines));
    expect((await save(doc)).length - before).toBeLessThan(4000);
  });

  describe('for a whole document', () => {
    it('should add the text of each page, and report the pages that got some', async () => {
      const bytes = await save(await newPdf(3));
      const applied = await applyTextLayer(bytes, result(
        ocrPage(0, [line(200, 'One')]), ocrPage(1, []), ocrPage(2, [line(200, 'Three')]), ocrPage(7, [line(200, 'Gone')]),
      ), { fixOrientation: true });

      expect(applied.written).toEqual([0, 2]);
      expect((await read(applied.bytes, 3)).text).toBe('Three');
    });

    it('should turn pages upright only when asked to', async () => {
      const doc = await newPdf(2);
      doc.getPage(1).setRotation(degrees(270));
      const pages = result(ocrPage(0, [line(200, 'One')], { orientation: 180 }), ocrPage(1, [], { orientation: 180 }));
      const rotations = async (fixOrientation: boolean) => {
        const applied = await applyTextLayer(await save(doc), pages, { fixOrientation });
        return (await loadPdf(applied.bytes)).getPages().map((page) => page.getRotation().angle);
      };

      // The first page would be shown upside down: it is stored upright instead.
      expect(await rotations(true)).toEqual([0, 90]);
      expect(await rotations(false)).toEqual([0, 270]);
    });

    describe('of which a page is shown upside down', () => {
      // The picture of a page that is shown turned by half: its left is the right of the page.
      const TURNED: Matrix = [-0.5, 0, 0, 0.5, WIDTH, 0];
      const scanned = (more: Partial<OcrPage> = {}) =>
        ocrPage(0, [line(200, 'Hello', 'world')], { imageToPdf: TURNED, view: [0, 0, WIDTH, HEIGHT], rotation: 180, ...more });

      async function upsideDown() {
        const doc = await newPdf();
        doc.getPage(0).setRotation(degrees(180));
        return doc;
      }

      it('should store the page upright, so that every program reads its text in the same order', async () => {
        const applied = await applyTextLayer(await save(await upsideDown()), result(scanned()), { fixOrientation: false });
        const doc = await loadPdf(applied.bytes);

        expect(doc.getPage(0).getRotation().angle).toBe(0);
        // The text is where it is seen, as on a page that was never turned.
        const { text, runs } = await read(applied.bytes);
        expect(text).toBe('Hello world');
        expect(runs[0].transform).toEqual([40, 0, 0, 20, 50, 680]);
        // What was on the page is turned with it: the square was at the bottom left.
        const { fnArray, argsArray } = await operators(applied.bytes);
        const turn = argsArray[fnArray.indexOf(pdfjsLib.OPS.transform)];
        expect(Array.from(turn as number[])).toEqual([-1, 0, 0, -1, WIDTH, HEIGHT]);
      });

      it('should report the page as it is now, so that its text can be written again', async () => {
        const first = await applyTextLayer(await save(await upsideDown()), result(scanned({ orientation: 0 })), { fixOrientation: true });
        expect(first.pages[0]).toMatchObject({ rotation: 0, orientation: 0 });
        // Adding 0 makes "minus zero" a plain zero.
        expect(first.pages[0].imageToPdf.map((value) => value + 0)).toEqual(IMAGE_TO_PDF);

        first.pages[0].lines[0].words[0].text = 'Goodbye';
        const second = await applyTextLayer(first.bytes, result(...first.pages), { fixOrientation: false });
        expect(second.skipped).toEqual([]);
        const { text, runs } = await read(second.bytes);
        expect(text).toBe('Goodbye world');
        expect(runs[0].transform.slice(4)).toEqual([50, 680]);
      });

      it('should turn a page that was scanned upside down in the same way', async () => {
        const applied = await applyTextLayer(
          await save(await newPdf()), result(scanned({ rotation: 0, orientation: 180 })), { fixOrientation: true },
        );
        expect((await loadPdf(applied.bytes)).getPage(0).getRotation().angle).toBe(0);
        expect((await read(applied.bytes)).runs[0].transform).toEqual([40, 0, 0, 20, 50, 680]);
      });

      it('should move the boxes of the page with its content', async () => {
        const doc = await upsideDown();
        doc.getPage(0).setCropBox(100, 50, 400, 600);
        doc.getPage(0).setTrimBox(120, 70, 100, 100);
        const applied = await applyTextLayer(await save(doc), result(scanned({ view: [100, 50, 500, 650] })), { fixOrientation: false });
        const page = (await loadPdf(applied.bytes)).getPage(0);

        // The visible part stays where it is, and the rest is turned around its middle.
        expect(page.getCropBox()).toEqual({ x: 100, y: 50, width: 400, height: 600 });
        expect(page.getMediaBox()).toEqual({ x: 0, y: -100, width: WIDTH, height: HEIGHT });
        expect(page.getTrimBox()).toEqual({ x: 380, y: 530, width: 100, height: 100 });
      });

      it('should let bookmarks and links lead to the same place as before', async () => {
        const doc = await upsideDown();
        const { context } = doc;
        const other = doc.addPage([WIDTH, HEIGHT]);
        const bookmark = context.register(context.obj({ Title: 'Top', Dest: [doc.getPage(0).ref, 'XYZ', 0, HEIGHT, null] }));
        const elsewhere = context.register(context.obj({ Title: 'Other', Dest: [other.ref, 'XYZ', 0, HEIGHT, null] }));
        const area = context.register(context.obj({ D: [doc.getPage(0).ref, 'FitR', 10, 20, 110, 220] }));
        const applied = await applyTextLayer(await save(doc), result(scanned()), { fixOrientation: false });

        const loaded = await loadPdf(applied.bytes);
        const numbers = (ref: typeof bookmark, key: string) =>
          loaded.context.lookup(ref, PDFDict).lookup(PDFName.of(key), PDFArray).asArray().slice(2).map(String);
        expect(numbers(bookmark, 'Dest')).toEqual(['600', '0', 'null']);
        expect(numbers(elsewhere, 'Dest')).toEqual(['0', '800', 'null']);
        expect(numbers(area, 'D')).toEqual(['490', '580', '590', '780']);
      });

      it('should leave a page with notes or links as it is, and only show it turned', async () => {
        const doc = await upsideDown();
        const { context } = doc;
        doc.getPage(0).node.set(PDFName.of('Annots'), context.obj([context.register(context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [10, 10, 30, 30] }))]));
        const applied = await applyTextLayer(await save(doc), result(scanned()), { fixOrientation: false });

        expect((await loadPdf(applied.bytes)).getPage(0).getRotation().angle).toBe(180);
        expect(applied.pages[0]).toMatchObject({ rotation: 180, imageToPdf: TURNED });
        expect((await read(applied.bytes)).text).toBe('Hello world');
      });

      it('should write text again that this app added before the page was stored upright', async () => {
        const doc = await upsideDown();
        writeTextLayer(doc, scanned());
        const applied = await applyTextLayer(await save(doc), result(scanned()), { fixOrientation: false });

        const { text, runs } = await read(applied.bytes);
        expect(text).toBe('Hello world');
        expect(runs[0].transform).toEqual([40, 0, 0, 20, 50, 680]);
      });
    });

    it('should remove the text from all pages, and say when there was none', async () => {
      const bytes = await save(await newPdf(2));
      expect(await removeTextLayers(bytes)).toBeNull();

      const applied = await applyTextLayer(bytes, result(ocrPage(0, [line(200, 'One')]), ocrPage(1, [line(200, 'Two')])), { fixOrientation: false });
      const cleaned = await removeTextLayers(applied.bytes);
      expect((await read(cleaned, 1)).text + (await read(cleaned, 2)).text).toBe('');
    });

    it('should say that a protected PDF cannot be changed', async () => {
      const doc = await newPdf();
      doc.context.trailerInfo.Encrypt = doc.context.register(doc.context.obj({}));
      await expect(applyTextLayer(await save(doc), result(), { fixOrientation: false })).rejects.toBeInstanceOf(ProtectedPdfError);
    });

    it('should pack the text', async () => {
      const applied = await applyTextLayer(await save(await newPdf()), result(ocrPage(0, [line(200, 'One')])), { fixOrientation: false });
      const doc = await loadPdf(applied.bytes);
      const layers = doc.context.enumerateIndirectObjects().map(([, object]) => object)
        .filter((object): object is PDFRawStream => object instanceof PDFRawStream && object.dict.has(PDFName.of('BentoPdfOcr')));
      expect(layers).toHaveLength(1);
      expect(String(layers[0].dict.get(PDFName.of('Filter')))).toBe('/FlateDecode');
    });
  });

  describe('words that are kept in the PDF', () => {
    const BY = { engine: 'paddle' as const, languages: ['eng', 'deu'] };
    const WORDS = PDFName.of('BentoPdfOcrData');
    /** The streams in a document that hold the words of a page. */
    const wordStreams = (doc: PDFDocument) => {
      const refs = doc.context.enumerateIndirectObjects().map(([, object]) => object)
        .filter((object): object is PDFRawStream => object instanceof PDFRawStream && object.dict.has(WORDS))
        .map((layer) => layer.dict.get(WORDS));
      return refs.filter((ref) => doc.context.lookup(ref));
    };
    const uncertain = (): OcrPage => {
      const page = ocrPage(0, [line(200, 'Hello', 'wor1d'), line(300, 'Größe', '世界')], { view: [0, 0, WIDTH, HEIGHT], rotation: 0 });
      page.lines[0].words[1].confidence = 41;
      page.lines[1].words[0].corrected = true;
      return page;
    };

    it('should give back what was recognized after the file was saved and opened again', async () => {
      const applied = await applyTextLayer(await save(await newPdf(3)), { ...result(uncertain(), ocrPage(2, [line(200, 'Third')])), ...BY }, { fixOrientation: false });

      const stored = await readStoredResult(applied.bytes);
      expect(stored).toEqual({ ...BY, failed: [], pages: applied.pages });
      expect(stored.pages[0].lines[0].words[1].confidence).toBe(41);
      expect(stored.pages[0].lines[1].words[0].corrected).toBe(true);
    });

    it('should give nothing for a PDF without recognized text, or with text whose words were not kept', async () => {
      expect(await readStoredResult(await save(await newPdf()))).toBeNull();

      const doc = await newPdf();
      writeTextLayer(doc, uncertain());
      expect(await readStoredResult(await save(doc))).toBeNull();
      expect(wordStreams(await loadPdf(await save(doc)))).toHaveLength(0);
    });

    it('should name all languages, and the engine of the first page', async () => {
      const doc = await newPdf(2);
      writeTextLayer(doc, ocrPage(0, [line(200, 'One')]), { engine: 'tesseract', languages: ['eng'] });
      writeTextLayer(doc, ocrPage(1, [line(200, 'Zwei')]), { engine: 'paddle', languages: ['deu', 'eng'] });

      expect(await readStoredResult(await save(doc))).toMatchObject({ engine: 'tesseract', languages: ['eng', 'deu'] });
    });

    it('should keep the words of a page with the page when pages are moved or removed', async () => {
      const applied = await applyTextLayer(await save(await newPdf(3)), result(ocrPage(0, [line(200, 'First')]), ocrPage(2, [line(200, 'Third')])), { fixOrientation: false });
      const doc = await loadPdf(applied.bytes);
      doc.removePage(0);

      const stored = readStoredPages(await loadPdf(await save(doc)));
      expect(stored.map(({ page }) => [page.pageIndex, page.lines[0].words[0].text])).toEqual([[1, 'Third']]);
    });

    it('should replace the words when the text of a page is written again', async () => {
      const first = await applyTextLayer(await save(await newPdf()), result(ocrPage(0, [line(200, 'Helo')])), { fixOrientation: false });
      const corrected = ocrPage(0, [line(200, 'Hello')]);
      corrected.lines[0].words[0].corrected = true;
      const second = await applyTextLayer(first.bytes, result(corrected), { fixOrientation: false });

      expect((await readStoredResult(second.bytes)).pages[0].lines[0].words[0]).toMatchObject({ text: 'Hello', corrected: true });
      // The words of the first time are no longer in the file.
      expect(wordStreams(await loadPdf(second.bytes))).toHaveLength(1);
      expect(second.bytes.length).toBeLessThan(first.bytes.length + 200);
    });

    it('should remove the words with the text', async () => {
      const applied = await applyTextLayer(await save(await newPdf()), result(uncertain()), { fixOrientation: false });
      const cleaned = await removeTextLayers(applied.bytes);

      expect(await readStoredResult(cleaned)).toBeNull();
      expect(new TextDecoder('latin1').decode(cleaned)).not.toContain('BentoPdfOcrData');
    });

    it('should remove the words when the text is emptied, where its place in the page cannot be found', async () => {
      const applied = await applyTextLayer(await save(await newPdf()), result(uncertain()), { fixOrientation: false });
      const doc = await loadPdf(applied.bytes);
      // As another program leaves it that merges the parts of the content of a page.
      const contents = doc.getPage(0).node.Contents() as PDFArray;
      doc.context.assign(contents.get(contents.size() - 1) as any, doc.context.flateStream('q Q'));

      expect(removeTextLayer(doc, 0)).toBe(true);
      const cleaned = await loadPdf(await save(doc));
      expect(readStoredPages(cleaned)).toEqual([]);
      expect(wordStreams(cleaned)).toHaveLength(0);
    });

    it('should not trust words whose text another program changed', async () => {
      const applied = await applyTextLayer(await save(await newPdf(2)), result(ocrPage(0, [line(200, 'One')]), ocrPage(1, [line(200, 'Two')])), { fixOrientation: false });
      const doc = await loadPdf(applied.bytes);
      const [layer] = doc.context.enumerateIndirectObjects()
        .filter(([, object]) => object instanceof PDFRawStream && object.dict.has(WORDS));
      const changed = doc.context.flateStream('BT /F1 10 Tf <0041> Tj ET', { BentoPdfOcr: 1 });
      changed.dict.set(WORDS, (layer[1] as PDFRawStream).dict.get(WORDS));
      doc.context.assign(layer[0], changed);

      expect(readStoredPages(await loadPdf(await save(doc))).map(({ page }) => page.pageIndex)).toEqual([1]);
    });

    it('should ignore words that are damaged', async () => {
      const applied = await applyTextLayer(await save(await newPdf()), result(uncertain()), { fixOrientation: false });
      const doc = await loadPdf(applied.bytes);
      const [layer] = doc.context.enumerateIndirectObjects().map(([, object]) => object)
        .filter((object): object is PDFRawStream => object instanceof PDFRawStream && object.dict.has(WORDS));
      doc.context.assign(layer.dict.get(WORDS) as any, doc.context.stream('not packed', { Filter: 'FlateDecode' }));
      expect(readStoredPages(await loadPdf(await save(doc)))).toEqual([]);

      doc.context.assign(layer.dict.get(WORDS) as any, doc.context.flateStream('{"v":99}'));
      expect(readStoredPages(await loadPdf(await save(doc)))).toEqual([]);
    });

    it('should keep the words of a page that was stored upright as they are on the page then', async () => {
      const doc = await newPdf();
      doc.getPage(0).setRotation(degrees(180));
      const turned: Matrix = [-0.5, 0, 0, 0.5, WIDTH, 0];
      const applied = await applyTextLayer(await save(doc), result(ocrPage(0, [line(200, 'Hello', 'world')], { imageToPdf: turned, view: [0, 0, WIDTH, HEIGHT], rotation: 180 })), { fixOrientation: false });

      const stored = await readStoredResult(applied.bytes);
      expect(stored.pages[0].rotation).toBe(0);
      // Written again from the stored words, the text is at the same place.
      const again = await applyTextLayer(applied.bytes, stored, { fixOrientation: false });
      expect(again.skipped).toEqual([]);
      expect((await read(again.bytes)).runs[0].transform).toEqual((await read(applied.bytes)).runs[0].transform);
    });
  });
});
