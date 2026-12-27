import { writeXlsx } from '../utils/xlsx.js';
import type { Sheet } from '../utils/xlsx.js';
import { EXPORT_TYPES, exportAs } from './export.js';
import type { ExportFormat } from './export.js';
import { tableRows, toTabs } from './text.js';
import type { OcrResult } from './types.js';

export { tableRows, toTabs };

/** A table as its text: the cells row by row. Every row has a cell for every column. */
export interface TableText {
    /** The page it is on, counted from 0, and which of its tables it is. */
    pageIndex: number;
    table: number;
    rows: string[][];
}

/** The tables of the pages that have text, in the order of the pages. */
export function tablesOf(result: OcrResult): TableText[] {
    return result.pages.flatMap(page => (page.tables ?? [])
        .map((_, table) => ({ pageIndex: page.pageIndex, table, rows: tableRows(page, table) }))
        .filter(({ rows }) => rows.some(row => row.some(Boolean))));
}

export const tableName = ({ pageIndex, table }: Pick<TableText, 'pageIndex' | 'table'>) => `Page ${pageIndex + 1} - Table ${table + 1}`;

/**
 * In a CSV file, a spreadsheet runs a cell that begins like a formula. What a scan
 * says is not to be trusted with that, so such a cell gets a quote in front, which
 * makes it text. A number with a sign, as "-12.50" or "+62 812 555", is left as it is.
 */
const safeCell = (text: string) => (/^[=@\t\r]|^[+-](?![\d\s().,-]*$)/.test(text) ? `'${text}` : text);

/** The rows as CSV: cells with a comma, a quote or a line break in them are quoted. */
export function toCsv(rows: string[][]) {
    return rows.map(row => row.map((cell) => {
        const text = safeCell(cell);
        return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    }).join(',')).join('\r\n');
}

/** All tables in one CSV file, with an empty line and their name between them when there are several. */
export function tablesToCsv(tables: TableText[]) {
    // Excel takes a file without this mark for one in the encoding of the computer.
    const mark = '\uFEFF';
    if (tables.length === 1) return mark + toCsv(tables[0].rows);
    return mark + tables.map(table => `${toCsv([[tableName(table)]])}\r\n${toCsv(table.rows)}`).join('\r\n\r\n');
}

/** All tables in one workbook, each on a sheet of its own. Its cells are text or numbers, never formulas. */
export function tablesToXlsx(tables: TableText[]): Promise<Blob> {
    const sheets: Sheet[] = tables.map(table => ({ name: tableName(table), rows: table.rows }));
    return writeXlsx(sheets);
}

/** The files that the tables alone can be saved as. */
export const TABLE_FORMATS = {
    'tables-csv': { name: 'Tables (CSV)', extension: 'csv' },
    'tables-xlsx': { name: 'Tables (Excel)', extension: 'xlsx' },
};
type TableFormat = keyof typeof TABLE_FORMATS;

const isTableFormat = (format: string): format is TableFormat => format in TABLE_FORMATS;

/**
 * Puts the formats for tables in a list of formats for the text when the result has
 * tables, and takes them out when it has none.
 */
export function offerTableFormats(list: HTMLSelectElement, result: OcrResult | null | undefined) {
    const hasTables = Boolean(result) && tablesOf(result).length > 0;
    for (const [format, { name }] of Object.entries(TABLE_FORMATS)) {
        const option = Array.from(list.options).find(({ value }) => value === format);
        if (hasTables && !option) list.add(new Option(name, format));
        if (!hasTables) option?.remove();
    }
}

/** The result as a file in a format of the list: one for the text, or one for the tables. */
export async function exportFile(format: string, result: OcrResult): Promise<{ file: Blob; extension: string }> {
    if (!isTableFormat(format)) return { file: exportAs(format as ExportFormat, result), extension: EXPORT_TYPES[format as ExportFormat].extension };
    const tables = tablesOf(result);
    const file = format === 'tables-csv' ? new Blob([tablesToCsv(tables)], { type: 'text/csv;charset=utf-8' }) : await tablesToXlsx(tables);
    return { file, extension: TABLE_FORMATS[format].extension };
}

/** The tables of a page for pasting into a spreadsheet, with an empty line between them. */
export function pageTablesToTabs(page: OcrResult['pages'][number]) {
    return (page.tables ?? []).map((_, table) => toTabs(tableRows(page, table))).filter(Boolean).join('\n\n');
}
