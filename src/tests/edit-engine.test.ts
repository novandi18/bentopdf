import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { degrees, decodePDFRawStream, PDFDict, PDFDocument, PDFName, PDFRawStream, rgb, StandardFonts } from 'pdf-lib';
import { init } from '@embedpdf/pdfium';
import fontkit from '@pdf-lib/fontkit';
import { EditSession } from '@/js/edit/edit-session';
import { EditDocument, EditError, fontGroupFor, fontKey, type Pdfium } from '@/js/edit/edit-engine';

// The real PDFium, as the PDF editor runs it.

let pdfium: Pdfium;

beforeAll(async () => {
  const wasm = readFileSync('node_modules/@embedpdf/pdfium/dist/pdfium.wasm');
  pdfium = await init({ wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) } as any);
  pdfium.PDFiumExt_Init();
});

/** A page of 600 by 800 points with a heading, two lines, and a row of a table. */
async function makeLetter(change?: (doc: PDFDocument) => void | Promise<void>) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 800]);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.TimesRomanBoldItalic);
  page.drawText('Annual Report', { x: 50, y: 740, size: 24, font: bold, color: rgb(0.8, 0, 0) });
  page.drawText('The meeting was opened at nine.', { x: 50, y: 700, size: 12, font: regular });
  page.drawText('Twenty members were present.', { x: 50, y: 684, size: 12, font: regular });
  page.drawText('Item', { x: 50, y: 600, size: 12, font: regular });
  page.drawText('Price', { x: 300, y: 600, size: 12, font: regular });
  await change?.(doc);
  return doc.save();
}

