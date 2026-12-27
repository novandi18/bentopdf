import { describe, it, expect } from 'vitest';
import { layOut } from '@/js/ocr/layout';
import { lineText } from '@/js/ocr/text';
import type { OcrLine, OcrWord } from '@/js/ocr/types';

// -------------------- HELPERS --------------------
/** Height of a line in pixels. Letters are half as wide, and a space is a third of it. */
const SIZE = 20;
const LETTER = SIZE / 2;
const SPACE = SIZE / 3;
const LEADING = SIZE * 1.5;

function wordsAt(text: string, x: number, y: number): OcrWord[] {
  let left = x;
  return text.split(' ').map((word) => {
    const box = { x0: left, y0: y, x1: left + word.length * LETTER, y1: y + SIZE };
    left = box.x1 + SPACE;
    return { text: word, confidence: 90, box };
  });
}

/** A line of text that starts at the given place. With more than one part: a line that runs over columns. */
function line(parts: [text: string, x: number][], y: number, paragraph = 0): OcrLine {
  const words = parts.flatMap(([text, x]) => wordsAt(text, x, y));
  const x0 = Math.min(...words.map(word => word.box.x0));
  const x1 = Math.max(...words.map(word => word.box.x1));
  return {
    words,
    box: { x0, y0: y, x1, y1: y + SIZE },
    baseline: { x0, y0: y + SIZE * 0.8, x1, y1: y + SIZE * 0.8 },
    ascent: SIZE * 0.7,
    descent: SIZE * 0.2,
    paragraph,
  };
}

const text = (lines: OcrLine[]) => lines.map(lineText);
const row = (index: number) => 100 + index * LEADING;

const LEFT = ['alpha beta gamma delta one', 'epsilon zeta eta theta two', 'iota kappa lambda mu three', 'nu xi omicron pi rho four'];
const RIGHT = ['sigma tau upsilon phi five', 'chi psi omega alpha six', 'beta gamma delta seven up', 'epsilon zeta eta eight on'];
/** How wide a line of text is, as wordsAt places its words. */
const widthOf = (words: string) => words.replace(/ /g, '').length * LETTER + (words.split(' ').length - 1) * SPACE;
/** Where the columns start. */
const FIRST = 100;
const LEFT_END = FIRST + Math.max(...LEFT.map(widthOf));
const SECOND = LEFT_END + 4 * SIZE;

