import { describe, it, expect } from 'vitest';
import {
  addNumbers, columnInk, decode, matchLines, modelWidths, numbersIn, placeWords, readBatch, readingsOf, runOrder, snapToGaps, toWordSpans, unreadParts, wordsOf,
} from '@/js/ocr/engines/ctc';
import type { Batch, Crop, Heard, Reading } from '@/js/ocr/engines/ctc';

// -------------------- HELPERS --------------------
const DICTIONARY = ['a', 'b', 'c', '1', ' '];

/**
 * The output of the model for a line: for each step what it sees there, as a character
 * of the dictionary or "-" for nothing, and how sure it is of it.
 */
function output(steps: string, sureness = 0.9, before: number[] = []) {
  const classes = DICTIONARY.length + 1;
  const data = [...before];
  for (const seen of steps) {
    const best = seen === '-' ? 0 : DICTIONARY.indexOf(seen) + 1;
    for (let index = 0; index < classes; index++) data.push(index === best ? sureness : (1 - sureness) / (classes - 1));
  }
  return { data: Float32Array.from(data), steps: steps.length, classes };
}

function read(steps: string, sureness = 0.9): Reading {
  const made = output(steps, sureness);
  return decode(made.data, 0, made.steps, made.classes, DICTIONARY);
}

// -------------------- TESTS --------------------
describe('Reading the output of the model that reads a line', () => {
  it('should read the characters and the steps at which they are', () => {
    const reading = read('-aa-b--b c-');
    expect(reading.text).toBe('abb c');
    // A character over two steps is one, and the same character after a pause is another.
    expect(reading.characters.map(({ text, step }) => [text, step])).toEqual([['a', 1], ['b', 4], ['b', 7], [' ', 8], ['c', 9]]);
    expect(reading.score).toBeCloseTo(0.9);
    expect(reading.characters[0].probability).toBeCloseTo(0.9);
  });

  it('should read the line that starts at a given place of the output', () => {
    const first = output('-a-');
    const both = output('b-1', 0.8, Array.from(first.data));
    const reading = decode(both.data, first.data.length, 3, both.classes, DICTIONARY);
    expect(reading.text).toBe('b1');
    expect(reading.score).toBeCloseTo(0.8);
  });

  it('should read nothing where the model sees nothing', () => {
    expect(read('-----')).toEqual({ text: '', score: 0, characters: [] });
    expect(decode(new Float32Array(0), 0, 0, 6, DICTIONARY)).toEqual({ text: '', score: 0, characters: [] });
  });

  it('should leave out a character that the dictionary does not have', () => {
    // The model has one more output than the dictionary has characters.
    const data = Float32Array.from([0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0]);
    expect(decode(data, 0, 2, 7, DICTIONARY).text).toBe('a');
  });
});

describe('The picture of a line as the model gets it', () => {
  const SHAPE = [3, 48, 320];

  it('should fill a short line up to the least width', () => {
    expect(modelWidths(100, 50, SHAPE)).toEqual({ padded: 320, content: 96 });
    expect(modelWidths(320, 48, SHAPE)).toEqual({ padded: 320, content: 320 });
  });

  it('should give a long line the width that it has at the height of the model', () => {
    expect(modelWidths(1000, 50, SHAPE)).toEqual({ padded: 960, content: 960 });
    expect(modelWidths(1001, 48, SHAPE)).toEqual({ padded: 1001, content: 1001 });
    // Parts of a pixel are cut off for the width, and counted as one for the line.
    expect(modelWidths(1000, 47, SHAPE)).toEqual({ padded: 1021, content: 1021 });
  });

  it('should not go beyond the widest picture that the model takes', () => {
    expect(modelWidths(100000, 48, SHAPE)).toEqual({ padded: 3200, content: 3200 });
    expect(modelWidths(10, 0, SHAPE)).toEqual({ padded: 480, content: 480 });
  });

  it('should give the order in which the lines are read: narrow ones first', () => {
    expect(runOrder([960, 320, 500, 320, 960, 321])).toEqual([1, 3, 5, 2, 0, 4]);
    expect(runOrder([])).toEqual([]);
  });
});

