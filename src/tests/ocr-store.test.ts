import { describe, it, expect } from 'vitest';
import { hashContent, packPage, unpackPage } from '@/js/ocr/store';
import type { OcrPage } from '@/js/ocr/types';

// -------------------- HELPERS --------------------
const PAGE: OcrPage = {
  pageIndex: 4,
  width: 2480,
  height: 3508,
  imageToPdf: [0.24, 0, 0, -0.24, 0, 841.89],
  orientation: 90,
  skew: -1.25,
  view: [0, 0, 595.28, 841.89],
  rotation: 0,
  lines: [
    {
      words: [
        { text: 'Größe', confidence: 91.26, box: { x0: 100.04, y0: 200, x1: 300, y1: 250.06 } },
        { text: '世界', confidence: 55, box: { x0: 320, y0: 200, x1: 500, y1: 250 }, corrected: true },
      ],
      box: { x0: 100, y0: 200, x1: 500, y1: 250 },
      baseline: { x0: 100, y0: 240, x1: 500, y1: 242 },
      ascent: 40,
      descent: 8,
      paragraph: 2,
    },
    {
      words: [{ text: '"quoted" \\ text', confidence: 80, box: { x0: 100, y0: 300, x1: 400, y1: 350 } }],
      box: { x0: 100, y0: 300, x1: 400, y1: 350 },
      baseline: { x0: 100, y0: 340, x1: 400, y1: 340 },
      ascent: 38,
      paragraph: 3,
    },
  ],
};

const pack = (page = PAGE) => packPage(page, 'paddle', ['eng', 'deu'], 1234);

