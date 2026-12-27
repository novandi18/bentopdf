import { describe, it, expect, beforeAll, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import UPNG from '@pdf-lib/upng';
import { init } from '@embedpdf/pdfium';
import { EditDocument, type Pdfium, type Picture } from '@/js/edit/edit-engine';
import { changedShare, EditSession } from '@/js/edit/edit-session';

let pdfium: Pdfium;
const noto = () => new Uint8Array(readFileSync('node_modules/@embedpdf/fonts-latin/fonts/NotoSans-Regular.ttf'));

beforeAll(async () => {
  const wasm = readFileSync('node_modules/@embedpdf/pdfium/dist/pdfium.wasm');
  pdfium = await init({ wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) } as any);
  pdfium.PDFiumExt_Init();
});
afterEach(() => vi.restoreAllMocks());

async function makePages() {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const subset = await doc.embedFont(noto(), { subset: true });
  const first = doc.addPage([400, 300]);
  first.drawText('First line', { x: 40, y: 250, size: 12, font });
  first.drawText('Second line', { x: 40, y: 230, size: 12, font });
  first.drawText('Total amount', { x: 40, y: 200, size: 12, font: subset });
  doc.addPage([400, 300]).drawText('Other page', { x: 40, y: 250, size: 12, font });
  return doc.save();
}

const texts = (session: EditSession, page = 0) => session.lines(page).map(line => line.text);
const change = (page: number, line: number, text: string) => ({ kind: 'line' as const, page, line, change: { text } });