describe('The places of the words of a line', () => {
  it('should give each word its place from its first to its last character', () => {
    // Forty steps over a picture that the line fills: each character is two steps wide.
    const steps = Array(40).fill('-');
    Object.entries({ 1: 'a', 3: 'b', 5: 'c', 8: ' ', 11: 'a', 13: 'b', 20: ' ', 27: 'c', 29: '1', 31: 'b', 33: 'a' })
      .forEach(([step, seen]) => { steps[Number(step)] = seen; });
    const spans = toWordSpans(read(steps.join('')), 40, 320, 320);
    expect(spans.map(({ text }) => text)).toEqual(['abc', 'ab', 'c1ba']);
    const [first, second, third] = spans;
    expect(first.first).toBeCloseTo(1.5 / 40);
    expect(first.last).toBeCloseTo(5.5 / 40);
    // Half a character before the middle of the first one, and half after that of the last.
    expect(first.from).toBeCloseTo(0.5 / 40);
    expect(first.to).toBeCloseTo(6.5 / 40);
    expect(second.from).toBeCloseTo(10.5 / 40);
    expect(third.to).toBeCloseTo(34.5 / 40);
    expect(first.confidence).toBe(90);
  });

  it('should split the words at the spaces that the model reads', () => {
    const spans = toWordSpans(read('a-b- -c-1- - -a'), 15, 320, 320);
    expect(spans.map(({ text }) => text)).toEqual(['ab', 'c1', 'a']);
  });

  it('should take into account that the line fills only a part of the picture', () => {
    // The line fills the left half of what the model looks at.
    const [word] = toWordSpans(read('----a-b-c-----------'), 20, 320, 160);
    expect(word.first).toBeCloseTo(4.5 / 10);
    expect(word.last).toBeCloseTo(8.5 / 10);
    // A character that the model sees after the end of the line is at its end.
    const [late] = toWordSpans(read('---------------a----'), 20, 320, 160);
    expect(late.last).toBe(1);
    expect(late.to).toBe(1);
  });

  it('should keep words from lying over each other', () => {
    const [first, second] = toWordSpans(read('a-----b c-----1'), 15, 320, 320);
    expect(first.to).toBe(second.from);
    expect(first.to).toBeGreaterThan(first.last);
    expect(second.from).toBeLessThan(second.first);
  });

  it('should give a single character a place', () => {
    const [only] = toWordSpans(read('----a----'), 9, 320, 320);
    expect(only).toMatchObject({ text: 'a', from: 0, to: 1 });
    expect(toWordSpans(read('---'), 3, 320, 320)).toEqual([]);
    expect(toWordSpans(read('a'), 1, 320, 0)).toEqual([]);
  });
});