// -------------------- TESTS --------------------
describe('Stored words of a recognized page', () => {
  it('should give back the words, where they are, and what was corrected', () => {
    const stored = unpackPage(pack(), 4);
    expect(stored.engine).toBe('paddle');
    expect(stored.languages).toEqual(['eng', 'deu']);
    expect(stored.layerHash).toBe(1234);
    expect(stored.page).toEqual({
      ...PAGE,
      lines: [
        {
          ...PAGE.lines[0],
          words: [
            // Places are kept to a tenth of a pixel.
            { text: 'Größe', confidence: 91.3, box: { x0: 100, y0: 200, x1: 300, y1: 250.1 } },
            PAGE.lines[0].words[1],
          ],
        },
        PAGE.lines[1],
      ],
    });
  });

  it('should keep how the picture lies on the page exactly', () => {
    const matrix = [0.123456789, 0.000001234, -0.5, -0.24, 12.3456789, 841.89] as OcrPage['imageToPdf'];
    const { page } = unpackPage(pack({ ...PAGE, imageToPdf: matrix }), 0);
    page.imageToPdf.forEach((value, index) => expect(value).toBeCloseTo(matrix[index], 6));
  });

  it('should put the page where it is in the document now', () => {
    expect(unpackPage(pack(), 9).page.pageIndex).toBe(9);
  });

  it('should leave out what a page does not have', () => {
    const { view, rotation, ...bare } = PAGE;
    const { page } = unpackPage(pack(bare), 4);
    expect(page).not.toHaveProperty('view');
    expect(page).not.toHaveProperty('rotation');
    expect(page.lines[1]).not.toHaveProperty('descent');
    expect(page.lines[1].words[0]).not.toHaveProperty('corrected');
  });

  it('should keep the parts of the page, the tables, and the cell of each line of a table', () => {
    const [first, second] = PAGE.lines;
    const laidOut: OcrPage = {
      ...PAGE,
      tables: [{ box: { x0: 90.04, y0: 290, x1: 410, y1: 360 }, rows: 1, columns: 2 }],
      lines: [{ ...first, block: 0 }, { ...second, block: 1, cell: { table: 0, row: 0, column: 1 } }],
    };
    const { page } = unpackPage(pack(laidOut), 4);
    expect(page.tables).toEqual([{ box: { x0: 90, y0: 290, x1: 410, y1: 360 }, rows: 1, columns: 2 }]);
    expect(page.lines.map((line) => line.block)).toEqual([0, 1]);
    expect(page.lines[0].cell).toBeUndefined();
    expect(page.lines[1].cell).toEqual({ table: 0, row: 0, column: 1 });
  });

  it('should keep a page that was looked at and has no table apart from one that was not', () => {
    expect(unpackPage(pack({ ...PAGE, tables: [] }), 4).page.tables).toEqual([]);
    expect('tables' in unpackPage(pack(), 4).page).toBe(false);
    // Nothing is added to the lines of a page without parts.
    expect(JSON.parse(pack()).l[0]).toHaveLength(6);
  });

  it('should keep the cell of a line that has no part of the page', () => {
    const [first] = PAGE.lines;
    const made: OcrPage = { ...PAGE, lines: [{ ...first, cell: { table: 0, row: 2, column: 3 } }], tables: [{ box: first.box, rows: 3, columns: 4 }] };
    const [line] = unpackPage(pack(made), 4).page.lines;
    expect(line.cell).toEqual({ table: 0, row: 2, column: 3 });
    expect('block' in line).toBe(false);
  });

  it('should not read a page whose tables are damaged', () => {
    const packed = JSON.parse(pack({ ...PAGE, tables: [{ box: PAGE.lines[0].box, rows: 1, columns: 1 }] }));
    packed.t = [[1, 2, 'three']];
    expect(unpackPage(JSON.stringify(packed), 4)).toBeNull();
  });

  it('should be much smaller than the words as they are in memory', () => {
    expect(pack().length).toBeLessThan(JSON.stringify(PAGE).length * 0.6);
  });

  it.each([
    ['text that is not JSON', 'not json'],
    ['nothing', 'null'],
    ['a newer version', pack().replace('"v":1', '"v":2')],
    ['an unknown engine', pack().replace('"e":"paddle"', '"e":"other"')],
    ['a size that is not two numbers', pack().replace('"s":[2480,3508]', '"s":[2480]')],
    ['a line that is not a list', pack().replace('"l":[[', '"l":[{"a":1},[')],
    ['a box with a missing number', pack().replace('[[100,200,500,250]', '[[100,200,500]')],
    ['a word without a place', pack().replace('["世界",55,320,200,500,250,1]', '["世界",55]')],
    ['a word whose text is a number', pack().replace('"世界"', '7')],
  ])('should give nothing for %s', (_, text) => {
    expect(unpackPage(text, 0)).toBeNull();
  });

  it('should use what is usual for values that are damaged but not needed', () => {
    const text = pack().replace('"o":90', '"o":45').replace('"k":-1.25', '"k":"x"').replace('"g":["eng","deu"]', '"g":"eng"').replace('"h":1234', '"h":"x"');
    const stored = unpackPage(text, 0);
    expect(stored.page.orientation).toBe(0);
    expect(stored.page.skew).toBe(0);
    expect(stored.languages).toEqual([]);
    expect(stored.layerHash).toBe(-1);
  });
});

describe('Number of the content of a text layer', () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it('should be the same for the same bytes, and differ when one byte differs', () => {
    expect(hashContent(bytes('BT /F1 12 Tf <0041> Tj ET'))).toBe(hashContent(bytes('BT /F1 12 Tf <0041> Tj ET')));
    expect(hashContent(bytes('BT /F1 12 Tf <0041> Tj ET'))).not.toBe(hashContent(bytes('BT /F1 12 Tf <0042> Tj ET')));
  });

  it('should be a whole number that is not negative', () => {
    const hash = hashContent(bytes('\xff\xfe some bytes'));
    expect(Number.isInteger(hash)).toBe(true);
    expect(hash).toBeGreaterThanOrEqual(0);
    expect(hashContent(new Uint8Array())).toBe(0x811c9dc5);
  });
});