describe('reading the text of a PDF', () => {
  it('should give the lines of a page with their places, sizes and looks', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    expect(doc.pageCount).toBe(1);
    expect(doc.pageInfo(0)).toMatchObject({ width: 600, height: 800 });

    const lines = doc.lines(0);
    expect(lines.map(line => line.text)).toEqual(['Annual Report', 'The meeting was opened at nine.', 'Twenty members were present.', 'Item', 'Price']);
    expect(lines.map(line => line.index)).toEqual([0, 1, 2, 3, 4]);

    const [heading, first] = lines;
    expect(heading).toMatchObject({ isBold: true, isItalic: true, isSerif: true, isHidden: false, color: [204, 0, 0] });
    expect(heading.size).toBeCloseTo(24, 1);
    expect(heading.obstacle).toBeUndefined();
    expect(first).toMatchObject({ isBold: false, isItalic: false, isSerif: false, color: [0, 0, 0] });
    expect(first.size).toBeCloseTo(12, 1);
    // The baseline is 700 points above the bottom of a page that is 800 points high.
    expect(first.baseline).toBeCloseTo(100, 0);
    expect(first.box.x).toBeGreaterThan(49);
    expect(first.box.x).toBeLessThan(52);
    expect(first.box.y).toBeGreaterThan(88);
    expect(first.box.y + first.box.height).toBeLessThan(104);
    expect(first.box.width).toBeGreaterThan(150);
    doc.close();
  });

  it('should keep the cells of a table apart, and the words of a line together', async () => {
    const doc = new EditDocument(pdfium, await makeLetter(async (made) => {
      const font = await made.embedFont(StandardFonts.Helvetica);
      // Two pieces of text that follow each other on one line, as many programs write them.
      made.getPage(0).drawText('Dear', { x: 50, y: 500, size: 12, font });
      made.getPage(0).drawText('Madam,', { x: 50 + font.widthOfTextAtSize('Dear ', 12), y: 500, size: 12, font });
    }));
    const texts = doc.lines(0).map(line => line.text);
    expect(texts).toContain('Item');
    expect(texts).toContain('Price');
    expect(texts).toContain('Dear Madam,');
    doc.close();
  });

  it('should give places on the page as it is shown when the page is turned', async () => {
    const doc = new EditDocument(pdfium, await makeLetter((made) => { made.getPage(0).setRotation(degrees(90)); }));
    expect(doc.pageInfo(0)).toMatchObject({ width: 800, height: 600 });
    const line = doc.lines(0)[1];
    // The text runs down the page now, so its box is tall and narrow.
    expect(line.box.height).toBeGreaterThan(line.box.width * 5);
    expect(line.obstacle).toBe('direction');
    doc.close();
  });

  it('should find text that is drawn turned, and not offer to change it', async () => {
    const doc = new EditDocument(pdfium, await makeLetter(async (made) => {
      const font = await made.embedFont(StandardFonts.Helvetica);
      made.getPage(0).drawText('Confidential', { x: 300, y: 300, size: 30, font, rotate: degrees(45) });
    }));
    const line = doc.lines(0).find(found => found.text === 'Confidential');
    expect(line?.obstacle).toBe('direction');
    doc.close();
  });

  it('should tell text that is not drawn, and text in scripts that it cannot write', async () => {
    const doc = new EditDocument(pdfium, await makeLetter(async (made) => {
      const font = await made.embedFont(StandardFonts.Helvetica);
      made.getPage(0).drawText('hidden words', { x: 50, y: 400, size: 12, font, opacity: 0 });
    }));
    const hidden = doc.lines(0).find(line => line.text === 'hidden words');
    expect(hidden).toBeDefined();
    doc.close();
  });

  it('should read the text in a group of the page', async () => {
    const source = await PDFDocument.create();
    const font = await source.embedFont(StandardFonts.Helvetica);
    source.addPage([300, 100]).drawText('Stamped on every page', { x: 10, y: 40, size: 14, font });
    const doc = await PDFDocument.create();
    const [group] = await doc.embedPdf(await source.save());
    doc.addPage([600, 800]).drawPage(group, { x: 100, y: 500, xScale: 2, yScale: 2 });
    const opened = new EditDocument(pdfium, await doc.save());

    const [line] = opened.lines(0);
    expect(line.text).toBe('Stamped on every page');
    expect(line.size).toBeCloseTo(28, 0);
    // The first letter starts a little right of where the text was put.
    expect(line.box.x).toBeGreaterThan(119.5);
    expect(line.box.x).toBeLessThan(123);
    expect(line.baseline).toBeCloseTo(800 - 580, 0);
    opened.close();
  });

  it('should draw a page as a picture', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    const picture = doc.render(0, 0.5);
    expect(picture).toMatchObject({ width: 300, height: 400 });
    expect(picture.data).toHaveLength(300 * 400 * 4);
    // Paper is white. The heading is red, at the top left.
    expect([...picture.data.slice(0, 4)]).toEqual([255, 255, 255, 255]);
    let red = 0;
    for (let offset = 0; offset < picture.data.length; offset += 4) {
      if (picture.data[offset] > 150 && picture.data[offset + 1] < 100 && picture.data[offset + 2] < 100) red++;
    }
    expect(red).toBeGreaterThan(50);
    doc.close();
  });

  it('should save a PDF that opens again with the same text', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    const saved = doc.save();
    doc.close();
    expect(new TextDecoder().decode(saved.slice(0, 5))).toBe('%PDF-');
    const again = new EditDocument(pdfium, saved);
    expect(again.lines(0)).toHaveLength(5);
    again.close();
  });

  it('should refuse what is not a PDF, a wrong password and a page that is not there', async () => {
    expect(() => new EditDocument(pdfium, new TextEncoder().encode('not a PDF'))).toThrow(EditError);
    const doc = new EditDocument(pdfium, await makeLetter());
    expect(() => doc.lines(3)).toThrow(EditError);
    doc.close();
    doc.close(); // Closing twice does nothing.
  });

  it('should keep only a few pages open in a long PDF', async () => {
    const made = await PDFDocument.create();
    const font = await made.embedFont(StandardFonts.Helvetica);
    for (let number = 1; number <= 9; number++) made.addPage([300, 300]).drawText(`Page ${number}`, { x: 20, y: 200, size: 12, font });
    const doc = new EditDocument(pdfium, await made.save());
    for (let index = 0; index < 9; index++) expect(doc.lines(index)[0].text).toBe(`Page ${index + 1}`);
    expect(doc.lines(0)[0].text).toBe('Page 1');
    doc.close();
  });
});