describe('a session of changes to a PDF', () => {
  it('previews the exported pixels without committing the draft or losing earlier edits', async () => {
    const session = new EditSession(pdfium, await makePages());
    session.apply(change(0, 0, 'Updated heading'));
    const edit = {
      kind: 'line' as const, page: 0, line: 1,
      change: { text: 'A longer line that has to fit safely before the right margin of this page.', size: 18, color: [20, 60, 180] as [number, number, number] },
    };
    const draft = session.preview(edit, 1.5);
    expect(draft.outcome).toMatchObject({ status: 'done', fittedSize: expect.any(Number) });
    expect(session.count).toBe(1);
    expect(texts(session).slice(0, 2)).toEqual(['Updated heading', 'Second line']);
    expect(session.apply(edit)).toEqual(draft.outcome);
    const exported = new EditDocument(pdfium, session.save());
    expect(changedShare(draft.picture, exported.render(0, 1.5), [])).toBe(0);
    expect(exported.lines(0)[1].color).toEqual([20, 60, 180]);
    exported.close();
    session.close();
  });

  it('rejects text that would be clipped even at the minimum font size', async () => {
    const session = new EditSession(pdfium, await makePages());
    expect(session.apply(change(0, 0, 'W'.repeat(200)))).toEqual({ status: 'refused', reason: 'overflow' });
    expect(session.count).toBe(0);
    expect(texts(session)[0]).toBe('First line');
    session.close();
  });

  it('should make changes one after the other, and count them', async () => {
    const session = new EditSession(pdfium, await makePages());
    expect(session.pageCount).toBe(2);
    expect(session.sizes()).toEqual([{ width: 400, height: 300 }, { width: 400, height: 300 }]);
    expect(session.pageInfo(1)).toMatchObject({ width: 400, height: 300 });
    expect(session.render(0, 0.5)).toMatchObject({ width: 200, height: 150 });

    expect(session.apply(change(0, 0, 'Line one'))).toMatchObject({ status: 'done', line: 0 });
    expect(session.apply(change(1, 0, 'Page two'))).toMatchObject({ status: 'done' });
    expect(session.apply(change(0, 1, 'Line two'))).toMatchObject({ status: 'done' });
    expect(session.count).toBe(3);
    expect(texts(session)).toEqual(['Line one', 'Line two', 'Total amount']);
    expect(texts(session, 1)).toEqual(['Page two']);
    session.close();
  });

  it('should take changes back in the order in which they were made', async () => {
    const session = new EditSession(pdfium, await makePages());
    session.apply(change(0, 0, 'Line one'));
    session.apply(change(1, 0, 'Page two'));
    session.apply(change(0, 1, 'Line two'));

    expect(session.undo()).toBe(0);
    expect(texts(session)).toEqual(['Line one', 'Second line', 'Total amount']);
    expect(texts(session, 1)).toEqual(['Page two']);
    expect(session.undo()).toBe(1);
    expect(texts(session, 1)).toEqual(['Other page']);
    expect(session.undo()).toBe(0);
    expect(texts(session)).toEqual(['First line', 'Second line', 'Total amount']);
    expect(session.undo()).toBeNull();
    expect(session.count).toBe(0);
    session.close();
  });

  it('should keep the fonts of this site for the changes that are made again', async () => {
    const session = new EditSession(pdfium, await makePages());
    const quiz = change(0, 2, 'Quiz: xyz');
    expect(session.apply(quiz)).toEqual({ status: 'font', need: { group: 'latin', isBold: false, isItalic: false } });
    expect(session.count).toBe(0);

    session.addFont('latin-regular', noto());
    session.addFont('latin-regular', noto()); // Twice is once.
    expect(session.apply(quiz)).toMatchObject({ status: 'done', font: 'site' });
    session.apply(change(0, 0, 'Line one'));
    session.undo();
    expect(texts(session)).toEqual(['First line', 'Second line', 'Quiz: xyz']);

    const saved = new EditDocument(pdfium, session.save());
    expect(saved.lines(0).map(line => line.text)).toEqual(['First line', 'Second line', 'Quiz: xyz']);
    saved.close();
    session.close();
  });

  it('should not count a change that was refused', async () => {
    const session = new EditSession(pdfium, await makePages());
    expect(session.apply(change(0, 0, '\u0645\u0631\u062d\u0628\u0627'))).toEqual({ status: 'refused', reason: 'script' });
    expect(session.count).toBe(0);
    expect(texts(session)).toEqual(['First line', 'Second line', 'Total amount']);
    session.close();
  });

  it('should take a change back that changed how the rest of the page looks', async () => {
    const session = new EditSession(pdfium, await makePages());
    session.apply(change(0, 1, 'Line two'));
    const render = EditDocument.prototype.render;
    let calls = 0;
    vi.spyOn(EditDocument.prototype, 'render').mockImplementation(function (this: EditDocument, page: number, scale: number) {
      const picture = render.call(this, page, scale) as Picture;
      // After the change, a block at the bottom of the page is gone.
      if (++calls === 2) picture.data.fill(0, picture.data.length / 2);
      return picture;
    });

    expect(session.apply(change(0, 0, 'Line one'))).toEqual({ status: 'refused', reason: 'page' });
    expect(session.count).toBe(1);
    expect(texts(session)).toEqual(['First line', 'Line two', 'Total amount']);
    session.close();
  });

  it('should open the PDF anew when a change breaks down in the middle', async () => {
    const session = new EditSession(pdfium, await makePages());
    session.apply(change(0, 0, 'Line one'));
    vi.spyOn(EditDocument.prototype, 'replaceLine').mockImplementationOnce(() => { throw new Error('out of memory'); });
    expect(() => session.apply(change(0, 1, 'Line two'))).toThrow('out of memory');
    expect(texts(session)).toEqual(['Line one', 'Second line', 'Total amount']);
    expect(session.count).toBe(1);
    session.close();
  });
});

