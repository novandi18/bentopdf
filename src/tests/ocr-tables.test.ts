import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { exportFile, offerTableFormats, pageTablesToTabs, tableName, tableRows, tablesOf, tablesToCsv, tablesToXlsx, toCsv, toTabs } from '@/js/ocr/tables';
import { XLSX_TYPE } from '@/js/utils/xlsx';
import type { OcrLine, OcrPage, OcrResult } from '@/js/ocr/types';

// -------------------- HELPERS --------------------
function line(text: string, cell?: [table: number, row: number, column: number]): OcrLine {
  const box = { x0: 0, y0: 0, x1: 100, y1: 20 };
  return {
    words: text.split(' ').map(word => ({ text: word, confidence: 90, box })),
    box,
    baseline: { x0: 0, y0: 16, x1: 100, y1: 16 },
    ascent: 14,
    paragraph: 0,
    ...(cell ? { cell: { table: cell[0], row: cell[1], column: cell[2] } } : {}),
  };
}

function page(pageIndex: number, lines: OcrLine[], tables: [rows: number, columns: number][]): OcrPage {
  const box = { x0: 0, y0: 0, x1: 100, y1: 100 };
  return {
    pageIndex, width: 1000, height: 1400, imageToPdf: [1, 0, 0, 1, 0, 0], lines, orientation: 0, skew: 0,
    tables: tables.map(([rows, columns]) => ({ box, rows, columns })),
  };
}

const result = (pages: OcrPage[]): OcrResult => ({ engine: 'tesseract', languages: ['eng'], pages, failed: [] });

const PRICES = page(0, [
  line('The prices of this year'),
  line('Item', [0, 0, 0]), line('Price', [0, 0, 1]),
  line('Paper, white', [0, 1, 0]), line('12.50', [0, 1, 1]),
  // A cell with two lines, of which the first ends in a divided word.
  line('Ink for the print-', [0, 2, 0]), line('er in the hall', [0, 2, 0]),
  line('After the table'),
], [[3, 2]]);

const bytesOf = (blob: Blob) => new Promise<ArrayBuffer>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as ArrayBuffer);
  reader.onerror = () => reject(reader.error);
  reader.readAsArrayBuffer(blob);
});

// -------------------- TESTS --------------------
describe('The text of recognized tables', () => {
  it('should give the cells of a table row by row', () => {
    expect(tableRows(PRICES, 0)).toEqual([['Item', 'Price'], ['Paper, white', '12.50'], ['Ink for the printer in the hall', '']]);
  });

  it('should give nothing for a table that the page does not have', () => {
    expect(tableRows(PRICES, 1)).toEqual([]);
    expect(tableRows(page(0, [line('Only text')], []), 0)).toEqual([]);
    const { tables, ...plain } = PRICES;
    expect(tableRows(plain, 0)).toEqual([]);
  });

  it('should leave out lines without text and lines of a cell that the table does not have', () => {
    const empty = line('x', [0, 0, 0]);
    empty.words[0].text = ' ';
    const made = page(0, [empty, line('kept', [0, 0, 1]), line('lost', [0, 5, 0]), line('lost too', [0, 0, 7])], [[1, 2]]);
    expect(tableRows(made, 0)).toEqual([['', 'kept']]);
  });

  it('should list the tables of all pages, without those that have no text', () => {
    const second = page(2, [line('A', [1, 0, 0]), line('B', [1, 0, 1])], [[2, 2], [1, 2]]);
    const { tables, ...plain } = page(1, [line('No tables here')], []);
    const found = tablesOf(result([PRICES, plain, second]));
    expect(found.map(({ pageIndex, table }) => [pageIndex, table])).toEqual([[0, 0], [2, 1]]);
    expect(found[1].rows).toEqual([['A', 'B']]);
    expect(found.map(tableName)).toEqual(['Page 1 - Table 1', 'Page 3 - Table 2']);
  });

  it('should write CSV that spreadsheets read as it was written', () => {
    expect(toCsv([['Item', 'Price'], ['Paper, white', '12.50'], ['He said "no"', 'two\nlines']]))
      .toBe('Item,Price\r\n"Paper, white",12.50\r\n"He said ""no""","two\nlines"');
    expect(toCsv([])).toBe('');
  });

  it('should not let a spreadsheet run a cell of a CSV file as a formula', () => {
    expect(toCsv([['=1+1', '@SUM(A1)', '+cmd|x!A0', '-2+3*cmd', '\tx']])).toBe('\'=1+1,\'@SUM(A1),\'+cmd|x!A0,\'-2+3*cmd,\'\tx');
    // Numbers with a sign, and a dash alone, are what they look like.
    expect(toCsv([['-12.50', '+62 812 555', '-', '+1 (555) 010-9999', '1-2']])).toBe('-12.50,+62 812 555,-,+1 (555) 010-9999,1-2');
  });

  it('should write the rows with tabs, for pasting into a spreadsheet', () => {
    expect(toTabs([['Item', 'Price'], ['two\nlines\there', '']])).toBe('Item\tPrice\ntwo lines here\t');
  });

  it('should write one table as a CSV file, and several with their names', () => {
    const [first] = tablesOf(result([PRICES]));
    expect(tablesToCsv([first])).toBe('\uFEFFItem,Price\r\n"Paper, white",12.50\r\nInk for the printer in the hall,');
    const other = { pageIndex: 4, table: 0, rows: [['A', 'B']] };
    expect(tablesToCsv([first, other])).toBe(
      '\uFEFFPage 1 - Table 1\r\nItem,Price\r\n"Paper, white",12.50\r\nInk for the printer in the hall,\r\n\r\nPage 5 - Table 1\r\nA,B',
    );
  });

  it('should write the tables as a workbook, each on its own sheet', async () => {
    const formula = { pageIndex: 1, table: 0, rows: [['=1+1', '-3']] };
    const zip = await JSZip.loadAsync(await bytesOf(await tablesToXlsx([...tablesOf(result([PRICES])), formula])));
    const parse = async (name: string) => new DOMParser().parseFromString(await zip.file(name).async('string'), 'application/xml');
    expect([...(await parse('xl/workbook.xml')).querySelectorAll('sheet')].map(sheet => sheet.getAttribute('name')))
      .toEqual(['Page 1 - Table 1', 'Page 2 - Table 1']);
    const cells = [...(await parse('xl/worksheets/sheet1.xml')).querySelectorAll('c')];
    expect(cells.map(cell => cell.textContent)).toEqual(['Item', 'Price', 'Paper, white', '12.50', 'Ink for the printer in the hall']);
    expect(cells[3].getAttribute('t')).toBeNull();
    // In a workbook a cell is text because it says so: nothing is run, and nothing is added.
    const [text, number] = [...(await parse('xl/worksheets/sheet2.xml')).querySelectorAll('c')];
    expect(text.getAttribute('t')).toBe('inlineStr');
    expect(text.textContent).toBe('=1+1');
    expect(number.querySelector('v').textContent).toBe('-3');
  });
});

