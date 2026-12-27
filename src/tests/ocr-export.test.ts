import { describe, it, expect } from 'vitest';
import { exportAs, EXPORT_TYPES, joinLines, toHocr, toJson, toMarkdown, toText } from '@/js/ocr/export';
import {
  countWords, describeError, describeLeft, describeModelLanguages, describeProgress, describeResult, describeStopped, describeTime, findSuspects,
} from '@/js/ocr/messages';
import { ModelLanguageError } from '@/js/ocr/engines/paddle-models';
import { ProtectedPdfError } from '@/js/ocr/text-layer';
import { isRightToLeft, isTable, joinWords, lineText, needsSpace, pageParts, pageText, paragraphs } from '@/js/ocr/text';
import type { OcrLine, OcrPage, OcrResult } from '@/js/ocr/types';
import { LanguageError } from '@/js/utils/ocr-languages';
import { ModelError } from '@/js/utils/ocr-models';

// -------------------- HELPERS --------------------
/** A line of words that are each 100 pixels wide, with letters of the given height. */
function line(text: string, { top = 0, height = 30, paragraph = 0, confidence = 95 } = {}): OcrLine {
  const words = text.split(' ').map((word, index) => ({
    text: word, confidence, box: { x0: 50 + index * 110, y0: top, x1: 150 + index * 110, y1: top + height },
  }));
  return {
    words,
    box: { x0: 50, y0: top, x1: words.at(-1).box.x1, y1: top + height },
    baseline: { x0: 50, y0: top + height * 0.8, x1: words.at(-1).box.x1, y1: top + height * 0.8 },
    ascent: height * 0.8,
    descent: height * 0.2,
    paragraph,
  };
}

const page = (pageIndex: number, lines: OcrLine[], more: Partial<OcrPage> = {}): OcrPage =>
  ({ pageIndex, width: 1000, height: 1400, imageToPdf: [1, 0, 0, 1, 0, 0], lines, orientation: 0, skew: 0, ...more });

const result = (pages: OcrPage[], more: Partial<OcrResult> = {}): OcrResult =>
  ({ engine: 'tesseract', languages: ['eng', 'ind'], pages, failed: [], ...more });

/** A line in a cell of the first table of its page. Each cell is a paragraph of its own. */
const inCell = (text: string, row: number, column: number, paragraph: number): OcrLine =>
  ({ ...line(text, { top: 100 + row * 40, paragraph }), block: 1, cell: { table: 0, row, column } });

/** A heading, a table of prices with three rows, and a line after it. */
const WITH_TABLE = page(0, [
  { ...line('Prices of this year', { paragraph: 0 }), block: 0 },
  inCell('Item', 0, 0, 1), inCell('Price', 0, 1, 2),
  inCell('Paper | white', 1, 0, 3), inCell('12.50', 1, 1, 4),
  // A cell with two lines, and an empty cell next to it.
  inCell('Ink for the print-', 2, 0, 5), inCell('er in the hall', 2, 0, 5),
  { ...line('All prices include tax', { top: 300, paragraph: 6 }), block: 2 },
], { tables: [{ box: { x0: 50, y0: 100, x1: 600, y1: 220 }, rows: 3, columns: 2 }] });

