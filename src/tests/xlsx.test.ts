import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { columnName, sheetNames, sheetXml, writeXlsx, XLSX_TYPE } from '@/js/utils/xlsx';

// -------------------- HELPERS --------------------
/** The bytes of a blob. The blobs of the test environment cannot give them themselves. */
const bytesOf = (blob: Blob) => new Promise<ArrayBuffer>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as ArrayBuffer);
  reader.onerror = () => reject(reader.error);
  reader.readAsArrayBuffer(blob);
});

async function open(blob: Blob) {
  const zip = await JSZip.loadAsync(await bytesOf(blob));
  const read = (name: string) => zip.file(name).async('string');
  return { zip, read };
}

const parse = (xml: string) => new DOMParser().parseFromString(xml, 'application/xml');

// -------------------- TESTS --------------------
describe('Writing a workbook for Excel', () => {
  it('should name the columns as spreadsheets do', () => {
    expect([0, 1, 25, 26, 27, 51, 52, 701, 702].map(columnName)).toEqual(['A', 'B', 'Z', 'AA', 'AB', 'AZ', 'BA', 'ZZ', 'AAA']);
  });

  it('should make names of sheets that Excel accepts', () => {
    expect(sheetNames(['Page 1 - Table 1', 'Sales: 2026/27 [draft]?', '', "'quoted'"]))
      .toEqual(['Page 1 - Table 1', 'Sales  2026 27  draft', 'Sheet 3', 'quoted']);
    // No longer than 31 characters, and no name twice, whatever its capitals.
    const long = 'A name that is much longer than Excel allows for a sheet';
    const [first, second, third] = sheetNames([long, long, long.toUpperCase()]);
    expect(first).toBe(long.slice(0, 31));
    expect(second).toBe(`${long.slice(0, 27)} (2)`);
    expect(third).toBe(`${long.toUpperCase().slice(0, 27)} (3)`);
    expect(second.length).toBe(31);
  });

  it('should write text as text and plain numbers as numbers', () => {
    const xml = sheetXml([['Item', 'Price'], ['Paper', '12.50'], ['Pens', '-3'], ['', '0.5']]);
    const cells = [...parse(xml).querySelectorAll('c')];
    expect(cells.map(cell => cell.getAttribute('r'))).toEqual(['A1', 'B1', 'A2', 'B2', 'A3', 'B3', 'B4']);
    expect(cells[0].getAttribute('t')).toBe('inlineStr');
    expect(cells[0].textContent).toBe('Item');
    expect(cells[3].getAttribute('t')).toBeNull();
    expect(cells[3].querySelector('v').textContent).toBe('12.50');
    expect(cells[5].querySelector('v').textContent).toBe('-3');
    expect(cells[6].querySelector('v').textContent).toBe('0.5');
    // An empty cell is not written, and its row still is.
    expect(parse(xml).querySelectorAll('row')).toHaveLength(4);
  });

  it('should keep as text what a spreadsheet would change as a number', () => {
    const texts = ['007', '1,250.00', '1.250,00', '12%', '+62 812', '2026-03-14', '1e5', '12345678901234567890', '.5', '5.', ' '];
    const cells = [...parse(sheetXml([texts])).querySelectorAll('c')];
    expect(cells).toHaveLength(texts.length);
    expect(cells.every(cell => cell.getAttribute('t') === 'inlineStr')).toBe(true);
    expect(cells.map(cell => cell.textContent)).toEqual(texts);
  });

  it('should write text that is safe in XML', () => {
    const text = 'a < b & "c" > d \u0001\u000B end';
    const xml = sheetXml([[text, ' spaces kept ']]);
    expect(parse(xml).querySelector('parsererror')).toBeNull();
    const [first, second] = [...parse(xml).querySelectorAll('t')];
    expect(first.textContent).toBe('a < b & "c" > d  end');
    expect(second.textContent).toBe(' spaces kept ');
    expect(second.getAttribute('xml:space')).toBe('preserve');
  });

  it('should write a file with all the parts of a workbook', async () => {
    const blob = await writeXlsx([
      { name: 'Page 1 - Table 1', rows: [['Item', 'Price'], ['Paper', '12.50']] },
      { name: 'A & B', rows: [['Only cell']] },
    ]);
    expect(blob.type).toBe(XLSX_TYPE);
    const { zip, read } = await open(blob);
    expect(Object.keys(zip.files).filter(name => !name.endsWith('/')).sort()).toEqual([
      '[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml',
    ]);
    for (const name of Object.keys(zip.files).filter(file => !file.endsWith('/'))) {
      expect(parse(await read(name)).querySelector('parsererror'), name).toBeNull();
    }
    const workbook = parse(await read('xl/workbook.xml'));
    const sheets = [...workbook.querySelectorAll('sheet')];
    expect(sheets.map(sheet => sheet.getAttribute('name'))).toEqual(['Page 1 - Table 1', 'A & B']);
    expect(sheets.map(sheet => sheet.getAttribute('sheetId'))).toEqual(['1', '2']);
    // Each sheet is tied to its file, and each file has its type.
    const relations = [...parse(await read('xl/_rels/workbook.xml.rels')).querySelectorAll('Relationship')];
    expect(relations.map(relation => [relation.getAttribute('Id'), relation.getAttribute('Target')]))
      .toEqual([['rId1', 'worksheets/sheet1.xml'], ['rId2', 'worksheets/sheet2.xml']]);
    expect(sheets.map(sheet => sheet.getAttribute('r:id'))).toEqual(['rId1', 'rId2']);
    const types = [...parse(await read('[Content_Types].xml')).querySelectorAll('Override')].map(type => type.getAttribute('PartName'));
    expect(types).toEqual(['/xl/workbook.xml', '/xl/worksheets/sheet1.xml', '/xl/worksheets/sheet2.xml']);
    expect(parse(await read('xl/worksheets/sheet2.xml')).querySelector('t').textContent).toBe('Only cell');
  });

  it('should write a workbook with one empty sheet when there is nothing', async () => {
    const { zip, read } = await open(await writeXlsx([]));
    expect(zip.file('xl/worksheets/sheet1.xml')).not.toBeNull();
    expect(parse(await read('xl/workbook.xml')).querySelector('sheet').getAttribute('name')).toBe('Sheet 1');
    expect(parse(await read('xl/worksheets/sheet1.xml')).querySelectorAll('row')).toHaveLength(0);
  });
});
