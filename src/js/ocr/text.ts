import type { OcrLine, OcrPage, OcrWord } from './types.js';

// Chinese and Japanese are written without spaces between the words. An engine still
// returns them in pieces, which must not get a space between them.
const NO_SPACE = /[\u2E80-\u2FDF\u3000-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]|[\uD840-\uD87F][\uDC00-\uDFFF]/;

// Hebrew, Arabic and the writing systems that are related to them.
const RIGHT_TO_LEFT = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC]/;

/** Whether the text has letters that are read from right to left. */
export const isRightToLeft = (text: string) => RIGHT_TO_LEFT.test(text);

const lastCharacter = (text: string) => Array.from(text).at(-1) ?? '';
const firstCharacter = (text: string) => Array.from(text)[0] ?? '';

/** Whether a space belongs between two words that follow each other in a line. */
export function needsSpace(before: string, after: string) {
    return !(NO_SPACE.test(lastCharacter(before)) && NO_SPACE.test(firstCharacter(after)));
}

/** The words that have text, in the order in which they are read. */
export const readableWords = (line: OcrLine): OcrWord[] => line.words.filter(word => word.text.trim());

export function joinWords(words: string[]) {
    return words.reduce((text, word, index) => text + (index && needsSpace(words[index - 1], word) ? ' ' : '') + word, '');
}

export const lineText = (line: OcrLine) => joinWords(readableWords(line).map(word => word.text.trim()));

/**
 * The lines of a paragraph as one line of running text. A word that was divided at
 * the end of a line is put together again.
 */
export function joinLines(lines: string[]) {
    return lines.reduce((text, line) => {
        if (!text) return line;
        if (/\p{L}-$/u.test(text) && /^\p{Ll}/u.test(line)) return text.slice(0, -1) + line;
        return joinWords([text, line]);
    }, '');
}

/** The text of the cells of one table of a page. A cell with several lines is one line of running text. */
export function tableRows(page: OcrPage, table: number): string[][] {
    const size = page.tables?.[table];
    if (!size) return [];
    const cells: OcrLine[][][] = Array.from({ length: size.rows }, () => Array.from({ length: size.columns }, () => []));
    for (const line of page.lines) {
        if (line.cell?.table !== table || !readableWords(line).length) continue;
        cells[line.cell.row]?.[line.cell.column]?.push(line);
    }
    return cells.map(row => row.map(lines => joinLines(lines.map(lineText))));
}

/** A table of a page as a whole: the text of its cells row by row, and its lines. */
export interface TablePart { table: number; rows: string[][]; lines: OcrLine[] }
/** A part of a page: a paragraph, or a table. */
export type PagePart = { lines: OcrLine[] } | TablePart;

export const isTable = (part: PagePart): part is TablePart => 'rows' in part;

/** The paragraphs and the tables of a page, in the order in which they are read. */
export function pageParts(page: OcrPage): PagePart[] {
    const parts: PagePart[] = [];
    const tables = new Map<number, TablePart>();
    let last: number | undefined;
    for (const line of page.lines) {
        if (!readableWords(line).length) continue;
        const table = page.tables?.[line.cell?.table] ? line.cell.table : undefined;
        if (table !== undefined) {
            // The whole table stands where its first line is.
            if (!tables.has(table)) {
                tables.set(table, { table, rows: tableRows(page, table), lines: [] });
                parts.push(tables.get(table));
            }
            tables.get(table).lines.push(line);
            last = undefined;
            continue;
        }
        const current = parts.at(-1);
        if (!current || isTable(current) || line.paragraph !== last) parts.push({ lines: [line] });
        else current.lines.push(line);
        last = line.paragraph;
    }
    return parts;
}

/** The rows of a table as they are pasted into a spreadsheet: a tab between the cells. */
export function toTabs(rows: string[][]) {
    return rows.map(row => row.map(cell => cell.replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n');
}

/** The lines of a page that have text, in groups that are each one paragraph. */
export function paragraphs(page: OcrPage): OcrLine[][] {
    const groups: OcrLine[][] = [];
    let last: number | undefined;
    for (const line of page.lines) {
        if (!readableWords(line).length) continue;
        if (!groups.length || line.paragraph !== last) groups.push([]);
        groups.at(-1).push(line);
        last = line.paragraph;
    }
    return groups;
}

/**
 * The text of a page as it is on the page: line by line, with an empty line between
 * paragraphs. A table is row by row, with a tab between its cells.
 */
export function pageText(page: OcrPage) {
    return pageParts(page).map(part => (isTable(part) ? toTabs(part.rows) : part.lines.map(lineText).join('\n'))).join('\n\n');
}

/** Height of a line, from the bottom of letters like "p" to the top of letters like "d". */
export const lineHeight = (line: OcrLine) => line.ascent + (line.descent ?? 0);