// -------------------- TESTS --------------------
describe('Text of recognized pages', () => {
  it('should put no space between Chinese or Japanese characters, and one between other words', () => {
    expect(needsSpace('扫描', '页面')).toBe(false);
    expect(needsSpace('スキャン', 'した')).toBe(false);
    expect(needsSpace('号码', '48213')).toBe(true);
    expect(needsSpace('fox', 'jumps')).toBe(true);
    expect(joinWords(['发', '票', '48213', '已', '于'])).toBe('发票 48213 已于');
  });

  it('should tell text that is read from right to left', () => {
    expect(isRightToLeft('الفاتورة 48213')).toBe(true);
    expect(isRightToLeft('שלום')).toBe(true);
    expect(isRightToLeft('Invoice 48213')).toBe(false);
  });

  it('should leave out words without text', () => {
    const made = line('The  fox');
    expect(made.words.map((word) => word.text)).toEqual(['The', '', 'fox']);
    expect(lineText(made)).toBe('The fox');
  });

  it('should give a page line by line, with an empty line between paragraphs', () => {
    const made = page(0, [line('First line'), line('goes on'), line('Second paragraph', { paragraph: 1 }), line(' ', { paragraph: 2 })]);
    expect(paragraphs(made).map((lines) => lines.length)).toEqual([2, 1]);
    expect(pageText(made)).toBe('First line\ngoes on\n\nSecond paragraph');
  });

  it('should give a table row by row, with a tab between its cells', () => {
    expect(pageText(WITH_TABLE)).toBe([
      'Prices of this year',
      'Item\tPrice\nPaper | white\t12.50\nInk for the printer in the hall\t',
      'All prices include tax',
    ].join('\n\n'));
  });

  it('should give the paragraphs and the tables of a page in the order in which they are read', () => {
    const parts = pageParts(WITH_TABLE);
    expect(parts.map(isTable)).toEqual([false, true, false]);
    expect(parts.map((part) => part.lines.length)).toEqual([1, 6, 1]);
    const [, table] = parts;
    expect(isTable(table) && table.rows).toEqual([['Item', 'Price'], ['Paper | white', '12.50'], ['Ink for the printer in the hall', '']]);
  });

  it('should take the lines of a table that the page does not have for paragraphs', () => {
    // The list of tables was lost, or names fewer tables than the lines do.
    const made = page(0, WITH_TABLE.lines);
    expect(pageParts(made).some(isTable)).toBe(false);
    expect(pageText(made)).toContain('Item\n\nPrice');
  });

  it('should keep a table together when other lines stand between its rows in the list', () => {
    const [heading, ...rest] = WITH_TABLE.lines;
    const made = page(0, [rest[0], rest[1], heading, ...rest.slice(2)], { tables: WITH_TABLE.tables });
    // The table stands where its first line is.
    expect(pageParts(made).map(isTable)).toEqual([true, false, false]);
    expect(pageText(made).startsWith('Item\tPrice\nPaper | white\t12.50')).toBe(true);
  });

  it('should give all pages as plain text, without the empty ones', () => {
    expect(toText(result([page(0, [line('Page one')]), page(1, []), page(2, [line('Page three')])]))).toBe('Page one\n\nPage three');
  });
});