describe('The tables as files, next to the text', () => {
  const textOf = (blob: Blob) => new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.readAsText(blob);
  });
  const PLAIN = page(1, [line('Only text')], []);

  function formats() {
    const list = document.createElement('select');
    list.add(new Option('Plain text (.txt)', 'txt'));
    list.add(new Option('Markdown (.md)', 'md'));
    return list;
  }
  const names = (list: HTMLSelectElement) => Array.from(list.options, option => option.textContent);

  it('should offer the formats for tables only while the text has tables', () => {
    const list = formats();
    offerTableFormats(list, result([PLAIN]));
    expect(names(list)).toEqual(['Plain text (.txt)', 'Markdown (.md)']);
    offerTableFormats(list, result([PLAIN, PRICES]));
    offerTableFormats(list, result([PLAIN, PRICES]));
    expect(names(list)).toEqual(['Plain text (.txt)', 'Markdown (.md)', 'Tables (CSV)', 'Tables (Excel)']);

    // When the chosen format goes away, the first one is chosen.
    list.value = 'tables-xlsx';
    offerTableFormats(list, null);
    expect(names(list)).toEqual(['Plain text (.txt)', 'Markdown (.md)']);
    expect(list.value).toBe('txt');
  });

  it('should not offer them for a table without text', () => {
    const list = formats();
    offerTableFormats(list, result([page(0, [line('Text')], [[2, 2]])]));
    expect(names(list)).toHaveLength(2);
  });

  it('should make the file of the chosen format', async () => {
    const csv = await exportFile('tables-csv', result([PRICES]));
    expect(csv.extension).toBe('csv');
    expect(csv.file.type).toBe('text/csv;charset=utf-8');
    expect(await textOf(csv.file)).toBe('Item,Price\r\n"Paper, white",12.50\r\nInk for the printer in the hall,');

    const workbook = await exportFile('tables-xlsx', result([PRICES]));
    expect(workbook.extension).toBe('xlsx');
    expect(workbook.file.type).toBe(XLSX_TYPE);
    expect(Object.keys((await JSZip.loadAsync(await bytesOf(workbook.file))).files)).toContain('xl/worksheets/sheet1.xml');

    const text = await exportFile('txt', result([PRICES]));
    expect(text.extension).toBe('txt');
    expect(await textOf(text.file)).toContain('The prices of this year');
  });

  it('should give the tables of a page for pasting into a spreadsheet', () => {
    expect(pageTablesToTabs(PRICES)).toBe('Item\tPrice\nPaper, white\t12.50\nInk for the printer in the hall\t');
    const two = page(0, [line('A', [0, 0, 0]), line('B', [1, 0, 0]), line('C', [1, 0, 1])], [[1, 1], [1, 2]]);
    expect(pageTablesToTabs(two)).toBe('A\n\nB\tC');
    expect(pageTablesToTabs(PLAIN)).toBe('');
    expect(pageTablesToTabs({ ...PLAIN, tables: undefined })).toBe('');
  });
});