// -------------------- TESTS --------------------
describe('Putting the lines of a page in the order of reading', () => {
  it('should leave a page with one column as the engine gave it', () => {
    const given = LEFT.map((words, index) => line([[words, FIRST]], row(index), index < 2 ? 0 : 1));
    const { lines, tables } = layOut(given);
    expect(text(lines)).toEqual(LEFT);
    // The paragraphs of the engine stay, as it gave the lines in this order.
    expect(lines.map(({ paragraph }) => paragraph)).toEqual([0, 0, 1, 1]);
    expect(lines.every(({ block }) => block === 0)).toBe(true);
    expect(tables).toEqual([]);
  });

  it('should read the first column before the second when the engine gave the lines row by row', () => {
    const given = LEFT.flatMap((words, index) => [line([[words, FIRST]], row(index)), line([[RIGHT[index], SECOND]], row(index))]);
    const { lines, tables } = layOut(given);
    expect(text(lines)).toEqual([...LEFT, ...RIGHT]);
    expect(lines.map(({ block }) => block)).toEqual([0, 0, 0, 0, 1, 1, 1, 1]);
    expect(tables).toEqual([]);
  });

  it('should cut the lines that run from one column into the next', () => {
    const given = LEFT.map((words, index) => line([[words, FIRST], [RIGHT[index], SECOND]], row(index)));
    const { lines } = layOut(given);
    expect(text(lines)).toEqual([...LEFT, ...RIGHT]);
    // Each part has its own place, and its letters stand where those of the line stood.
    expect(lines[0].box.x1).toBeLessThan(SECOND);
    expect(lines[4].box.x0).toBe(SECOND);
    expect(lines[4].baseline).toEqual({ x0: SECOND, y0: row(0) + SIZE * 0.8, x1: lines[4].box.x1, y1: row(0) + SIZE * 0.8 });
    // The line of the engine itself is not changed.
    expect(given[0].words).toHaveLength(10);
  });

  it('should keep the tilt of a line in the parts that it is cut into', () => {
    const given = LEFT.map((words, index) => line([[words, FIRST], [RIGHT[index], SECOND]], row(index)));
    for (const tilted of given) tilted.baseline.y1 += 10;
    const { lines } = layOut(given);
    const [first, , , , fifth] = lines;
    expect(first.baseline.y0).toBeCloseTo(row(0) + SIZE * 0.8);
    expect(fifth.baseline.y0).toBeGreaterThan(first.baseline.y1);
    expect(fifth.baseline.y1).toBeCloseTo(row(0) + SIZE * 0.8 + 10);
  });

  it('should read a heading over the columns first, and what is under them last', () => {
    const given = [
      line([['A heading that is as wide as both of the columns are together', FIRST]], row(0)),
      ...LEFT.flatMap((words, index) => [line([[words, FIRST]], row(index + 2)), line([[RIGHT[index], SECOND]], row(index + 2))]),
      line([['A closing line that is as wide as both of the columns together', FIRST]], row(7)),
    ];
    const { lines } = layOut(given);
    expect(text(lines)).toEqual([text(given)[0], ...LEFT, ...RIGHT, text(given).at(-1)]);
    expect(lines.map(({ block }) => block)).toEqual([0, 1, 1, 1, 1, 2, 2, 2, 2, 3]);
  });

  it('should find three columns of which the lines are not at the same height', () => {
    const third = SECOND + (SECOND - FIRST);
    const given: OcrLine[] = [];
    LEFT.forEach((words, index) => {
      given.push(line([[words, FIRST]], row(index)));
      given.push(line([[RIGHT[index], SECOND]], row(index) + LEADING / 2));
      given.push(line([[`third ${words}`, third]], row(index) + LEADING / 4));
    });
    const { lines } = layOut(given);
    expect(text(lines)).toEqual([...LEFT, ...RIGHT, ...LEFT.map(words => `third ${words}`)]);
  });

  it('should find columns with a narrow gap when many lines have it', () => {
    const second = LEFT_END + SIZE;
    const given = LEFT.flatMap((words, index) => [line([[words, FIRST]], row(index)), line([[RIGHT[index], second]], row(index))]);
    expect(text(layOut(given).lines)).toEqual([...LEFT, ...RIGHT]);
    // In two lines only, words can stand that far apart by chance.
    expect(text(layOut(given.slice(0, 4)).lines)).toEqual([LEFT[0], RIGHT[0], LEFT[1], RIGHT[1]]);
  });

  it('should take a line that starts a column higher than the column beside it as part of the column', () => {
    const given = [
      line([['a first line here', FIRST]], row(0)),
      ...LEFT.flatMap((words, index) => [line([[words, FIRST]], row(index + 1)), line([[RIGHT[index], SECOND]], row(index + 1))]),
    ];
    const { lines } = layOut(given);
    expect(text(lines)).toEqual(['a first line here', ...LEFT, ...RIGHT]);
    expect(lines.map(({ block }) => block)).toEqual([0, 0, 0, 0, 0, 1, 1, 1, 1]);
  });

  it('should not take a line far above the columns as part of a column', () => {
    const given = [
      line([['Chapter one', FIRST]], row(0)),
      ...LEFT.flatMap((words, index) => [line([[words, FIRST]], row(index + 3)), line([[RIGHT[index], SECOND]], row(index + 3))]),
    ];
    expect(layOut(given).lines.map(({ block }) => block)).toEqual([0, 1, 1, 1, 1, 2, 2, 2, 2]);
  });

  it('should read the right column first on a page in Arabic', () => {
    const left = ['كلمة أولى هنا في السطر', 'كلمة ثانية هنا في السطر', 'كلمة ثالثة هنا في السطر'];
    const right = ['نص آخر يبدأ هنا الآن', 'نص آخر يتبع هنا الآن', 'نص آخر ينتهي هنا الآن'];
    const second = FIRST + 400;
    const given = left.flatMap((words, index) => [line([[words, FIRST]], row(index)), line([[right[index], second]], row(index))]);
    const { lines } = layOut(given);
    expect(lines.slice(0, 3).every(({ box }) => box.x0 === second)).toBe(true);
    expect(lines.slice(3).every(({ box }) => box.x0 === FIRST)).toBe(true);
  });

  it('should begin a paragraph after a gap and at a line that starts further in', () => {
    const rows = [0, 1, 3, 4, 5];
    const given = rows.flatMap((place, index) => [
      line([[index === 3 ? 'indented words go here' : `left words of line ${index}`, index === 3 ? FIRST + SIZE : FIRST]], row(place)),
      line([[`right words of line ${index}`, SECOND]], row(place)),
    ]);
    const { lines } = layOut(given);
    // In the left column: two lines, a gap, one line, a line that starts further in and what follows it.
    expect(lines.slice(0, 5).map(({ paragraph }) => paragraph)).toEqual([0, 0, 1, 2, 2]);
    // The right column has only the gap, and its first line begins a paragraph of its own.
    expect(lines.slice(5).map(({ paragraph }) => paragraph)).toEqual([3, 3, 4, 4, 4]);
  });

  it('should leave out lines without text', () => {
    const empty = line([['x', FIRST]], row(1));
    empty.words[0].text = ' ';
    expect(text(layOut([line([['some words', FIRST]], row(0)), empty]).lines)).toEqual(['some words']);
    expect(layOut([])).toEqual({ lines: [], tables: [] });
    expect(layOut([empty])).toEqual({ lines: [], tables: [] });
  });

  it('should leave a page that is written downwards to the engine', () => {
    const downwards = [0, 1, 2].map((index) => {
      const made = line([['縦書き', 300 - index * 40]], 100);
      made.box = { x0: 300 - index * 40, y0: 100, x1: 320 - index * 40, y1: 400 };
      made.baseline = { x0: made.box.x0, y0: 100, x1: made.box.x0, y1: 400 };
      return made;
    });
    expect(layOut(downwards).lines).toEqual(downwards);
  });

  it('should take a line that is written downwards beside the text as it is', () => {
    const side = line([['margin note', 20]], row(0));
    side.box = { x0: 20, y0: row(0), x1: 40, y1: row(3) + SIZE };
    side.baseline = { x0: 20, y0: row(0), x1: 20, y1: row(3) + SIZE };
    const given = [side, ...LEFT.map((words, index) => line([[words, FIRST]], row(index)))];
    const { lines } = layOut(given);
    expect(text(lines)).toEqual(['margin note', ...LEFT]);
    expect(lines[0].box).toEqual(side.box);
  });
});