describe('comparing a page before and after a change', () => {
  const picture = (width: number, height: number, paint?: (data: Uint8ClampedArray) => void): Picture => {
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    paint?.(data);
    return { width, height, data };
  };
  const darken = (x: number, y: number, width: number) => (data: Uint8ClampedArray) => data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);

  it('should count the pixels that differ outside the boxes', () => {
    const before = picture(10, 10);
    expect(changedShare(before, picture(10, 10), [])).toBe(0);
    expect(changedShare(before, picture(10, 10, darken(5, 5, 10)), [])).toBeCloseTo(0.01);
    expect(changedShare(before, picture(10, 10, darken(5, 5, 10)), [{ x: 4, y: 4, width: 2, height: 2 }])).toBe(0);
    expect(changedShare(before, picture(10, 10, darken(5, 5, 10)), [{ x: 0, y: 0, width: 2, height: 2 }])).toBeCloseTo(0.01);
  });

  it('should not count the soft edges of letters', () => {
    const before = picture(10, 10);
    const after = picture(10, 10, (data) => { data[0] = 240; data[1] = 240; data[2] = 240; });
    expect(changedShare(before, after, [])).toBe(0);
  });

  it('should take pictures of other sizes as wholly different', () => {
    expect(changedShare(picture(10, 10), picture(10, 12), [])).toBe(1);
  });

  it('should take the boxes at the scale of the pictures', () => {
    const before = picture(20, 20);
    const after = picture(20, 20, darken(10, 10, 20));
    expect(changedShare(before, after, [{ x: 4, y: 4, width: 2, height: 2 }], 2)).toBe(0);
    expect(changedShare(before, after, [{ x: 4, y: 4, width: 2, height: 2 }], 1)).toBeGreaterThan(0);
  });
});

describe('the fonts of a session', () => {
  it('should make a font part of the PDF only for a change that needs it, and take it out with that change', async () => {
    const bytes = await makePages();
    const session = new EditSession(pdfium, bytes);
    session.addFont('latin-regular', noto());
    // The font of this line can write the new text itself.
    expect(session.apply(change(0, 0, 'First row'))).toMatchObject({ status: 'done', font: 'own' });
    const plain = session.save().length;
    expect(plain).toBeLessThan(bytes.length + 20_000);

    // This line has a font with only its own letters, so the font of this site is needed. All of it is put into the PDF.
    expect(session.apply(change(0, 2, 'Total sum of money'))).toMatchObject({ status: 'done', font: 'site' });
    expect(session.save().length).toBeGreaterThan(plain + 100_000);
    session.undo();
    expect(session.save().length).toBeLessThan(plain + 20_000);
    session.close();
  });

  it('should not leave a font in the PDF that could not write the text', async () => {
    const bytes = await makePages();
    const session = new EditSession(pdfium, bytes);
    session.addFont('latin-regular', noto());
    expect(session.apply(change(0, 2, 'Total \u{1F600}'))).toMatchObject({ status: 'refused', reason: 'letters' });
    expect(session.count).toBe(0);
    expect(session.save().length).toBeLessThan(bytes.length + 20_000);
    session.close();
  });
});

/** A page that is one picture: gray paper with a line of dark blue blocks for letters, as a scanner would give it. */
async function makeScan() {
  const width = 600;
  const height = 400;
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // The "letters" are 100 to 500 from the left, and 180 to 200 from the top.
      const isInk = y >= 180 && y < 200 && x >= 100 && x < 500 && Math.floor(x / 10) % 2 === 0;
      pixels.set(isInk ? [20, 40, 120, 255] : [225, 220, 215, 255], (y * width + x) * 4);
    }
  }
  const doc = await PDFDocument.create();
  const page = doc.addPage([300, 200]);
  page.drawImage(await doc.embedPng(new Uint8Array(UPNG.encode([pixels.buffer], width, height, 0))), { x: 0, y: 0, width: 300, height: 200 });
  return doc.save();
}

/** The color of a pixel of a picture of the page, at a place in points. */
const colorAt = (picture: Picture, scale: number, x: number, y: number) => {
  const offset = (Math.round(y * scale) * picture.width + Math.round(x * scale)) * 4;
  return [...picture.data.slice(offset, offset + 3)];
};

