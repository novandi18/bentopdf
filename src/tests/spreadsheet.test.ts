import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import JSZip from 'jszip';
import { csvToXlsx, fitColumns, fitOdsColumns } from '@/js/utils/spreadsheet';

// -------------------- HELPERS --------------------
const SHEET = 'xl/worksheets/sheet1.xml';
const CELLS = '<sheetData><row><c><v>1</v></c></row></sheetData>';
const MARGINS = '<pageMargins left="0.7" right="0.7"/>';

// jsdom cannot read its own blobs this way.
const blobOf = (bytes: Uint8Array) => ({ arrayBuffer: async () => new Uint8Array(bytes).buffer }) as unknown as Blob;
const toBlob = async (zip: JSZip) => blobOf(await zip.generateAsync({ type: 'uint8array' }));
const toBytes = (content: string | Uint8Array) => typeof content === 'string' ? new TextEncoder().encode(content) : content;
const readSheet = async (blob: Blob) => {
  const zip = await JSZip.loadAsync(blob);
  return zip.file(SHEET).async('string');
};

async function fit(sheet: string, isLandscape = false) {
  return readSheet(await fitColumns(await toBlob(new JSZip().file(SHEET, sheet)), isLandscape));
}

/** Returns the page settings of an ODS file after fitting its columns. */
async function fitOds(settings: string, isLandscape = false) {
  const styles = `<a><style:page-layout-properties ${settings}/><b/></a>`;
  const fitted = await fitOdsColumns(await toBlob(new JSZip().file('styles.xml', styles)), isLandscape);
  const xml = await (await JSZip.loadAsync(fitted)).file('styles.xml').async('string');
  return xml.match(/^<a><style:page-layout-properties (.*)\/><b\/><\/a>$/)[1];
}

/** Returns the values of the sheet that is made from a CSV file. */
async function cells(content: string | Uint8Array) {
  const xml = await readSheet(await csvToXlsx(blobOf(toBytes(content))));
  const sheet = new DOMParser().parseFromString(xml, 'application/xml');
  expect(sheet.querySelector('parsererror')).toBeNull();
  return [...sheet.querySelectorAll('row')].map((row) => [...row.querySelectorAll('c')].map((cell) => cell.textContent));
}