describe('Export of recognized text', () => {
  it('should join the lines of a paragraph, and words that were divided at the end of a line', () => {
    expect(joinLines(['The docu-', 'ment is long'])).toBe('The document is long');
    expect(joinLines(['pages 10-', '12 are'])).toBe('pages 10- 12 are');
    expect(joinLines(['well-', 'Known'])).toBe('well- Known');
    expect(joinLines(['扫描的页面', '变成文字'])).toBe('扫描的页面变成文字');
  });

  it('should write Markdown with headings, lists and running text', () => {
    const markdown = toMarkdown(result([
      page(0, [
        line('Annual Report', { height: 60, paragraph: 0 }),
        line('Summary of results', { height: 42, paragraph: 1 }),
        line('The year went', { paragraph: 2 }),
        line('well for us', { paragraph: 2 }),
        line('• First point', { paragraph: 3 }),
        line('more of it', { paragraph: 4 }),
        line('and more', { paragraph: 4 }),
        line('to read', { paragraph: 4 }),
      ]),
      page(1, [line('Second page', { paragraph: 0 })]),
    ]));
    expect(markdown).toBe([
      '# Annual Report', '## Summary of results', 'The year went well for us', '- First point', 'more of it and more to read',
      '---', 'Second page',
    ].join('\n\n'));
  });

  it('should write a table as a Markdown table, with its first row as the headings', () => {
    expect(toMarkdown(result([WITH_TABLE]))).toBe([
      'Prices of this year',
      '| Item | Price |\n| --- | --- |\n| Paper \\| white | 12.50 |\n| Ink for the printer in the hall |  |',
      'All prices include tax',
    ].join('\n\n'));
  });

  it('should not take the small letters of a table for the usual size of the text', () => {
    // One line of text, and a table of many small lines: the line is no heading.
    const small = Array.from({ length: 6 }, (_, index) => ({ ...inCell('cell', index % 3, Math.floor(index / 3), index + 1), ascent: 8, descent: 2 }));
    const made = page(0, [line('Ordinary text', { height: 30 }), ...small], { tables: WITH_TABLE.tables });
    expect(toMarkdown(result([made])).startsWith('Ordinary text')).toBe(true);
  });

  it('should keep text from being taken for Markdown', () => {
    const markdown = toMarkdown(result([page(0, [line('# 5 * 3 <b> [x] a_b', { paragraph: 0 }), line('> quoted', { paragraph: 1 })])]));
    expect(markdown).toBe('\\# 5 \\* 3 \\<b> \\[x] a\\_b\n\n\\> quoted');
  });

  it('should write hOCR with the place of every word and line', () => {
    const made = line('Fish & <chips>', { top: 100, height: 40, confidence: 87.6 });
    const hocr = toHocr(result([page(2, [made])], { engine: 'paddle' }));

    expect(hocr).toContain('<meta name="ocr-system" content="BentoPDF (paddle)" />');
    expect(hocr).toContain('<meta name="ocr-langs" content="eng ind" />');
    expect(hocr).toContain('<div class="ocr_page" id="page_3" title="bbox 0 0 1000 1400; ppageno 2">');
    expect(hocr).toContain('<p class="ocr_par" id="par_3_1">');
    // The baseline is level, 8 pixels above the bottom of the line.
    expect(hocr).toContain('<span class="ocr_line" id="line_3_1" title="bbox 50 100 370 140; baseline 0 -8">');
    expect(hocr).toContain('<span class="ocrx_word" id="word_3_2" title="bbox 160 100 260 140; x_wconf 88">&#38;</span>');
    expect(hocr).toContain('>&#60;chips&#62;</span>');

    const parsed = new DOMParser().parseFromString(hocr, 'application/xhtml+xml');
    expect(parsed.querySelector('parsererror')).toBeNull();
    expect(Array.from(parsed.querySelectorAll('.ocrx_word')).map((word) => word.textContent)).toEqual(['Fish', '&', '<chips>']);
  });

  it('should write the slope of a tilted line in hOCR', () => {
    const made = line('Tilted text');
    made.baseline = { x0: 50, y0: 20, x1: 250, y1: 30 };
    expect(toHocr(result([page(0, [made])]))).toContain('baseline 0.05 -10');
  });

  it('should name the part of the page and the cell of each line in JSON, and the tables', () => {
    const [made] = JSON.parse(toJson(result([WITH_TABLE]))).pages;
    expect(made.tables).toEqual([{ box: [50, 100, 600, 220], rows: 3, columns: 2 }]);
    expect(made.lines[0]).toMatchObject({ text: 'Prices of this year', block: 0 });
    expect(made.lines[0].cell).toBeUndefined();
    expect(made.lines[3]).toMatchObject({ text: 'Paper | white', block: 1, cell: [0, 1, 0] });
    expect(made.text).toContain('Item\tPrice');

    // A page that was not looked at for its parts has neither.
    const [plain] = JSON.parse(toJson(result([page(0, [line('Plain')])]))).pages;
    expect(plain.tables).toBeUndefined();
    expect('block' in plain.lines[0]).toBe(false);
  });

  it('should write each cell of a table as a paragraph of its own in hOCR', () => {
    const hocr = toHocr(result([WITH_TABLE]));
    expect(hocr.match(/class="ocr_par"/g)).toHaveLength(7);
    const places = ['>Item<', '>Price<', '>Paper<', '>12.50<'].map((word) => hocr.indexOf(word));
    expect(places).toEqual([...places].sort((a, b) => a - b));
    expect(places[0]).toBeGreaterThan(0);
  });

  it('should write JSON that other programs can read', () => {
    const json = JSON.parse(toJson(result([page(1, [line('Two words', { top: 10.4, paragraph: 3, confidence: 71.5 })], { orientation: 90, skew: 1.2 })])));
    expect(json).toEqual({
      engine: 'tesseract',
      languages: ['eng', 'ind'],
      pages: [{
        page: 2, width: 1000, height: 1400, orientation: 90, skew: 1.2, text: 'Two words',
        lines: [{
          text: 'Two words', box: [50, 10, 260, 40], paragraph: 3,
          words: [{ text: 'Two', confidence: 72, box: [50, 10, 150, 40] }, { text: 'words', confidence: 72, box: [160, 10, 260, 40] }],
        }],
      }],
    });
  });

  it.each(Object.keys(EXPORT_TYPES) as (keyof typeof EXPORT_TYPES)[])('should give a file of the right kind for "%s"', async (format) => {
    const blob = exportAs(format, result([page(0, [line('Some text')])]));
    expect(blob.type).toBe(`${EXPORT_TYPES[format].type};charset=utf-8`);
    expect(blob.size).toBeGreaterThan(0);
  });
});