describe('Finding the tables of a page', () => {
  const CELLS = [
    ['Item', 'Price', 'Count'],
    ['Paper', '12.50', '4'],
    ['Ink', '8.00', '2'],
    ['Pens', '3.75', '10'],
  ];
  const COLUMNS = [100, 300, 500];

  it('should find a table without lines by the white between its columns', () => {
    const given = CELLS.flatMap((cells, index) => cells.map((cell, column) => line([[cell, COLUMNS[column]]], row(index))));
    const { lines, tables } = layOut(given);
    expect(tables).toHaveLength(1);
    expect(tables[0]).toMatchObject({ rows: 4, columns: 3 });
    expect(tables[0].box).toEqual({ x0: 100, y0: row(0), x1: 500 + 5 * LETTER, y1: row(3) + SIZE });
    expect(text(lines)).toEqual(CELLS.flat());
    expect(lines.map(({ cell }) => [cell.row, cell.column])).toEqual(CELLS.flatMap((cells, r) => cells.map((_, c) => [r, c])));
    // Each cell is a paragraph of its own, and the table is one part of the page.
    expect(new Set(lines.map(({ paragraph }) => paragraph)).size).toBe(12);
    expect(new Set(lines.map(({ block }) => block)).size).toBe(1);
  });

  it('should find the table when the engine gave each row as one line', () => {
    const given = CELLS.map((cells, index) => line(cells.map((cell, column) => [cell, COLUMNS[column]]), row(index)));
    const { lines, tables } = layOut(given);
    expect(tables[0]).toMatchObject({ rows: 4, columns: 3 });
    expect(text(lines)).toEqual(CELLS.flat());
    expect(lines.at(-1).cell).toEqual({ table: 0, row: 3, column: 2 });
  });

  it('should leave a cell empty where a row has nothing', () => {
    const given = CELLS.flatMap((cells, index) => cells
      .map((cell, column) => line([[cell, COLUMNS[column]]], row(index)))
      .filter((_, column) => !(index === 2 && column === 1)));
    const { lines, tables } = layOut(given);
    expect(tables[0]).toMatchObject({ rows: 4, columns: 3 });
    expect(lines.filter(({ cell }) => cell.row === 2).map(({ cell }) => cell.column)).toEqual([0, 2]);
  });

  it('should read the text before and after a table in its place', () => {
    const given = [
      line([['The prices of this year are in the table below.', 100]], row(0)),
      ...CELLS.flatMap((cells, index) => cells.map((cell, column) => line([[cell, COLUMNS[column]]], row(index + 2)))),
      line([['All prices are without tax and can change.', 100]], row(7)),
    ];
    const { lines, tables } = layOut(given);
    expect(tables).toHaveLength(1);
    expect(lines[0].cell).toBeUndefined();
    expect(lines.at(-1).cell).toBeUndefined();
    expect(lines.map(({ block }) => block)).toEqual([0, ...Array(12).fill(1), 2]);
  });

  it('should take two columns of whole lines for text, and not for a table', () => {
    const given = LEFT.flatMap((words, index) => [line([[words, FIRST]], row(index)), line([[RIGHT[index], SECOND]], row(index))]);
    expect(layOut(given).tables).toEqual([]);
  });

  it('should not take two rows for a table', () => {
    const given = CELLS.slice(0, 2).flatMap((cells, index) => cells.map((cell, column) => line([[cell, COLUMNS[column]]], row(index))));
    const { lines, tables } = layOut(given);
    expect(tables).toEqual([]);
    // They are still read column by column, as their gaps are wide.
    expect(text(lines)).toEqual(['Item', 'Paper', 'Price', '12.50', 'Count', '4']);
  });

  it('should count the columns of a table in Arabic from the right', () => {
    const cells = [['اسم', 'سعر'], ['ورق', 'حبر'], ['قلم', 'كتاب']];
    const given = cells.flatMap((pair, index) => [line([[pair[0], 400]], row(index)), line([[pair[1], 100]], row(index))]);
    const { lines, tables } = layOut(given);
    expect(tables[0]).toMatchObject({ rows: 3, columns: 2 });
    expect(text(lines)).toEqual(cells.flat());
    expect(lines.map(({ cell }) => cell.column)).toEqual([0, 1, 0, 1, 0, 1]);
  });

  it('should put the lines in the cells of a table that is drawn with lines', () => {
    const grid = { xs: [90, 290, 490, 700], ys: [90, 150, 210] };
    const given = [
      line([['Above the table', 100]], 40),
      line([['Name of thing', 100]], 95),
      line([['and more of it', 100]], 122),
      line([['Price', 300]], 100),
      line([['Count', 500]], 100),
      // A row that the engine gave as one line.
      line([['Paper', 100], ['12.50', 300], ['4', 500]], 170),
      line([['Below the table', 100]], 240),
    ];
    const { lines, tables } = layOut(given, [grid]);
    expect(tables).toEqual([{ box: { x0: 90, y0: 90, x1: 700, y1: 210 }, rows: 2, columns: 3 }]);
    expect(text(lines)).toEqual([
      'Above the table', 'Name of thing', 'and more of it', 'Price', 'Count', 'Paper', '12.50', '4', 'Below the table',
    ]);
    expect(lines.map(({ cell }) => (cell ? `${cell.row}.${cell.column}` : '-'))).toEqual(['-', '0.0', '0.0', '0.1', '0.2', '1.0', '1.1', '1.2', '-']);
    // The two lines of the first cell are one paragraph.
    expect(lines[1].paragraph).toBe(lines[2].paragraph);
    expect(lines[3].paragraph).not.toBe(lines[2].paragraph);
    expect(lines.map(({ block }) => block)).toEqual([0, 1, 1, 1, 1, 1, 1, 1, 2]);
  });

  it('should count the columns of a drawn table in Arabic from the right', () => {
    const grid = { xs: [90, 290, 490], ys: [90, 150, 210] };
    const given = [line([['اسم', 300]], 100), line([['سعر', 100]], 100), line([['ورق', 300]], 170), line([['حبر', 100]], 170)];
    const { lines } = layOut(given, [grid]);
    expect(text(lines)).toEqual(['اسم', 'سعر', 'ورق', 'حبر']);
    expect(lines.map(({ cell }) => cell.column)).toEqual([0, 1, 0, 1]);
  });

  it('should leave out a grid that has no text or is not a table', () => {
    const given = [line([['Some text', 100]], 100)];
    expect(layOut(given, [{ xs: [400, 500, 600], ys: [400, 500, 600] }]).tables).toEqual([]);
    // A frame around the text is one cell.
    expect(layOut(given, [{ xs: [90, 300], ys: [90, 130] }]).tables).toEqual([]);
  });

  it('should find a table inside a column', () => {
    const given = [
      ...LEFT.flatMap((words, index) => [line([[words, FIRST]], row(index)), line([[RIGHT[index], SECOND]], row(index))]),
      // Under the right column only, after a gap.
      ...CELLS.flatMap((cells, index) => cells.map((cell, column) => line([[cell, SECOND + column * 110]], row(index + 6)))),
      ...LEFT.map((words, index) => line([[words, FIRST]], row(index + 6))),
    ];
    const { lines, tables } = layOut(given);
    expect(tables).toHaveLength(1);
    expect(text(lines)).toEqual([...LEFT, ...LEFT, ...RIGHT, ...CELLS.flat()]);
  });
});

