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

/** The text of a page as it is on the page: line by line, with an empty line between paragraphs. */
export function pageText(page: OcrPage) {
    return paragraphs(page).map(lines => lines.map(lineText).join('\n')).join('\n\n');
}

/** Height of a line, from the bottom of letters like "p" to the top of letters like "d". */
export const lineHeight = (line: OcrLine) => line.ascent + (line.descent ?? 0);
