import { describe, it, expect } from 'vitest';
import { coverOf, lineText, rewriteLine, toViewRect, withoutEmptyLines } from '@/js/edit/ocr-lines';
import type { OcrLine, OcrPage } from '@/js/ocr/types';

/** Words of 100 pixels with gaps of 20, from 0. */
const line = (texts: string[], isRightToLeft = false): OcrLine => {
  const boxes = texts.map((_, index) => ({ x0: index * 120, y0: 10, x1: index * 120 + 100, y1: 50 }));
  if (isRightToLeft) boxes.reverse();
  return {
    words: texts.map((text, index) => ({ text, confidence: 60, box: boxes[index] })),
    box: { x0: 0, y0: 10, x1: texts.length * 120 - 20, y1: 50 },
    baseline: { x0: 0, y0: 42, x1: texts.length * 120 - 20, y1: 42 },
    ascent: 32,
    paragraph: 0,
  };
};

describe('lines of recognized text', () => {
  it('should give the text of a line', () => {
    expect(lineText(line(['Hello', 'big', 'world']))).toBe('Hello big world');
  });

  it('should tell where a box of the scan is on the page', () => {
    // A scan of 1200 by 1600 pixels on a page of 600 by 800 points, which is shown as it is.
    const page = { imageToPdf: [0.5, 0, 0, -0.5, 0, 800] } as OcrPage;
    const shown = toViewRect(page, [1, 0, 0, -1, 0, 800], { x0: 100, y0: 200, x1: 300, y1: 260 });
    expect(shown).toEqual({ x: 50, y: 100, width: 100, height: 30 });
    // The same page, shown turned a quarter: 800 wide and 600 high.
    const turned = toViewRect(page, [0, 1, 1, 0, 0, 0], { x0: 100, y0: 200, x1: 300, y1: 260 });
    expect(turned).toEqual({ x: 670, y: 50, width: 30, height: 100 });
  });

  it('should change words in place when their number is the same, and mark them as corrected', () => {
    const old = line(['He1lo', 'big', 'world']);
    const changed = rewriteLine(old, ' Hello  big world ');
    expect(changed.words.map(word => word.text)).toEqual(['Hello', 'big', 'world']);
    expect(changed.words[0]).toEqual({ text: 'Hello', confidence: 100, box: old.words[0].box, corrected: true });
    // The others are as they were.
    expect(changed.words[1]).toBe(old.words[1]);
    expect(changed.words[2]).toBe(old.words[2]);
  });

  it('should put more words into the place of the words that they replace', () => {
    const old = line(['The', 'quickbrown', 'fox']);
    const changed = rewriteLine(old, 'The quick brown fox');
    expect(changed.words.map(word => word.text)).toEqual(['The', 'quick', 'brown', 'fox']);
    expect(changed.words[0]).toBe(old.words[0]);
    expect(changed.words[3]).toBe(old.words[2]);
    // "quick" and "brown" share the 100 pixels of "quickbrown", with a gap as wide as a letter.
    expect(changed.words[1].box.x0).toBeCloseTo(120);
    expect(changed.words[1].box.x1).toBeCloseTo(120 + 100 * 5 / 11);
    expect(changed.words[2].box.x0).toBeCloseTo(120 + 100 * 6 / 11);
    expect(changed.words[2].box.x1).toBeCloseTo(220);
    expect(changed.words[1]).toMatchObject({ confidence: 100, corrected: true });
  });

  it('should put fewer words into the place of the words that they replace', () => {
    const changed = rewriteLine(line(['a', 'b', 'c', 'd']), 'a x d');
    expect(changed.words.map(word => word.text)).toEqual(['a', 'x', 'd']);
    expect(changed.words[1].box).toEqual({ x0: 120, y0: 10, x1: 340, y1: 50 });
  });

  it('should give all words a new place when words were added between others, or taken away', () => {
    const old = line(['one', 'two']);
    const added = rewriteLine(old, 'one and two');
    expect(added.words.map(word => word.text)).toEqual(['one', 'and', 'two']);
    expect(added.words[0].box.x0).toBe(0);
    expect(added.words[2].box.x1).toBeCloseTo(220);
    // Words that were there keep what is known about them.
    expect(added.words[0]).toMatchObject({ confidence: 60 });
    expect(added.words[0].corrected).toBeUndefined();
    expect(added.words[1]).toMatchObject({ confidence: 100, corrected: true });

    const fewer = rewriteLine(line(['one', 'and', 'two']), 'one two');
    expect(fewer.words.map(word => word.text)).toEqual(['one', 'two']);
    expect(fewer.words[1].box.x1).toBeCloseTo(340);
  });

  it('should place the words of Arabic and Hebrew lines from the right', () => {
    const old = line(['\u05e9\u05dc\u05d5\u05dd', '\u05e2\u05d5\u05dc\u05dd'], true);
    const changed = rewriteLine(old, '\u05e9\u05dc\u05d5\u05dd \u05dc\u05db\u05dc \u05e2\u05d5\u05dc\u05dd');
    expect(changed.words).toHaveLength(3);
    expect(changed.words[0].box.x1).toBeCloseTo(220);
    expect(changed.words[2].box.x0).toBeCloseTo(0);
    expect(changed.words[0].box.x0).toBeGreaterThan(changed.words[1].box.x1);

    // One word tells the direction by its letters.
    const single = rewriteLine(line(['\u05e9\u05dc\u05d5\u05dd']), '\u05e9\u05dc\u05d5\u05dd \u05e8\u05d1');
    expect(single.words[0].box.x0).toBeGreaterThan(single.words[1].box.x0);
  });

  it('should leave a removed line without words, which is dropped at the end', () => {
    const removed = rewriteLine(line(['gone']), '   ');
    expect(removed.words).toEqual([]);
    const result = withoutEmptyLines({ engine: 'tesseract', pages: [{ lines: [removed, line(['stays'])] } as OcrPage] });
    expect(result.pages[0].lines).toHaveLength(1);
    expect(result.engine).toBe('tesseract');
  });

  it('should tell what it takes to paint over a line and to write other text in its place', () => {
    // A scan of 1200 by 1600 pixels on a page of 600 by 800 points: a pixel is half a point.
    const page = { imageToPdf: [0.5, 0, 0, -0.5, 0, 800] } as OcrPage;
    const cover = coverOf(page, [1, 0, 0, -1, 0, 800], line(['Total', 'due']), 'Total paid');
    expect(cover.text).toBe('Total paid');
    expect(cover.oldText).toBe('Total due');
    // The baseline, 42 pixels from the top, from the left end of the line to its right end.
    expect(cover.from).toEqual({ x: 0, y: 21 });
    expect(cover.to).toEqual({ x: 110, y: 21 });
    // Tall letters of 32 pixels are 16 points, which is 0.72 of the size of the font.
    expect(cover.size).toBeCloseTo(16 / 0.72, 5);
    // The box of the line, which is 20 points high, and a tenth of that around it.
    expect(cover.box).toEqual({ x: -2, y: 3, width: 114, height: 24 });
  });

  it('should take the size from the height of a line that does not tell where its letters end', () => {
    const page = { imageToPdf: [0.5, 0, 0, -0.5, 0, 800] } as OcrPage;
    const cover = coverOf(page, [1, 0, 0, -1, 0, 800], { ...line(['Total']), ascent: 0 }, '');
    expect(cover.size).toBeCloseTo(20 * 0.7 / 0.72, 5);
    // On a page that is shown turned a quarter, the line runs from the top to the bottom.
    const turned = coverOf(page, [0, 1, 1, 0, 0, 0], line(['Total']), 'Sum');
    expect(turned.from).toEqual({ x: 779, y: 0 });
    expect(turned.to).toEqual({ x: 779, y: 50 });
    expect(turned.size).toBeCloseTo(16 / 0.72, 5);
  });
});