describe('Messages about text recognition', () => {
  it('should tell what is being downloaded', () => {
    expect(describeProgress({ stage: 'download', name: 'ind' })).toEqual({ text: 'Downloading Indonesian...', fraction: 0 });
    expect(describeProgress({ stage: 'download', name: 'osd' }).text).toBe('Downloading the data to tell which way up a page is...');
    expect(describeProgress({ stage: 'download', name: 'ai-model' }).text).toBe('Downloading the AI model...');
    expect(describeProgress({ stage: 'start' })).toEqual({ text: 'Starting the engine...', fraction: 0 });
  });

  it('should tell how far the pages are, and how long the rest takes', () => {
    expect(describeProgress({ stage: 'recognize', done: 0, total: 4, secondsLeft: null })).toEqual({ text: 'Recognized 0 of 4 pages', fraction: 0 });
    expect(describeProgress({ stage: 'recognize', done: 1, total: 4, secondsLeft: 30 })).toEqual({ text: 'Recognized 1 of 4 pages, less than a minute left', fraction: 0.25 });
    expect(describeProgress({ stage: 'recognize', done: 1, total: 1, secondsLeft: 0 }).text).toBe('Recognized 1 of 1 page');
    expect(describeProgress({ stage: 'recognize', done: 0, total: 0, secondsLeft: null }).fraction).toBe(1);
    expect(describeTime(80)).toBe('about 1 minute left');
    expect(describeTime(200)).toBe('about 3 minutes left');
  });

  it('should tell which pages were read at an earlier time, and what is left when the work is stopped', () => {
    expect(describeProgress({ stage: 'recognize', done: 130, total: 300, secondsLeft: 200, resumed: 120 }))
      .toEqual({ text: 'Recognized 130 of 300 pages (120 read before), about 3 minutes left', fraction: 130 / 300 });
    expect(describeProgress({ stage: 'recognize', done: 3, total: 3, secondsLeft: null, resumed: 3 }).text).toBe('Recognized 3 of 3 pages (3 read before)');
    expect(describeStopped(12, 300)).toBe('Stopped after 12 of 300 pages. What was read is kept on this device: start again to go on from there.');
    expect(describeLeft(1)).toBe('1 page was not read.');
    expect(describeLeft(288)).toBe('288 pages were not read.');
  });

  it('should find the words that someone should check, but not those that were corrected', () => {
    const made = line('Sure doubtful fixed', { confidence: 95 });
    made.words[1].confidence = 40;
    Object.assign(made.words[2], { confidence: 10, corrected: true });
    const recognized = result([page(0, [made])]);

    expect(findSuspects(recognized).map(({ word }) => word.text)).toEqual(['doubtful']);
    expect(findSuspects(recognized, 30)).toEqual([]);
    expect(countWords(recognized)).toBe(3);
  });

  it('should sum up what was found', () => {
    const doubtful = line('Not sure', { confidence: 20 });
    const recognized = result([page(0, [line('Three good words'), doubtful], { orientation: 180 }), page(1, [])], { failed: [3, 5] });
    expect(describeResult(recognized, [1])).toBe(
      'Found 5 words on 1 page. 1 page was turned upright. 2 words are uncertain. Pages 4, 6 could not be read. Page 2 changed in the meantime and got no text.',
    );
    expect(describeResult(result([page(0, [])]))).toBe('No text was found.');
    expect(describeResult(result([page(0, [line('One')])]))).toBe('Found 1 word on 1 page.');
  });

  it('should explain why the text could not be recognized', () => {
    expect(describeError(new LanguageError('download', 'ind', null))).toMatchObject({ title: 'Language Not Available', message: expect.stringContaining('Indonesian') });
    expect(describeError(new ModelError('download', null)).title).toBe('AI Model Not Available');
    expect(describeError(new ProtectedPdfError()).title).toBe('Protected PDF');
    expect(describeError(new Error('anything'))).toMatchObject({ title: 'OCR Error' });
  });

  it('should explain which languages the AI engine cannot read', () => {
    expect(describeModelLanguages(new ModelLanguageError('mixed', ['rus', 'chi_sim', 'kor'])))
      .toContain('cannot read Russian, Chinese - Simplified and Korean together');
    expect(describeModelLanguages(new ModelLanguageError('unsupported', ['heb']))).toBe(
      'The AI engine cannot read Hebrew. Choose the Standard engine for this language.',
    );
    expect(describeError(new ModelLanguageError('unsupported', ['heb', 'yid'])).message).toContain('for these languages');
  });
});