describe('Putting the ends of the words where the white is', () => {
  /** The darkest shade of each column of a line: ink where the text has a letter, paper where it has a space. */
  const inkOf = (text: string, columnsEach = 10) => Uint8Array.from(Array.from(text).flatMap(letter => Array(columnsEach).fill(letter === ' ' ? 240 : 30)));

  it('should end a word where its ink ends', () => {
    // On the picture, the words are at 10 to 40 and at 60 to 90 of 100 columns.
    const ink = inkOf(' aaa  bbb ');
    const spans = [
      { text: 'aaa', from: 0.05, to: 0.47, confidence: 90, first: 0.15, last: 0.35 },
      { text: 'bbb', from: 0.52, to: 0.97, confidence: 90, first: 0.65, last: 0.85 },
    ];
    const [first, second] = snapToGaps(spans, ink);
    expect([first.from, first.to]).toEqual([0.1, 0.4]);
    expect([second.from, second.to]).toEqual([0.6, 0.9]);
    // What was given is not changed.
    expect(spans[0].to).toBe(0.47);
  });

  it('should take the widest white between two words, not the white between letters', () => {
    const ink = Uint8Array.from([
      ...Array(20).fill(30), ...Array(2).fill(240), ...Array(18).fill(30),
      ...Array(20).fill(240),
      ...Array(40).fill(30),
    ]);
    const spans = [
      { text: 'ab', from: 0, to: 0.5, confidence: 90, first: 0.1, last: 0.3 },
      { text: 'cd', from: 0.5, to: 1, confidence: 90, first: 0.7, last: 0.9 },
    ];
    const [first, second] = snapToGaps(spans, ink);
    expect(first.to).toBe(0.4);
    expect(second.from).toBe(0.6);
  });

  it('should leave words where they are when no white is between them', () => {
    const spans = [
      { text: 'ab', from: 0.1, to: 0.5, confidence: 90, first: 0.2, last: 0.4 },
      { text: 'cd', from: 0.5, to: 0.9, confidence: 90, first: 0.6, last: 0.8 },
    ];
    const [first, second] = snapToGaps(spans, inkOf(' aaaaaaaa '));
    expect(first.to).toBe(0.5);
    expect(second.from).toBe(0.5);
    // The ends of the line are still where the ink ends.
    expect(first.from).toBe(0.1);
    expect(second.to).toBe(0.9);
  });

  it('should not move the end of the line past the middle of its first or last character', () => {
    // The ink that the picture shows begins after the first character that the model read.
    const spans = [{ text: 'ab', from: 0.05, to: 0.95, confidence: 90, first: 0.1, last: 0.9 }];
    const [only] = snapToGaps(spans, inkOf('   aaaa   '));
    expect([only.from, only.to]).toEqual([0.05, 0.95]);
  });

  it('should leave the words alone without clear ink and paper', () => {
    const spans = [{ text: 'ab', from: 0.2, to: 0.8, confidence: 90, first: 0.3, last: 0.7 }];
    expect(snapToGaps(spans, new Uint8Array(100).fill(128))).toBe(spans);
    expect(snapToGaps(spans, null)).toBe(spans);
    expect(snapToGaps(spans, new Uint8Array(0))).toBe(spans);
    expect(snapToGaps([], inkOf(' a '))).toEqual([]);
  });

  it('should find the darkest shade of each column in the middle of the line', () => {
    // Three columns, ten rows, four values for each pixel. The first column has ink in the middle,
    // the second only at the very top, where a line above may reach in.
    const width = 3;
    const height = 10;
    const data = new Uint8Array(width * height * 4).fill(240);
    const paint = (x: number, y: number, shade: number) => data.fill(shade, (y * width + x) * 4, (y * width + x) * 4 + 3);
    paint(0, 5, 20);
    paint(1, 0, 20);
    expect(Array.from(columnInk(data, width, height, 4))).toEqual([20, 240, 240]);
    // A picture in shades of gray has one value for each pixel.
    const gray = new Uint8Array(width * height).fill(200);
    gray[5 * width + 2] = 10;
    expect(Array.from(columnInk(gray, width, height, 1))).toEqual([200, 200, 10]);
    // A line of one row still has a middle.
    expect(Array.from(columnInk(Uint8Array.from([7, 8]), 2, 1, 1))).toEqual([7, 8]);
  });
});