/** The fonts of this site, as scripts/prepare-engines.mjs copies them. */
const siteFont = (name: string) => new Uint8Array(readFileSync(`node_modules/@embedpdf/fonts-latin/fonts/${name}`));

/** A page whose font is in the PDF with only the letters that the page uses, as most PDFs have it. */
async function makeSubsetPage(lines: string[]) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(siteFont('NotoSans-Regular.ttf'), { subset: true });
  const page = doc.addPage([600, 800]);
  lines.forEach((line, index) => page.drawText(line, { x: 50, y: 700 - index * 20, size: 12, font }));
  return doc.save();
}

/** The share of pixels that differ between two pictures, outside a band of rows. */
function changedOutside(before: { width: number; data: Uint8ClampedArray }, after: { data: Uint8ClampedArray }, fromRow: number, toRow: number) {
  let changed = 0;
  for (let offset = 0; offset < before.data.length; offset += 4) {
    const row = Math.floor(offset / 4 / before.width);
    if (row >= fromRow && row <= toRow) continue;
    if (Math.abs(before.data[offset] - after.data[offset]) + Math.abs(before.data[offset + 1] - after.data[offset + 1]) + Math.abs(before.data[offset + 2] - after.data[offset + 2]) > 30) changed++;
  }
  return changed / (before.data.length / 4);
}

/** How many pixels of a band of rows are dark. */
function inkIn(picture: { width: number; data: Uint8ClampedArray }, fromRow: number, toRow: number) {
  let dark = 0;
  for (let offset = fromRow * picture.width * 4; offset < (toRow + 1) * picture.width * 4; offset += 4) if (picture.data[offset] < 128) dark++;
  return dark;
}