// -------------------- TESTS --------------------
describe('Spreadsheet preparation', () => {
  let language: string;

  beforeEach(() => {
    language = 'id-ID';
    vi.spyOn(navigator, 'language', 'get').mockImplementation(() => language);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('fitOdsColumns', () => {
    const FIT = 'style:scale-to-X="1" style:scale-to-Y="0"';
    const LANDSCAPE = `${FIT} style:print-orientation="landscape"`;

    it.each([
      ['fo:margin-top="1in"', `fo:margin-top="1in" ${FIT}`],
      ['style:scale-to="80%" fo:page-width="21cm"', `fo:page-width="21cm" ${FIT}`],
      ['style:scale-to-pages="3" style:print="grid"', `style:print="grid" ${FIT}`],
      ['style:scale-to-X="2" style:scale-to-Y="4"', FIT],
    ])('should replace the scaling of %s', async (before, after) => {
      expect(await fitOds(before)).toBe(after);
    });

    it.each(['style:scale-to-X="1" style:scale-to-Y="2"', 'style:scale-to-pages="1"'])('should keep %s', async (settings) => {
      expect(await fitOds(settings)).toBe(settings);
      expect(await fitOds(settings, true)).toContain(LANDSCAPE);
    });

    it('should turn the paper of the file for the landscape layout', async () => {
      const size = 'fo:page-width="42cm" fo:page-height="29.7cm"';
      expect(await fitOds('fo:page-width="29.7cm" fo:page-height="42cm"', true)).toBe(`${LANDSCAPE} ${size}`);
      expect(await fitOds(`${size} style:print-orientation="landscape"`, true)).toBe(`${LANDSCAPE} ${size}`);
    });

    it('should use the paper of the region if the file has none', async () => {
      expect(await fitOds('', true)).toBe(`${LANDSCAPE} fo:page-width="29.7cm" fo:page-height="21cm"`);
      language = 'en-US';
      expect(await fitOds('', true)).toBe(`${LANDSCAPE} fo:page-width="11in" fo:page-height="8.5in"`);
    });

    it.each(['styles.xml', 'content.xml'])('should return nothing if %s has no page settings', async (name) => {
      expect(await fitOdsColumns(await toBlob(new JSZip().file(name, '<a/>')), false)).toBeNull();
    });
  });

  describe('fitColumns', () => {
    const FIT = '<pageSetUpPr fitToPage="1"/>';

    it('should add the settings to a sheet that has none', async () => {
      expect(await fit(`<worksheet xmlns="x">${CELLS}${MARGINS}</worksheet>`)).toBe(
        `<worksheet xmlns="x"><sheetPr>${FIT}</sheetPr>${CELLS}${MARGINS}`
        + '<pageSetup paperSize="9" fitToWidth="1" fitToHeight="0"/></worksheet>');
    });

    it.each([
      ['<sheetPr codeName="$&amp;"/>', `<sheetPr codeName="$&amp;">${FIT}</sheetPr>`],
      ['<sheetPr><outlinePr summaryBelow="1"/></sheetPr>', `<sheetPr><outlinePr summaryBelow="1"/>${FIT}</sheetPr>`],
      ['<sheetPr><pageSetUpPr/></sheetPr>', `<sheetPr>${FIT}</sheetPr>`],
      ['<sheetPr><pageSetUpPr autoPageBreaks="0" fitToPage="false"/></sheetPr>',
        '<sheetPr><pageSetUpPr autoPageBreaks="0" fitToPage="1"/></sheetPr>'],
    ])('should keep the other properties of %s', async (before, after) => {
      expect(await fit(`<worksheet>${before}${CELLS}</worksheet>`)).toContain(`<worksheet>${after}${CELLS}`);
    });

    it('should keep the paper, orientation and margins of the file', async () => {
      const before = `<pageSetup paperSize="8" scale="50" fitToHeight='3' orientation="landscape" r:id="rId1" />`;
      const xml = await fit(`<worksheet>${CELLS}${MARGINS}${before}</worksheet>`);
      expect(xml).toContain(
        `${CELLS}${MARGINS}<pageSetup paperSize="8" scale="50" orientation="landscape" r:id="rId1" fitToWidth="1" fitToHeight="0"/>`);
    });

    it('should turn every sheet for the landscape layout', async () => {
      const fitted = `<worksheet><sheetPr>${FIT}</sheetPr>${CELLS}<pageSetup orientation="portrait"/></worksheet>`;
      expect(await fit(fitted, true)).toContain('<pageSetup fitToWidth="1" fitToHeight="0" orientation="landscape"/>');
      expect(await fit(`<worksheet>${CELLS}</worksheet>`, true)).toContain('orientation="landscape"/></worksheet>');
    });

    it.each([
      ['<pageSetup fitToHeight="1"/>', false],
      ['<pageSetup fitToWidth="1" fitToHeight="4"/>', false],
      ['', false],
      ['<pageSetup fitToWidth="0"/>', true], // Only fits the rows.
      ['<pageSetup fitToWidth="2"/>', true],
    ])('should only replace the fit chosen by the author when columns would be split: %s', async (setup, isChanged) => {
      const sheet = `<worksheet><sheetPr><pageSetUpPr fitToPage="true"/></sheetPr>${CELLS}${setup}</worksheet>`;
      expect((await fit(sheet)) !== sheet).toBe(isChanged);
    });

    it('should handle element names with a prefix', async () => {
      const cells = '<x:sheetData><x:row/></x:sheetData>';
      expect(await fit(`<x:worksheet xmlns:x="x">${cells}</x:worksheet>`)).toBe(
        `<x:worksheet xmlns:x="x"><x:sheetPr><x:pageSetUpPr fitToPage="1"/></x:sheetPr>${cells}`
        + '<x:pageSetup paperSize="9" fitToWidth="1" fitToHeight="0"/></x:worksheet>');
    });

    it('should not touch the print settings of saved views', async () => {
      const views = '<customSheetViews><customSheetView><pageMargins/><pageSetup scale="70"/></customSheetView></customSheetViews>';
      const xml = await fit(`<worksheet>${CELLS}${views}${MARGINS}<pageSetup scale="80"/></worksheet>`);
      expect(xml).toContain(`${CELLS}${views}${MARGINS}<pageSetup scale="80" fitToWidth="1" fitToHeight="0"/>`);
    });

    it('should handle a sheet without cells, and leave files that are not a sheet alone', async () => {
      expect(await fit('<worksheet><sheetData/></worksheet>')).toContain('<sheetData/><pageSetup');
      expect(await fit('<other/>')).toBe('<other/>');
    });

    it('should change all sheets, and nothing else', async () => {
      const workbook = '<sheets><sheet name="Secret" state="hidden"/></sheets>';
      const sheet = `<worksheet>${CELLS}</worksheet>`;
      const zip = new JSZip().file('xl/workbook.xml', workbook).file(SHEET, sheet).file('xl/worksheets/sheet2.xml', sheet)
        .file('xl/worksheets/_rels/sheet1.xml.rels', sheet).file('xl/media/image.png', new Uint8Array([1, 2]));
      const result = await JSZip.loadAsync(await fitColumns(await toBlob(zip), false));

      expect(await result.file('xl/workbook.xml').async('string')).toBe(workbook);
      expect(await result.file('xl/worksheets/sheet2.xml').async('string')).toContain('fitToPage');
      expect(await result.file('xl/worksheets/_rels/sheet1.xml.rels').async('string')).toBe(sheet);
      expect(await result.file('xl/media/image.png').async('uint8array')).toEqual(new Uint8Array([1, 2]));
    });

    it.each([['en-US', 1], ['en', 1], ['fil-PH', 1], ['en-GB', 9], ['id', 9]])(
      'should use the usual paper size of %s', async (tag, size) => {
        language = tag;
        expect(await fit(`<worksheet>${CELLS}</worksheet>`)).toContain(`<pageSetup paperSize="${size}"`);
      });

    it('should reject files that are not a workbook', async () => {
      await expect(fitColumns(blobOf(toBytes('no zip')), false)).rejects.toThrow();
    });
  });

  describe('csvToXlsx', () => {
    it.each([
      ['commas', 'a,b\n1,2\n'],
      ['semicolons', 'a;b\r\n1;2\r\n'],
      ['tabs', 'a\tb\r1\t2'],
      ['a declared separator', 'sep=|\r\na|b\r\n1|2'],
    ])('should recognize %s', async (_, text) => {
      expect(await cells(text)).toEqual([['a', 'b'], ['1', '2']]);
    });

    it.each([
      ['decimal commas', '1,5;2,5\n3,5;4,5', [['1,5', '2,5'], ['3,5', '4,5']]],
      ['a title above the table', 'Report\na;b\nc,;d', [['Report'], ['a', 'b'], ['c,', 'd']]],
      ['semicolons inside quotes', '"a;b;c",d\n"e;f",g', [['a;b;c', 'd'], ['e;f', 'g']]],
      ['a single column', 'one\ntwo', [['one'], ['two']]],
    ])('should not be misled by %s', async (_, text, expected) => {
      expect(await cells(text)).toEqual(expected);
    });

    it('should show every value exactly as it is in the file', async () => {
      const values = ['00123', '1,5', '12345678901234567890', '=1+1', '03/04/2026', ' spaced ', '<b>&&</b>', '5" pipe'];
      expect(await cells(values.join(';'))).toEqual([values]);
    });

    it('should support quotes, line breaks and empty values', async () => {
      expect(await cells('"say ""hi""";;"line 1\nline 2; more"\n\nlast;;')).toEqual([
        ['say "hi"', '', 'line 1\nline 2; more'], [''], ['last', '', ''],
      ]);
    });

    it.each([
      ['UTF-8', new TextEncoder().encode('Łódź;Şahin')],
      ['UTF-8 with a BOM', new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('Łódź;Şahin')])],
      ['UTF-16', new Uint8Array([0xff, 0xfe, ...new Uint8Array(Uint16Array.from('Łódź;Şahin', (c) => c.charCodeAt(0)).buffer)])],
    ])('should read %s', async (_, bytes) => {
      expect(await cells(bytes)).toEqual([['Łódź', 'Şahin']]);
    });

    it('should read files that Excel saved in the encoding of Windows', async () => {
      expect(await cells(new Uint8Array([0x4a, 0x6f, 0x73, 0xe9, 0x3b, 0x80]))).toEqual([['José', '€']]);
    });

    it('should leave out characters that XML does not allow', async () => {
      expect(await cells('a\0b\x07;c')).toEqual([['ab', 'c']]);
    });

    it('should make columns as wide as their longest line, within limits', async () => {
      const xml = await readSheet(await csvToXlsx(blobOf(toBytes(`a;${'b'.repeat(20)};${'c'.repeat(200)}`))));
      expect([...xml.matchAll(/ width="(\d+)"/g)].map(([, width]) => Number(width))).toEqual([8, 22, 60]);
    });

    it('should reject an empty file', async () => {
      await expect(csvToXlsx(blobOf(new Uint8Array()))).rejects.toThrow();
    });
  });
});