describe('The words of the lines of a page, with their places', () => {
  /** What the model says of lines that it reads at one time, each as its steps. */
  function batch(lines: string[], inputWidth: number): Batch {
    const made = lines.map((steps) => output(steps));
    const data = Float32Array.from(made.flatMap(({ data }) => Array.from(data)));
    return readBatch(data, [lines.length, lines[0].length, made[0].classes], inputWidth, DICTIONARY);
  }
  const crop = (padded: number, content = padded): Crop => ({ padded, content, ink: null });

  it('should read the lines that the model was given at one time', () => {
    const read = batch(['-a-b', 'c--1'], 320);
    expect(read).toMatchObject({ steps: 4, inputWidth: 320 });
    expect(read.readings.map((reading) => reading.text)).toEqual(['ab', 'c1']);
  });

  it('should refuse what is not the output for lines', () => {
    expect(() => readBatch(new Float32Array(12), [2, 6], 320, DICTIONARY)).toThrow('something else than lines');
  });

  it('should give each line its words, though the model read the narrow lines first', () => {
    // The page has a wide line and then a narrow one. The model got the narrow one first, alone.
    const places = placeWords(['ab c', 'b'], [crop(640), crop(320)], [batch(['--b-'], 320), batch(['-ab- c--'], 640)]);
    expect(places[0].map((word) => word.text)).toEqual(['ab', 'c']);
    expect(places[1].map((word) => word.text)).toEqual(['b']);
    const [first, second] = places[0];
    expect(first.from).toBeLessThan(first.to);
    expect(first.to).toBeLessThanOrEqual(second.from);
    expect(first.confidence).toBe(90);
    // Only what the rest of the app uses is given.
    expect(Object.keys(first).sort()).toEqual(['confidence', 'from', 'text', 'to']);
  });

  it('should place the words in the part of the picture that the line fills', () => {
    // A line that fills half of the picture: its word in the middle of the picture is at its end.
    const [filled] = placeWords(['a'], [crop(320, 320)], [batch(['---a----'], 320)]);
    const [half] = placeWords(['a'], [crop(320, 160)], [batch(['---a----'], 320)]);
    expect((half[0].from + half[0].to) / 2).toBeGreaterThan((filled[0].from + filled[0].to) / 2);
    expect(half[0].to).toBeLessThanOrEqual(1);
  });

  it('should move the ends of the words to the white of the picture', () => {
    const ink = new Uint8Array(80).fill(250);
    ink.fill(10, 8, 30);
    ink.fill(10, 50, 72);
    const [[first, second]] = placeWords(['a b'], [{ padded: 320, content: 320, ink }], [batch(['-a-- -b-'], 320)]);
    expect([first.from, first.to, second.from, second.to]).toEqual([0.1, 0.375, 0.625, 0.9]);
  });

  it('should give no places for a line that the library read otherwise', () => {
    const places = placeWords(['ab', 'x'], [crop(320), crop(320)], [batch(['-ab-', '--c-'], 320)]);
    expect(places[0]).toHaveLength(1);
    expect(places[1]).toBeNull();
  });

  it('should give no places when the model was not heard for every line', () => {
    expect(placeWords(['ab', 'c'], [crop(320), crop(320)], [batch(['-ab-'], 320)])).toEqual([null, null]);
    expect(placeWords(['ab'], [crop(320), crop(320)], [batch(['-ab-', '--c-'], 320)])).toEqual([null]);
    expect(placeWords([], [], [])).toEqual([]);
  });

  it('should find what belongs to the lines that the library gives', () => {
    const read = [
      { text: 'First', score: 0.9, value: 1 },
      { text: 'unsure', score: 0.2, value: 2 },
      { text: 'Same', score: 0.8, value: 3 },
      { text: 'Same', score: 0.8, value: 4 },
    ];
    const given = [{ text: 'First', score: 0.9 }, { text: 'Same', score: 0.8 }, { text: 'Same', score: 0.8 }];
    expect(matchLines(given, read)).toEqual([1, 3, 4]);
  });

  it('should give nothing for a line that was not read, and for those after it', () => {
    const read = [{ text: 'First', score: 0.9, value: 1 }, { text: 'Second', score: 0.9, value: 2 }];
    expect(matchLines([{ text: 'First', score: 0.9 }, { text: 'Other', score: 0.9 }, { text: 'Second', score: 0.9 }], read)).toEqual([1, null, null]);
    expect(matchLines([{ text: 'First', score: 0.9 }], [])).toEqual([null]);
  });
});