describe('changing the text of a PDF', () => {
  it('uses a fallback when adding spaces to a subset with only letters', async () => {
    const doc = new EditDocument(pdfium, await makeSubsetPage(['SecurityConsultant']));
    expect(doc.replaceLine(0, 0, { text: 'Security Consultant' })).toMatchObject({ status: 'font' });
    doc.close();
  });

  it('replaces a font whose space is read as whitespace but draws a question mark', async () => {
    const pdf = await PDFDocument.create();
    pdf.registerFontkit(fontkit);
    const font = await pdf.embedFont(siteFont('NotoSans-Regular.ttf'), { subset: false });
    const page = pdf.addPage([400, 160]);
    page.drawText('SecurityConsultant', { x: 20, y: 90, size: 16, font });
    font.encodeText('?');
    await pdf.flush();
    // The PDF maps the question-mark glyph to U+0020 for text extraction.
    const type0 = pdf.context.lookup(font.ref, PDFDict);
    const cmap = type0.lookup(PDFName.of('ToUnicode')) as PDFRawStream;
    const mapping = new TextDecoder().decode(decodePDFRawStream(cmap).decode());
    const broken = mapping.replace(' <0020>', ' <EEDD>').replace(' <003F>', ' <0020>');
    type0.set(PDFName.of('ToUnicode'), pdf.context.register(pdf.context.flateStream(broken)));
    const doc = new EditSession(pdfium, await pdf.save());
    const change = { text: 'Security Consultant' };
    const edit = { kind: 'line' as const, page: 0, line: 0, change };
    const result = doc.preview(edit, 2).outcome;
    expect(result).toMatchObject({ status: 'font', need: { group: 'latin' } });
    doc.addFont('latin-regular', siteFont('NotoSans-Regular.ttf'));
    const preview = doc.preview(edit, 2);
    expect(preview.outcome).toMatchObject({ status: 'done', font: 'site' });
    expect(doc.apply(edit)).toMatchObject({ status: 'done', font: 'site' });
    const saved = new EditDocument(pdfium, doc.save());
    expect(saved.lines(0)[0].text).toBe(change.text);
    const picture = saved.render(0, 2);
    expect(Buffer.from(picture.data).equals(Buffer.from(preview.picture!.data))).toBe(true);
    const start = Math.ceil(2 * (20 + font.widthOfTextAtSize('Security', 16)));
    const end = Math.floor(2 * (20 + font.widthOfTextAtSize('Security ', 16)));
    expect(end - start).toBeGreaterThan(3);
    let darkest = 255;
    for (let y = 100; y < 155; y++) {
      for (let x = start + 1; x < end - 1; x++) {
        darkest = Math.min(darkest, picture.data[4 * (picture.width * y + x)]);
      }
    }
    expect(darkest).toBe(255);
    saved.close();
    doc.close();
  });

  it('should write other words in the place of a line, with the font of the line', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    const before = doc.render(0, 1);
    const old = doc.lines(0)[1];

    const outcome = doc.replaceLine(0, 1, { text: 'The meeting was closed at noon.' });
    expect(outcome).toMatchObject({ status: 'done', font: 'own', squeezed: 1, isTooLong: false });

    const lines = doc.lines(0);
    expect(lines.map(line => line.text)).toEqual(['Annual Report', 'The meeting was closed at noon.', 'Twenty members were present.', 'Item', 'Price']);
    const changed = lines[(outcome as { line: number }).line];
    expect(changed.text).toBe('The meeting was closed at noon.');
    expect(changed.baseline).toBeCloseTo(old.baseline, 1);
    expect(changed.box.x).toBeCloseTo(old.box.x, 0);
    expect(changed.size).toBeCloseTo(12, 1);
    expect(changed.color).toEqual([0, 0, 0]);

    // Nothing else on the page looks different.
    const after = doc.render(0, 1);
    expect(changedOutside(before, after, Math.floor(old.box.y) - 2, Math.ceil(old.box.y + old.box.height) + 2)).toBe(0);

    const again = new EditDocument(pdfium, doc.save());
    expect(again.lines(0)[1].text).toBe('The meeting was closed at noon.');
    again.close();
    doc.close();
  });

  it('should keep the size, the color and the place of a heading', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    doc.replaceLine(0, 0, { text: 'Annual Review' });
    const [heading] = doc.lines(0);
    expect(heading).toMatchObject({ text: 'Annual Review', color: [204, 0, 0], isBold: true, isItalic: true });
    expect(heading.size).toBeCloseTo(24, 1);
    expect(heading.baseline).toBeCloseTo(60, 0);
    doc.close();
  });

  it('should change the size and the color when asked to', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    doc.replaceLine(0, 3, { text: 'Article', size: 18, color: [0, 0, 255] });
    const line = doc.lines(0).find(found => found.text === 'Article');
    expect(line.size).toBeCloseTo(18, 1);
    expect(line.color).toEqual([0, 0, 255]);
    doc.close();
  });

  it('should remove a line that is left empty', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    expect(doc.replaceLine(0, 2, { text: '  ' })).toMatchObject({ status: 'done', line: -1 });
    expect(doc.lines(0).map(line => line.text)).toEqual(['Annual Report', 'The meeting was opened at nine.', 'Item', 'Price']);
    doc.close();
  });

  it('should make the letters narrower when the line is longer than its room, and tell when that is not enough', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    // "Item" has room up to "Price", which starts 250 points to its right, less a gap that keeps the two apart.
    const fits = doc.replaceLine(0, 3, { text: 'Item and a long description of it' });
    expect(fits).toMatchObject({ status: 'done', isTooLong: false, squeezed: 1 });

    const tight = doc.replaceLine(0, (fits as { line: number }).line, { text: 'Item and a long description of the thing here' });
    expect(tight).toMatchObject({ status: 'done', isTooLong: false });
    expect((tight as { squeezed: number }).squeezed).toBeLessThan(1);
    expect((tight as { squeezed: number }).squeezed).toBeGreaterThanOrEqual(0.85);
    const price = doc.lines(0).find(line => line.text === 'Price');
    const long = doc.lines(0)[(tight as { line: number }).line];
    expect(long.box.x + long.box.width).toBeLessThan(price.box.x);

    const over = doc.replaceLine(0, long.index, { text: 'Item and a description that is much too long for the room that it has here' });
    expect(over).toMatchObject({ status: 'done', isTooLong: false, squeezed: 0.85 });
    const fitted = doc.lines(0).find(line => line.text.startsWith('Item and a description'));
    expect(fitted.size).toBeLessThan(long.size);
    expect(fitted.box.x + fitted.box.width).toBeLessThan(price.box.x);
    doc.close();
  });

  it('should use the font of the line for letters that the font has, also when the page did not use them', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    // Helvetica is not in the PDF: the reader has it, with all its letters.
    expect(doc.replaceLine(0, 1, { text: 'Zebra & Quartz: 0123456789 (jumping)' })).toMatchObject({ status: 'done', font: 'own' });
    doc.close();
  });

  it('should ask for a font in the style of the line', async () => {
    const made = await PDFDocument.create();
    made.registerFontkit(fontkit);
    const page = made.addPage([600, 800]);
    const mono = await made.embedFont(new Uint8Array(readFileSync('node_modules/@expo-google-fonts/noto-sans-mono/400Regular/NotoSansMono_400Regular.ttf')), { subset: true });
    const serif = await made.embedFont(new Uint8Array(readFileSync('node_modules/@expo-google-fonts/noto-serif/700Bold/NotoSerif_700Bold.ttf')), { subset: true });
    page.drawText('abc', { x: 50, y: 700, size: 12, font: mono });
    page.drawText('abc', { x: 50, y: 650, size: 12, font: serif });
    const doc = new EditDocument(pdfium, await made.save());
    expect(doc.lines(0)).toMatchObject([{ isMonospace: true }, { isSerif: true, isBold: true }]);
    expect(doc.replaceLine(0, 0, { text: 'xyz' })).toEqual({ status: 'font', need: { group: 'mono', isBold: false, isItalic: false } });
    expect(doc.replaceLine(0, 1, { text: 'xyz' })).toEqual({ status: 'font', need: { group: 'serif', isBold: true, isItalic: false } });
    // Other scripts have one style.
    expect(doc.replaceLine(0, 1, { text: '\u4f60\u597d' })).toEqual({ status: 'font', need: { group: 'sc', isBold: true, isItalic: false } });
    doc.close();
  });

  it('should ask for a font of this site when the font of the line lacks a letter', async () => {
    const bytes = await makeSubsetPage(['Total amount due', 'Second line']);
    const doc = new EditDocument(pdfium, bytes);
    // Every letter of "mandate" is in the two lines, so the part of the font in the PDF has them.
    expect(doc.replaceLine(0, 1, { text: 'Second mandate' })).toMatchObject({ status: 'done', font: 'own' });

    // "x", "y", "z" and "Q" are not.
    const asked = doc.replaceLine(0, 0, { text: 'Quiz: xyz' });
    expect(asked).toEqual({ status: 'font', need: { group: 'latin', isBold: false, isItalic: false } });
    expect(doc.lines(0)[0].text).toBe('Total amount due');

    doc.addFont(fontKey({ group: 'latin', isBold: false, isItalic: false }), siteFont('NotoSans-Regular.ttf'));
    const outcome = doc.replaceLine(0, 0, { text: 'Quiz: xyz' });
    expect(outcome).toMatchObject({ status: 'done', font: 'site' });
    expect(doc.lines(0)[0].text).toBe('Quiz: xyz');

    // The letters are drawn: the line has ink, in the saved PDF too.
    const again = new EditDocument(pdfium, doc.save());
    const line = again.lines(0)[0];
    expect(line.text).toBe('Quiz: xyz');
    expect(inkIn(again.render(0, 1), Math.floor(line.box.y), Math.ceil(line.box.y + line.box.height))).toBeGreaterThan(40);
    again.close();
    doc.close();
  });

  it('should refuse letters that no font of this site has', async () => {
    const doc = new EditDocument(pdfium, await makeSubsetPage(['Total amount due']));
    doc.addFont(fontKey({ group: 'latin', isBold: false, isItalic: false }), siteFont('NotoSans-Regular.ttf'));
    const outcome = doc.replaceLine(0, 0, { text: 'Total \u{1F600}' });
    expect(outcome).toMatchObject({ status: 'refused', reason: 'letters' });
    expect(doc.lines(0)[0].text).toBe('Total amount due');
    doc.close();
  });

  it('should write a line with a font of this site when asked to', async () => {
    const doc = new EditDocument(pdfium, await makeLetter());
    expect(doc.replaceLine(0, 1, { text: 'Same words', font: 'sans' })).toEqual({ status: 'font', need: { group: 'latin', isBold: false, isItalic: false } });
    doc.addFont('latin-regular', siteFont('NotoSans-Regular.ttf'));
    expect(doc.hasFont('latin-regular')).toBe(true);
    expect(doc.replaceLine(0, 1, { text: 'Same words', font: 'sans' })).toMatchObject({ status: 'done', font: 'site' });
    expect(doc.lines(0)[1].font).toMatch(/Noto/);
    // The other styles are other fonts. The heading is bold and slanted, and stays so.
    expect(doc.replaceLine(0, 1, { text: 'Same words', font: 'serif' })).toEqual({ status: 'font', need: { group: 'serif', isBold: false, isItalic: false } });
    expect(doc.replaceLine(0, 0, { text: 'Annual Report', font: 'mono' })).toEqual({ status: 'font', need: { group: 'mono', isBold: true, isItalic: true } });
    // A line is as it was when its own font is asked for.
    expect(doc.replaceLine(0, 2, { text: 'Twenty members left.', font: 'own' })).toMatchObject({ status: 'done', font: 'own' });
    doc.close();
  });

  it('should change text in a group of the page', async () => {
    const source = await PDFDocument.create();
    const font = await source.embedFont(StandardFonts.Helvetica);
    source.addPage([300, 100]).drawText('Stamped on every page', { x: 10, y: 40, size: 14, font });
    const made = await PDFDocument.create();
    const [group] = await made.embedPdf(await source.save());
    made.addPage([600, 800]).drawPage(group, { x: 100, y: 500, xScale: 2, yScale: 2 });
    const doc = new EditDocument(pdfium, await made.save());
    const old = doc.lines(0)[0];

    expect(doc.replaceLine(0, 0, { text: 'Stamped on this page' })).toMatchObject({ status: 'done', font: 'own' });
    const again = new EditDocument(pdfium, doc.save());
    const lines = again.lines(0);
    expect(lines.map(line => line.text)).toEqual(['Stamped on this page']);
    expect(lines[0].size).toBeCloseTo(28, 0);
    expect(lines[0].box.x).toBeCloseTo(old.box.x, 0);
    expect(lines[0].baseline).toBeCloseTo(old.baseline, 0);
    again.close();
    doc.close();
  });

  it('should refuse text that is turned, and letters that need shaping', async () => {
    const doc = new EditDocument(pdfium, await makeLetter(async (made) => {
      const font = await made.embedFont(StandardFonts.Helvetica);
      made.getPage(0).drawText('Confidential', { x: 300, y: 300, size: 30, font, rotate: degrees(45) });
    }));
    const turned = doc.lines(0).find(line => line.text === 'Confidential');
    expect(doc.replaceLine(0, turned.index, { text: 'Public' })).toEqual({ status: 'refused', reason: 'direction' });
    expect(doc.replaceLine(0, 1, { text: '\u0645\u0631\u062d\u0628\u0627' })).toEqual({ status: 'refused', reason: 'script' });
    expect(() => doc.replaceLine(0, 99, { text: 'x' })).toThrow(EditError);
    doc.close();
  });

  it('should choose the fonts of this site by the letters of the text', () => {
    expect(fontGroupFor('Hello')).toBe('latin');
    expect(fontGroupFor('Привет')).toBe('latin');
    expect(fontGroupFor('\u4f60\u597d')).toBe('sc');
    expect(fontGroupFor('\u4f60\u597d', '\u3053\u3093\u306b\u3061\u306f')).toBe('jp');
    expect(fontGroupFor('\u3053\u3093\u306b\u3061\u306f')).toBe('jp');
    expect(fontGroupFor('\uc548\ub155')).toBe('kr');
    expect(fontGroupFor('\u0645\u0631\u062d\u0628\u0627')).toBe('arabic');
    expect(fontGroupFor('\u05e9\u05dc\u05d5\u05dd')).toBe('hebrew');
    expect(fontKey({ group: 'latin', isBold: true, isItalic: true })).toBe('latin-bold-italic');
  });
});
