import JSZip from 'jszip';

/**
 * Writes a workbook for Excel and other spreadsheet programs: sheets of plain cells,
 * without styles or formulas. An .xlsx file is a ZIP archive of XML files.
 */

export interface Sheet {
    name: string;
    /** The cells, row by row. */
    rows: string[][];
}

export const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const NAMESPACE = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const RELATIONS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_RELATIONS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
/** Excel allows no longer names, and none of these characters in them. */
const MAX_NAME = 31;
const NOT_IN_NAME = /[[\]:*?/\\]/g;
/**
 * Only what is a number beyond doubt becomes one: "007" and "1,250" stay as they are
 * written, as a spreadsheet would show the first as 7, and reads the second
 * differently from one country to the next. Excel keeps 15 digits of a number.
 */
const NUMBER = /^-?(0|[1-9]\d{0,14})(\.\d{1,15})?$/;

// Characters that XML does not allow are left out.
// eslint-disable-next-line no-control-regex
const escapeXml = (text: string) => text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/[&<>"]/g, character => `&#${character.charCodeAt(0)};`);

/** The name of a column: A to Z, then AA, AB and so on. */
export function columnName(index: number) {
    let name = '';
    for (let left = index + 1; left > 0; left = Math.floor((left - 1) / 26)) {
        name = String.fromCharCode(65 + ((left - 1) % 26)) + name;
    }
    return name;
}

/** Names that Excel accepts, and no name twice. */
export function sheetNames(wanted: string[]) {
    const used = new Set<string>();
    return wanted.map((name, index) => {
        const plain = name.replace(NOT_IN_NAME, ' ').replace(/^'+|'+$/g, '').trim() || `Sheet ${index + 1}`;
        let unique = plain.slice(0, MAX_NAME);
        for (let count = 2; used.has(unique.toLowerCase()); count++) {
            const end = ` (${count})`;
            unique = plain.slice(0, MAX_NAME - end.length) + end;
        }
        used.add(unique.toLowerCase());
        return unique;
    });
}

function cellXml(text: string, row: number, column: number) {
    const place = `${columnName(column)}${row + 1}`;
    const value = text.trim();
    if (NUMBER.test(value) && value.replace(/\D/g, '').length <= 15) return `<c r="${place}"><v>${value}</v></c>`;
    return `<c r="${place}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

export function sheetXml(rows: string[][]) {
    const lines = rows.map((cells, row) => {
        const filled = cells.map((text, column) => (text === '' ? '' : cellXml(text, row, column))).join('');
        return `<row r="${row + 1}">${filled}</row>`;
    });
    return `${HEAD}<worksheet xmlns="${NAMESPACE}"><sheetData>${lines.join('')}</sheetData></worksheet>`;
}

/** A workbook with the given sheets. With none, it has one empty sheet: a workbook needs one. */
export async function writeXlsx(sheets: Sheet[]): Promise<Blob> {
    const all = sheets.length ? sheets : [{ name: 'Sheet 1', rows: [] }];
    const names = sheetNames(all.map(sheet => sheet.name));
    const zip = new JSZip();
    zip.file('[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        + all.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
        + '</Types>');
    zip.file('_rels/.rels', `${HEAD}<Relationships xmlns="${PACKAGE_RELATIONS}">`
        + `<Relationship Id="rId1" Type="${RELATIONS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    zip.file('xl/workbook.xml', `${HEAD}<workbook xmlns="${NAMESPACE}" xmlns:r="${RELATIONS}"><sheets>`
        + names.map((name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')
        + '</sheets></workbook>');
    zip.file('xl/_rels/workbook.xml.rels', `${HEAD}<Relationships xmlns="${PACKAGE_RELATIONS}">`
        + all.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${RELATIONS}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('')
        + '</Relationships>');
    all.forEach((sheet, index) => zip.file(`xl/worksheets/sheet${index + 1}.xml`, sheetXml(sheet.rows)));
    return zip.generateAsync({ type: 'blob', mimeType: XLSX_TYPE, compression: 'DEFLATE' });
}