describe('Reading again what the model left out of a line', () => {
  // The picture of a line: 400 pixels wide and 40 tall, which the model read in 40 steps.
  const WIDTH = 400;
  const HEIGHT = 40;
  /** The darkest shade of each column: ink in the given columns, paper elsewhere. */
  function inked(...runs: [from: number, to: number][]) {
    const ink = new Uint8Array(WIDTH).fill(245);
    runs.forEach(([from, to]) => ink.fill(15, from, to));
    return ink;
  }
  const crop = (ink: Uint8Array | null): Crop => ({ padded: 320, content: 320, ink });
  /** What the model read: each character with the step at which it is. A step is ten columns wide. */
  function heard(...characters: [text: string, step: number][]): Heard {
    const read = characters.map(([text, step]) => ({ text, step, probability: 0.9 }));
    return { reading: { text: read.map(({ text }) => text).join(''), score: read.length ? 0.9 : 0, characters: read }, steps: 40, inputWidth: 320 };
  }
  // A word at the left, a word at the right, and between them something that was not read.
  const WORDS: [number, number][] = [[20, 100], [300, 360]];
  const READ = heard(['a', 3], ['b', 7], [' ', 20], ['c', 33]);
  // The same with more characters, 20 columns apart: each belongs to the ink within 10 columns of it.
  const LETTERS: [string, number][] = [['a', 2], ['b', 4], ['c', 6], ['d', 8], [' ', 20], ['e', 31], ['f', 33], ['g', 35]];
  const SPELLED = heard(...LETTERS);

  it('should find the ink of which nothing was read, with white around it', () => {
    expect(unreadParts(SPELLED, crop(inked(...WORDS, [160, 200])), HEIGHT)).toEqual([{ from: 154, to: 206 }]);
    // No more white than there is: half of what lies between it and its neighbours.
    expect(unreadParts(SPELLED, crop(inked(...WORDS, [106, 294])), HEIGHT)).toEqual([{ from: 103, to: 297 }]);
    expect(unreadParts(SPELLED, crop(inked(...WORDS)), HEIGHT)).toEqual([]);
  });

  it('should take ink for read that is further from a character where the characters are far apart', () => {
    // Three characters, 40 and 260 columns apart: what lies between them is taken for theirs.
    expect(unreadParts(READ, crop(inked(...WORDS, [106, 294])), HEIGHT)).toEqual([]);
    expect(unreadParts(READ, crop(inked(...WORDS, [160, 200])), HEIGHT)).toEqual([]);
  });

  it('should take the digits of a number for one part, though a digit 1 has much white around it', () => {
    expect(unreadParts(SPELLED, crop(inked(...WORDS, [160, 168], [180, 200])), HEIGHT)).toEqual([{ from: 154, to: 206 }]);
    // With as much white between them as between words, they are two parts.
    expect(unreadParts(SPELLED, crop(inked(...WORDS, [140, 160], [180, 200], [240, 260])), HEIGHT)).toHaveLength(3);
  });

  it('should take a part of which only a sign was read for unread, and leave out dots', () => {
    const withStop = heard(...LETTERS, ['.', 16]);
    expect(unreadParts(withStop, crop(inked(...WORDS, [160, 200])), HEIGHT)).toHaveLength(1);
    const withLetter = heard(...LETTERS, ['h', 17]);
    expect(unreadParts(withLetter, crop(inked(...WORDS, [160, 200])), HEIGHT)).toEqual([]);
    // A full stop or a speck by itself is not worth reading again, with or without room around it.
    expect(unreadParts(SPELLED, crop(inked(...WORDS, [180, 183])), HEIGHT)).toEqual([]);
    expect(unreadParts(SPELLED, crop(inked(...WORDS, [106, 109])), HEIGHT)).toEqual([]);
    // A digit 1 is.
    expect(unreadParts(SPELLED, crop(inked(...WORDS, [180, 185])), HEIGHT)).toEqual([{ from: 174, to: 191 }]);
  });

  it('should take all of a line of which nothing was read', () => {
    expect(unreadParts(heard(), crop(inked([100, 180])), HEIGHT)).toEqual([{ from: 94, to: 186 }]);
  });

  it('should find nothing without clear ink and paper', () => {
    expect(unreadParts(SPELLED, crop(new Uint8Array(WIDTH).fill(128)), HEIGHT)).toEqual([]);
    expect(unreadParts(SPELLED, crop(null), HEIGHT)).toEqual([]);
  });

  it('should tell the numbers that can be trusted', () => {
    expect(numbersIn({ text: '12', score: 0.7 })).toEqual(['12']);
    expect(numbersIn({ text: ' 9:30 ', score: 0.9 })).toEqual(['9:30']);
    expect(numbersIn({ text: '48,250.75', score: 0.9 })).toEqual(['48,250.75']);
    expect(numbersIn({ text: '27 4', score: 0.9 })).toEqual(['27', '4']);
    expect(numbersIn({ text: '(6)', score: 0.9 })).toEqual(['(6)']);
    expect(numbersIn({ text: '12%', score: 0.9 })).toEqual(['12%']);
    // In Arabic, the full stop after a number is at its left.
    expect(numbersIn({ text: '.11:45', score: 0.9 })).toEqual(['.11:45']);
    expect(numbersIn({ text: 'I', score: 0.99 })).toBeNull();
    expect(numbersIn({ text: '12 a', score: 0.99 })).toBeNull();
    expect(numbersIn({ text: '12', score: 0.5 })).toBeNull();
    expect(numbersIn({ text: '  ', score: 0.99 })).toBeNull();
    // A lone stroke is a letter in many alphabets.
    expect(numbersIn({ text: '1', score: 0.8 })).toBeNull();
    expect(numbersIn({ text: '1', score: 0.95 })).toEqual(['1']);
  });

  it('should put a number that was read by itself into its line as a word', () => {
    const picture = crop(inked(...WORDS, [160, 200]));
    const added = addNumbers(READ, picture, [{ from: 154, to: 206, text: '12', score: 0.8 }]);
    expect(added.reading.text).toBe('ab 12 c');
    expect(added.reading.characters.map(({ step }) => step)).toEqual(added.reading.characters.map(({ step }) => step).sort((a, b) => a - b));
    expect(added.reading.score).toBeCloseTo((3 * 0.9 + 4 * 0.8) / 7);

    const words = wordsOf(added, picture);
    expect(words.map(({ text }) => text)).toEqual(['ab', '12', 'c']);
    // The ends of the words are where the white of the picture is.
    expect([words[1].from, words[1].to]).toEqual([0.4, 0.5]);
    expect(words[1].confidence).toBe(80);
    expect(words[0].confidence).toBe(90);
  });

  it('should put several numbers in, and leave out the signs that were read with them', () => {
    const withStop = heard(['a', 3], ['b', 7], ['.', 16], ['c', 33]);
    const picture = crop(inked(...WORDS, [140, 200], [230, 250]));
    const added = addNumbers(withStop, picture, [
      { from: 134, to: 206, text: '.27 4', score: 0.9 },
      { from: 224, to: 256, text: '8', score: 0.9 },
    ]);
    expect(added.reading.text).toBe('ab .27 4 8 c');
  });

  it('should make a line of a number alone', () => {
    const picture = crop(inked([100, 180]));
    expect(addNumbers(heard(), picture, [{ from: 94, to: 186, text: '48250', score: 0.95 }]).reading).toMatchObject({ text: '48250', score: 0.95 });
  });

  it('should leave the line as it was read when no part is a number', () => {
    const picture = crop(inked(...WORDS, [160, 200]));
    expect(addNumbers(READ, picture, [{ from: 154, to: 206, text: 'I', score: 0.9 }])).toBe(READ);
    expect(addNumbers(READ, picture, [])).toBe(READ);
    expect(addNumbers(READ, crop(null), [{ from: 154, to: 206, text: '12', score: 0.9 }])).toBe(READ);
  });

  it('should give what the model said of each line that the library read the same', () => {
    const made = output('-ab-');
    const batch: Batch = readBatch(made.data, [1, 4, made.classes], 320, DICTIONARY);
    const [first] = readingsOf(['ab'], [crop(null)], [batch]);
    expect(first).toMatchObject({ steps: 4, inputWidth: 320, reading: { text: 'ab' } });
    expect(readingsOf(['other'], [crop(null)], [batch])).toEqual([null]);
    expect(wordsOf(first, crop(null)).map(({ text }) => text)).toEqual(['ab']);
  });
});