describe('changing the text of a scan', () => {
  // The line of "letters" is 50 to 250 points from the left, and 90 to 100 from the top.
  const cover = (text: string) => ({
    kind: 'cover' as const,
    page: 0,
    cover: { box: { x: 46, y: 87, width: 208, height: 16 }, from: { x: 50, y: 100 }, to: { x: 250, y: 100 }, text, oldText: 'Total amount due today', size: 14 },
  });

  it('should paint over the old text with the paper around it, and write the new text in the color of its ink', async () => {
    const session = new EditSession(pdfium, await makeScan());
    expect(session.lines(0)).toEqual([]);
    expect(colorAt(session.render(0, 2), 2, 52, 95)).toEqual([20, 40, 120]);

    const asked = session.apply(cover('Total amount paid today'));
    expect(asked).toEqual({ status: 'font', need: { group: 'serif', isBold: false, isItalic: false } });
    session.addFont('serif-regular', new Uint8Array(readFileSync('node_modules/@expo-google-fonts/noto-serif/400Regular/NotoSerif_400Regular.ttf')));
    const outcome = session.apply(cover('Total amount paid today'));
    expect(outcome).toMatchObject({ status: 'done', font: 'site', isTooLong: false });

    const [line] = session.lines(0);
    expect(line.text).toBe('Total amount paid today');
    expect(line.baseline).toBeCloseTo(100, 0);
    expect(line.size).toBeCloseTo(14, 1);
    // The ink of the scan, a little softened at the edges of its letters.
    expect(line.color[2]).toBeGreaterThan(line.color[0] + 60);
    // As wide as the old text was: from 50 to 250 points.
    expect(line.box.x).toBeGreaterThan(49);
    expect(line.box.x + line.box.width).toBeGreaterThan(240);
    expect(line.box.x + line.box.width).toBeLessThan(270);

    // The blocks are gone: between the new letters there is paper, as around the line.
    const picture = session.render(0, 2);
    expect(colorAt(picture, 2, 30, 95)).toEqual([225, 220, 215]);
    expect(colorAt(picture, 2, 48, 89)).toEqual([225, 220, 215]);
    let blocks = 0;
    for (let x = 51; x < 250; x += 10) if (colorAt(picture, 2, x + 2.5, 91).join() === '20,40,120') blocks++;
    expect(blocks).toBeLessThan(3);

    const saved = new EditDocument(pdfium, session.save());
    expect(saved.lines(0)[0].text).toBe('Total amount paid today');
    saved.close();
    session.close();
  });

  it('should take the change back, and make it again with the same paint', async () => {
    const session = new EditSession(pdfium, await makeScan());
    session.addFont('serif-regular', new Uint8Array(readFileSync('node_modules/@expo-google-fonts/noto-serif/400Regular/NotoSerif_400Regular.ttf')));
    session.apply(cover('First'));
    const first = session.render(0, 1);
    session.apply({ ...cover('Second'), cover: { ...cover('Second').cover, oldText: 'First' } });
    expect(session.undo()).toBe(0);
    expect(session.lines(0).map(line => line.text)).toEqual(['First']);
    expect(changedShare(first, session.render(0, 1), [])).toBe(0);
    session.undo();
    expect(session.lines(0)).toEqual([]);
    expect(colorAt(session.render(0, 2), 2, 52, 95)).toEqual([20, 40, 120]);
    session.close();
  });

  it('should only paint over the old text when no new text is given', async () => {
    const session = new EditSession(pdfium, await makeScan());
    expect(session.apply(cover(''))).toMatchObject({ status: 'done', line: -1 });
    expect(session.lines(0)).toEqual([]);
    expect(colorAt(session.render(0, 2), 2, 52, 95)).toEqual([225, 220, 215]);
    session.close();
  });

  it('should refuse scripts that it cannot write, and letters that the font lacks', async () => {
    const session = new EditSession(pdfium, await makeScan());
    expect(session.apply(cover('\u0645\u0631\u062d\u0628\u0627'))).toEqual({ status: 'refused', reason: 'script' });
    session.addFont('serif-regular', new Uint8Array(readFileSync('node_modules/@expo-google-fonts/noto-serif/400Regular/NotoSerif_400Regular.ttf')));
    expect(session.apply(cover('Total \u{1F600}'))).toMatchObject({ status: 'refused', reason: 'letters' });
    expect(session.count).toBe(0);
    session.close();
  });
});

/**
 * Pages that draw the same group, a letterhead, each at another height. Or each its own
 * copy of it, which looks the same.
 */