describe('Finding only the tables, for an engine that finds the columns itself', () => {
  const CELLS = [
    ['Item', 'Price', 'Count'],
    ['Paper', '12.50', '4'],
    ['Ink', '8.00', '2'],
    ['Pens', '3.75', '10'],
  ];
  const COLUMNS = [100, 300, 500];

  it('should give a page without tables back as the engine gave it', () => {
    // Row by row, which is not the order of reading. But this engine is trusted with that.
    const given = LEFT.flatMap((words, index) => [line([[words, FIRST]], row(index), index), line([[RIGHT[index], SECOND]], row(index), index)]);
    const { lines, tables } = layOut(given, [], true);
    expect(tables).toEqual([]);
    expect(lines).toEqual(given);
    expect(lines[0]).toBe(given[0]);
  });

  it('should not cut the lines that run from one column into the next', () => {
    const given = LEFT.map((words, index) => line([[words, FIRST], [RIGHT[index], SECOND]], row(index)));
    expect(layOut(given, [], true).lines).toEqual(given);
  });

  it('should put a table where the first of its lines was, and leave the text around it alone', () => {
    const before = [line([['The prices of this year are', 100]], row(0), 0), line([['in the table below.', 100]], row(1), 0)];
    const after = [line([['All prices are without tax.', 100]], row(8), 2), line([['They can change.', 100]], row(9), 3)];
    // The engine gave each row of the table as one line.
    const table = CELLS.map((cells, index) => line(cells.map((cell, column) => [cell, COLUMNS[column]]), row(index + 3), 1));
    const { lines, tables } = layOut([...before, ...table, ...after], [], true);

    expect(tables).toHaveLength(1);
    expect(tables[0]).toMatchObject({ rows: 4, columns: 3 });
    expect(text(lines)).toEqual(['The prices of this year are', 'in the table below.', ...CELLS.flat(), 'All prices are without tax.', 'They can change.']);
    expect(lines.slice(2, 14).map(({ cell }) => [cell.row, cell.column])).toEqual(CELLS.flatMap((cells, r) => cells.map((_, c) => [r, c])));
    expect(lines.map(({ block }) => block)).toEqual([0, 0, ...Array(12).fill(1), 2, 2]);
    // The paragraphs of the engine stay, and each cell is one of its own.
    const paragraphs = lines.map(({ paragraph }) => paragraph);
    expect(paragraphs.slice(0, 2)).toEqual([0, 0]);
    expect(new Set(paragraphs.slice(2, 14)).size).toBe(12);
    expect(paragraphs.at(-1)).toBe(paragraphs.at(-2) + 1);
    expect(lines[0].words).toBe(before[0].words);
  });

  it('should keep the order of the engine around a table of which it gave the lines apart', () => {
    // The engine gave the line under the table before the last rows of the table.
    const heading = line([['The prices of this year are in the table.', 100]], row(0), 0);
    const rows = CELLS.map((cells, index) => line(cells.map((cell, column) => [cell, COLUMNS[column]]), row(index + 2), 1 + index));
    const under = line([['All prices are without tax and can change.', 100]], row(7), 5);
    const { lines, tables } = layOut([heading, rows[0], rows[1], under, rows[2], rows[3]], [], true);
    expect(tables).toHaveLength(1);
    expect(text(lines)).toEqual([lineText(heading), ...CELLS.flat(), lineText(under)]);
    expect(lines.at(-1)).toMatchObject({ block: 2 });
    expect(lines.at(-1).cell).toBeUndefined();
  });

  it('should put the lines in the cells of a table that is drawn with lines', () => {
    const heading = line([['Prices', 100]], row(0));
    const table = CELLS.map((cells, index) => line(cells.map((cell, column) => [cell, COLUMNS[column]]), row(index + 2)));
    const grid = { xs: [90, 290, 490, 700], ys: [row(2) - 5, row(3) - 5, row(4) - 5, row(5) - 5, row(6) - 5] };
    const { lines, tables } = layOut([heading, ...table], [grid], true);
    expect(tables[0]).toMatchObject({ rows: 4, columns: 3 });
    expect(text(lines)).toEqual(['Prices', ...CELLS.flat()]);
    expect(lines[0]).toMatchObject({ block: 0, paragraph: 0 });
    expect(lines.at(-1).cell).toEqual({ table: 0, row: 3, column: 2 });
  });

  it('should keep what is left of a line of which a table took a part', () => {
    // Text at the left, and at the right text with a table in it. The engine gave what is side by side as one line.
    const beside = (index: number): [string, number][] => {
      if (index < 3) return [[`right text line number ${index} here`, 500]];
      if (index < 7) return CELLS[index - 3].map((cell, column): [string, number] => [cell, 500 + column * 110]);
      return [['after the table comes text', 500]];
    };
    const given = [...LEFT, ...LEFT].map((words, index) => line([[words, FIRST], ...beside(index)], row(index)));
    const { lines, tables } = layOut(given, [], true);
    expect(tables).toHaveLength(1);
    expect(tables[0]).toMatchObject({ rows: 4, columns: 3 });
    expect(text(lines)).toEqual([
      // Lines that no table touched are whole.
      `${LEFT[0]} right text line number 0 here`, `${LEFT[1]} right text line number 1 here`, `${LEFT[2]} right text line number 2 here`,
      ...CELLS.flat(),
      // Of the lines that had the rows of the table, the text at the left is left.
      LEFT[3], LEFT[0], LEFT[1], LEFT[2],
      `${LEFT[3]} after the table comes text`,
    ]);
    expect(lines.filter(({ cell }) => cell)).toHaveLength(12);
  });
});
