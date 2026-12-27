/** How far what was read is from what was written. Used by the benchmark page. */

/** The same text is the same string: one form of each letter, plain quotes, single spaces. */
export function normalize(text: string, isUnspaced = false) {
    const plain = text.normalize('NFKC')
        .replace(/[\u2018\u2019\u02BC`]/g, '\'')
        .replace(/[\u201C\u201D]/g, '"')
        .replace(/[\u2010-\u2015]/g, '-')
        .replace(/\s+/g, ' ')
        .trim();
    // Engines differ in where they put spaces between Chinese characters. That is not an error.
    return isUnspaced ? plain.replace(/ /g, '') : plain;
}

/** The fewest insertions, deletions and replacements that turn one list into the other. */
export function distance<T>(from: T[], to: T[]) {
    let previous = Array.from({ length: to.length + 1 }, (_, index) => index);
    for (let row = 1; row <= from.length; row++) {
        const current = [row];
        for (let column = 1; column <= to.length; column++) {
            current[column] = Math.min(
                previous[column] + 1,
                current[column - 1] + 1,
                previous[column - 1] + (from[row - 1] === to[column - 1] ? 0 : 1),
            );
        }
        previous = current;
    }
    return previous[to.length];
}

/** Character error rate: wrong characters for each character that was written. 0 is perfect. */
export function characterErrorRate(written: string, read: string) {
    const expected = Array.from(written);
    return expected.length ? distance(expected, Array.from(read)) / expected.length : 0;
}

/** Word error rate: wrong words for each word that was written. */
export function wordErrorRate(written: string, read: string) {
    const expected = written.split(' ').filter(Boolean);
    return expected.length ? distance(expected, read.split(' ').filter(Boolean)) / expected.length : 0;
}

/**
 * The part of the written words that was not read, 0 to 1, wherever they were read:
 * unlike the word error rate, this does not count a wrong order of the columns.
 */
export function wordsLost(written: string, read: string) {
    const left = new Map<string, number>();
    for (const word of read.split(' ').filter(Boolean)) left.set(word, (left.get(word) ?? 0) + 1);
    const expected = written.split(' ').filter(Boolean);
    let lost = 0;
    for (const word of expected) {
        const count = left.get(word) ?? 0;
        if (count) left.set(word, count - 1);
        else lost++;
    }
    return expected.length ? lost / expected.length : 0;
}

/** The part of the numbers in the text that was read, 0 to 1. Each number counts as often as it was written. */
export function numbersFound(written: string, read: string) {
    const numbers = (text: string) => text.match(/\d+(?:[.,:]\d+)*/g) ?? [];
    const left = numbers(read);
    const expected = numbers(written);
    let found = 0;
    for (const number of expected) {
        const index = left.indexOf(number);
        if (index < 0) continue;
        left.splice(index, 1);
        found++;
    }
    return expected.length ? found / expected.length : 1;
}

/**
 * How well the order of the lines was kept, 0 to 1: the longest run of lines that are
 * in the written order, for each line that was written. A line of the result counts
 * as the written line it is most like.
 */
export function orderKept(writtenLines: string[], readLines: string[]) {
    if (!writtenLines.length) return 1;
    const places = readLines.map((line) => {
        let best = -1;
        let bestRate = 0.5;
        writtenLines.forEach((written, index) => {
            const rate = characterErrorRate(written, line);
            if (rate < bestRate) [best, bestRate] = [index, rate];
        });
        return best;
    }).filter(place => place >= 0);
    // Longest increasing run of places.
    const ends: number[] = [];
    for (const place of places) {
        let low = 0;
        let high = ends.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (ends[middle] < place) low = middle + 1;
            else high = middle;
        }
        ends[low] = place;
    }
    return ends.length / writtenLines.length;
}

/** A word and where it is on the page, in pixels. */
export interface PlacedWord {
    text: string;
    x0: number;
    x1: number;
    y0: number;
    y1: number;
}

/**
 * How well the words are placed, 0 to 1: for each written word that was read on its
 * line, the part that the written and the read place share of the width that they
 * take together. 1 is the same place. Nothing when no word was read on its line.
 */
export function placement(written: PlacedWord[], read: PlacedWord[]): number | null {
    let total = 0;
    let found = 0;
    for (const word of written) {
        let best = -1;
        for (const candidate of read) {
            const middle = (candidate.y0 + candidate.y1) / 2;
            if (candidate.text !== word.text || middle < word.y0 || middle > word.y1) continue;
            const shared = Math.min(word.x1, candidate.x1) - Math.max(word.x0, candidate.x0);
            const together = Math.max(word.x1, candidate.x1) - Math.min(word.x0, candidate.x0);
            best = Math.max(best, together > 0 ? Math.max(0, shared) / together : 0);
        }
        if (best < 0) continue;
        total += best;
        found++;
    }
    return found ? total / found : null;
}