async function makeLetterhead(isShared = true) {
  const source = await PDFDocument.create();
  source.addPage([300, 100]).drawText('Stamped on every page', { x: 10, y: 40, size: 14, font: await source.embedFont(StandardFonts.Helvetica) });
  const head = await source.save();
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let [group] = await doc.embedPdf(head);
  for (let index = 0; index < 3; index++) {
    if (!isShared && index) [group] = await doc.embedPdf(head);
    const page = doc.addPage([600, 800]);
    page.drawPage(group, { x: 100, y: 500 + index * 20 });
    page.drawText(`Page ${index + 1}`, { x: 100, y: 300, size: 12, font });
  }
  return doc.save();
}

describe('text of a group that several pages draw', () => {
  it('should tell the other pages that lost the text, and how to write the new text on them', async () => {
    const session = new EditSession(pdfium, await makeLetterhead());
    const [old] = session.lines(0);
    expect(old).toMatchObject({ text: 'Stamped on every page', isInGroup: true });
    expect(session.lines(0)[1].isInGroup).toBeUndefined();

    const outcome = session.apply(change(0, 0, 'Stamped on all pages'));
    if (outcome.status !== 'done') throw new Error('The line was not changed.');
    expect(outcome.shared.pages).toEqual([1, 2]);
    expect(outcome.shared.edits).toEqual([
      { kind: 'copy', page: 1, from: { page: 0, line: outcome.line }, shift: { x: 0, y: -20 } },
      { kind: 'copy', page: 2, from: { page: 0, line: outcome.line }, shift: { x: 0, y: -40 } },
    ]);
    // The old text is gone from all of them, and the new text is on the first page only.
    expect([0, 1, 2].map(page => texts(session, page).sort())).toEqual([['Page 1', 'Stamped on all pages'], ['Page 2'], ['Page 3']]);

    for (const edit of outcome.shared.edits) expect(session.apply(edit)).toMatchObject({ status: 'done' });
    expect(session.count).toBe(3);
    const check = (opened: { lines(page: number): { text: string; box: { x: number }; baseline: number; size: number }[] }) => {
      [0, 1, 2].forEach((page) => {
        const line = opened.lines(page).find(found => found.text === 'Stamped on all pages');
        expect(opened.lines(page)).toHaveLength(2);
        expect(line.box.x).toBeCloseTo(old.box.x, 0);
        expect(line.baseline).toBeCloseTo(old.baseline - page * 20, 0);
        expect(line.size).toBeCloseTo(14, 1);
      });
    };
    check(session);
    const saved = new EditDocument(pdfium, session.save());
    check(saved);
    saved.close();

    // Each of them is a change that is taken back on its own.
    expect(session.undo()).toBe(2);
    expect(session.undo()).toBe(1);
    expect(session.undo()).toBe(0);
    expect([0, 1, 2].map(page => texts(session, page))).toEqual([
      ['Stamped on every page', 'Page 1'], ['Stamped on every page', 'Page 2'], ['Stamped on every page', 'Page 3'],
    ]);
    session.close();
  });

  it('should tell the other pages when the text is removed, with nothing to write on them', async () => {
    const session = new EditSession(pdfium, await makeLetterhead());
    const outcome = session.apply(change(0, 0, ''));
    expect(outcome).toMatchObject({ status: 'done', line: -1, shared: { pages: [1, 2], edits: [] } });
    expect([0, 1, 2].map(page => texts(session, page))).toEqual([['Page 1'], ['Page 2'], ['Page 3']]);
    session.close();
  });

  it('should change only the page when the other pages have their own group with the same text', async () => {
    const session = new EditSession(pdfium, await makeLetterhead(false));
    const outcome = session.apply(change(0, 0, 'Stamped on this page'));
    expect(outcome).toMatchObject({ status: 'done' });
    expect(outcome).not.toHaveProperty('shared');
    expect([1, 2].map(page => texts(session, page))).toEqual([['Stamped on every page', 'Page 2'], ['Stamped on every page', 'Page 3']]);
    session.close();
  });
});
