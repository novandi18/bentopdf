import type { Box, Matrix, OcrLine, OcrPage, OcrWord } from '../ocr/types.js';
import { applyToPoint, compose } from '../ocr/geometry.js';
import type { CoverChange, Rect } from './edit-engine.js';

/**
 * Recognized text is kept as words with their places on the scan. These are the tools
 * to show a line of it on the page, and to change its words.
 */

export const lineText = (line: OcrLine) => line.words.map(word => word.text).join(' ');

/** Where a box of the recognized picture is on the page as it is shown, in points. */
export function toViewRect(page: OcrPage, toView: Matrix, { x0, y0, x1, y1 }: Box): Rect {
    const matrix = compose(page.imageToPdf, toView);
    const corners = [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x0, y: y1 }, { x: x1, y: y1 }].map(corner => applyToPoint(matrix, corner));
    const xs = corners.map(corner => corner.x);
    const ys = corners.map(corner => corner.y);
    return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
}

const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;

/** In Arabic and Hebrew, the first word of a line is the rightmost. */
function isRightToLeft(line: OcrLine) {
    const first = line.words[0];
    const last = line.words[line.words.length - 1];
    return first && last !== first ? first.box.x0 > last.box.x0 : RIGHT_TO_LEFT.test(lineText(line));
}

const corrected = (text: string, box: Box): OcrWord => ({ text, confidence: 100, box, corrected: true });

/** Words next to each other in a part of the line, each as wide as its share of the letters. */
function spread(texts: string[], from: number, to: number, top: number, bottom: number, isReversed: boolean): OcrWord[] {
    // A gap is as wide as a letter.
    const units = texts.reduce((sum, text) => sum + [...text].length, 0) + texts.length - 1;
    const unit = (to - from) / units;
    let done = 0;
    return texts.map((text) => {
        const length = [...text].length;
        const start = from + done * unit;
        const end = start + length * unit;
        done += length + 1;
        // From the right edge to the left when the line is read that way.
        const [x0, x1] = isReversed ? [from + to - end, from + to - start] : [start, end];
        return corrected(text, { x0, y0: top, x1, y1: bottom });
    });
}

/**
 * The line with other text. Words that did not change stay where they are, with what
 * is known about them. Changed words take the place of the words that they replace,
 * and are marked as corrected by hand: they are not asked about again.
 *
 * A line without words is one that was removed.
 */
export function rewriteLine(line: OcrLine, text: string): OcrLine {
    const texts = text.trim().split(/\s+/).filter(Boolean);
    const old = line.words;
    if (!texts.length) return { ...line, words: [] };
    if (texts.length === old.length) {
        return { ...line, words: old.map((word, index) => (word.text === texts[index] ? word : corrected(texts[index], word.box))) };
    }

    const shortest = Math.min(old.length, texts.length);
    let head = 0;
    while (head < shortest && old[head].text === texts[head]) head++;
    let tail = 0;
    while (tail < shortest - head && old[old.length - 1 - tail].text === texts[texts.length - 1 - tail]) tail++;
    const replaced = old.slice(head, old.length - tail);
    const added = texts.slice(head, texts.length - tail);
    const isReversed = isRightToLeft(line);
    const { y0, y1 } = line.box;

    // Words were put between two others, or taken away: there is no place to take over, so all words move.
    if (!replaced.length || !added.length) {
        const known = new Map(old.map(word => [word.text, word]));
        return {
            ...line,
            words: spread(texts, line.box.x0, line.box.x1, y0, y1, isReversed).map((word) => {
                const same = known.get(word.text);
                return same ? { ...same, box: word.box } : word;
            }),
        };
    }
    const from = Math.min(...replaced.map(word => word.box.x0));
    const to = Math.max(...replaced.map(word => word.box.x1));
    return { ...line, words: [...old.slice(0, head), ...spread(added, from, to, y0, y1, isReversed), ...old.slice(old.length - tail)] };
}

/** The share of the size of a font that its tall letters rise above the baseline. */
const ASCENT_OF_SIZE = 0.72;

/**
 * What it takes to paint over a recognized line of a scan and to write other text in
 * its place: where the line is on the page as it is shown, and how large its letters are.
 */
export function coverOf(page: OcrPage, toView: Matrix, line: OcrLine, text: string): CoverChange {
    const matrix = compose(page.imageToPdf, toView);
    const box = toViewRect(page, toView, line.box);
    const from = applyToPoint(matrix, { x: line.baseline.x0, y: line.baseline.y0 });
    const to = applyToPoint(matrix, { x: line.baseline.x1, y: line.baseline.y1 });
    // Points for each pixel of the recognized picture.
    const scale = Math.sqrt(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]));
    const height = Math.min(box.width, box.height);
    const ascent = line.ascent > 0 ? line.ascent * scale : height * 0.7;
    // The box of a recognized line is tight. The soft edges of its letters reach a little further.
    const grow = Math.max(1, height * 0.1);
    return {
        box: { x: box.x - grow, y: box.y - grow, width: box.width + 2 * grow, height: box.height + 2 * grow },
        from,
        to,
        text,
        oldText: lineText(line),
        size: Math.max(4, ascent / ASCENT_OF_SIZE),
    };
}

/** The recognized pages without the lines that were removed. */
export function withoutEmptyLines<T extends { pages: OcrPage[] }>(result: T): T {
    return { ...result, pages: result.pages.map(page => ({ ...page, lines: page.lines.filter(line => line.words.length) })) };
}
