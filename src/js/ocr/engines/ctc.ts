/**
 * Where the words of a line are, for the AI engine. PaddleOCR.js gives the text of a
 * line and nothing about where in the line each word stands. But the model that reads
 * the line says it: it looks at the line in steps from left to right, and names the
 * character that it sees at each step. This reads that output a second time, and
 * keeps the steps.
 *
 * The arithmetic of how a line is given to the model is that of PaddleOCR.js 0.4.2.
 * The worker checks that this reading gives the same text as that of the library,
 * and gives no places for a line where it does not.
 */

/** A character that the model read, with the step at which it read it. */
export interface ReadCharacter {
    text: string;
    step: number;
    /** How sure the model is of it, 0 to 1. */
    probability: number;
}

export interface Reading {
    text: string;
    /** The mean of how sure the model is of the characters, as PaddleOCR.js gives it. */
    score: number;
    characters: ReadCharacter[];
}

/** A word and its place in the line, as parts of the length of the line from its left end. */
export interface WordSpan {
    text: string;
    from: number;
    to: number;
    /** 0 to 100. */
    confidence: number;
    /** The middles of its first and of its last character. */
    first: number;
    last: number;
}

/** The widest picture of a line that the model is given, in pixels. */
const MAX_WIDTH = 3200;
/** Ink and paper that are less apart than this, in shades of gray, are not told apart. */
const MIN_CONTRAST = 48;
// For the parts of a line that the model read nothing of. In heights of the picture of the line:
/** White that is narrower than this is white inside a word. */
const WORD_GAP = 0.12;
/**
 * Unread ink with less white than this between it is read again as one part. A digit
 * 1 has as much white around it as there is between words, so a number is not known
 * by the white in it. The model tells whether it is one number or two.
 */
const NUMBER_GAP = 0.35;
/** Ink that is narrower than this is a speck, a dot or a comma: a digit 1 is wider. */
const MIN_PART = 0.1;
/** White that is left around a part when it is read by itself. */
const PART_MARGIN = 0.15;
/** A character belongs to ink this close to it, where the model does not tell how far apart its characters are. */
const REACH = 0.15;
/** A number that was read by itself counts when the model is this sure of it, 0 to 1. A lone stroke is also a letter in many alphabets. */
const SURE = 0.6;
const SURE_OF_ONE = 0.9;
/** Signs that stand beside a number, and are read again with it. */
const BESIDE_NUMBER = /^[\s.,;:!?()[\]%\u060C\u061B\u061F-]$/;
/**
 * A number, as 12, 48,250.75, 9:30 or 14/03/2026, with the signs that can stand around
 * it. In text from right to left, the full stop after a number is at its left.
 */
const NUMBER = /^[.,;:\u060C\u061B]?[([]?\d+(?:[.,:/-]\d+)*[)\]]?[.,;:%\u060C\u061B]?$/;

/**
 * Reads the output of the model for one line: for each step, the number of the
 * character that is most likely. Number 0 stands for "nothing", and a character that
 * goes on over several steps is one character.
 */
export function decode(data: ArrayLike<number>, offset: number, steps: number, classes: number, dictionary: string[]): Reading {
    const characters: ReadCharacter[] = [];
    let previous = -1;
    for (let step = 0; step < steps; step++) {
        let best = 0;
        let highest = -Infinity;
        const start = offset + step * classes;
        for (let index = 0; index < classes; index++) {
            const value = data[start + index];
            if (value > highest) {
                highest = value;
                best = index;
            }
        }
        if (best > 0 && best !== previous && best - 1 < dictionary.length) {
            characters.push({ text: dictionary[best - 1], step, probability: highest });
        }
        previous = best;
    }
    return {
        text: characters.map(character => character.text).join(''),
        score: characters.length ? characters.reduce((sum, character) => sum + character.probability, 0) / characters.length : 0,
        characters,
    };
}

/**
 * How wide the picture of a line is when the model gets it. The line is made as tall
 * as the model wants it, and the picture is filled up to the width that the model
 * takes at least. "content" is the part of the picture that the line fills.
 */
export function modelWidths(cropWidth: number, cropHeight: number, [, height, baseWidth]: number[]) {
    const ratio = cropWidth / Math.max(1, cropHeight);
    const padded = Math.max(1, Math.min(MAX_WIDTH, Math.trunc(height * Math.max(baseWidth / Math.max(1, height), ratio))));
    return { padded, content: Math.min(padded, Math.ceil(height * ratio)) };
}

/** The order in which the library gives the lines to the model: the narrow ones first, and equal ones as they came. */
export function runOrder(paddedWidths: number[]) {
    return paddedWidths.map((_, index) => index).sort((a, b) => paddedWidths[a] - paddedWidths[b] || a - b);
}

function median(values: number[]) {
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/**
 * The words of a reading with their places. The model looked at a picture that was
 * `inputWidth` wide in `steps` steps, of which the line filled the first `contentWidth`.
 */
export function toWordSpans({ characters }: Reading, steps: number, inputWidth: number, contentWidth: number): WordSpan[] {
    if (!characters.length || !(steps > 0) || !(contentWidth > 0)) return [];
    const middle = ({ step }: ReadCharacter) => Math.min(1, ((step + 0.5) * inputWidth) / steps / contentWidth);
    const middles = characters.map(middle);
    // A character is about as wide as the characters are apart.
    const apart = middles.slice(1).map((value, index) => value - middles[index]).filter(value => value > 0);
    const width = apart.length ? median(apart) : 1;

    const spans: WordSpan[] = [];
    let word: ReadCharacter[] = [];
    const close = () => {
        if (!word.length) return;
        const first = middle(word[0]);
        const last = middle(word.at(-1));
        spans.push({
            text: word.map(character => character.text).join(''),
            from: Math.max(0, first - width / 2),
            to: Math.min(1, last + width / 2),
            confidence: Math.round(100 * Math.max(0, Math.min(1, word.reduce((sum, character) => sum + character.probability, 0) / word.length))),
            first,
            last,
        });
        word = [];
    };
    for (const character of characters) {
        if (/^\s+$/.test(character.text)) close();
        else word.push(character);
    }
    close();
    // Words do not lie over each other: where they would, they meet halfway.
    for (let index = 1; index < spans.length; index++) {
        const before = spans[index - 1];
        const after = spans[index];
        if (before.to > after.from) before.to = after.from = (before.to + after.from) / 2;
    }
    return spans;
}

/**
 * The darkest shade in each column of the picture of a line, 0 to 255. Only the
 * middle of the height counts: the top and the bottom can show the neighbouring lines.
 */
export function columnInk(data: ArrayLike<number>, width: number, height: number, channels: number) {
    const ink = new Uint8Array(width).fill(255);
    const top = Math.floor(height * 0.15);
    const bottom = Math.max(top + 1, Math.ceil(height * 0.85));
    for (let y = top; y < bottom && y < height; y++) {
        for (let x = 0; x < width; x++) {
            const at = (y * width + x) * channels;
            const shade = channels >= 3 ? 0.299 * data[at] + 0.587 * data[at + 1] + 0.114 * data[at + 2] : data[at];
            if (shade < ink[x]) ink[x] = shade;
        }
    }
    return ink;
}

/** Tells which columns of the picture of a line are white. Nothing without clear ink and paper, as with light text on dark. */
function whiteOf(ink: Uint8Array | null) {
    if (!ink?.length) return null;
    const sorted = Array.from(ink).sort((a, b) => a - b);
    const dark = sorted[Math.floor(sorted.length * 0.1)];
    const light = sorted[Math.floor(sorted.length * 0.9)];
    if (light - dark < MIN_CONTRAST) return null;
    return (x: number) => ink[x] > (dark + light) / 2;
}

/**
 * Puts the ends of the words where the white between them is. The steps of the model
 * tell where a word is to about half a character. The picture tells it exactly, but
 * only the steps tell which of its gaps are between words. Without clear ink and
 * paper, as with light text on dark, the words stay where the steps put them.
 */
export function snapToGaps(spans: WordSpan[], ink: Uint8Array | null): WordSpan[] {
    const isWhite = whiteOf(ink);
    if (!isWhite || !spans.length) return spans;
    const width = ink.length;
    const column = (part: number) => Math.max(0, Math.min(width - 1, Math.round(part * width)));
    const result = spans.map(span => ({ ...span }));

    // The widest white between the last character of a word and the first of the next.
    for (let index = 1; index < result.length; index++) {
        const before = result[index - 1];
        const after = result[index];
        let best: { from: number; to: number } | null = null;
        let start = -1;
        const end = column(after.first);
        for (let x = column(before.last); x <= end; x++) {
            const isOpen = x < end && isWhite(x);
            if (isOpen && start < 0) start = x;
            if (!isOpen && start >= 0) {
                if (!best || x - start > best.to - best.from) best = { from: start, to: x };
                start = -1;
            }
        }
        if (!best) continue;
        before.to = best.from / width;
        after.from = best.to / width;
    }
    // The line begins and ends where its ink does.
    let left = 0;
    while (left < width && isWhite(left)) left++;
    let right = width;
    while (right > 0 && isWhite(right - 1)) right--;
    if (left / width <= result[0].first) result[0].from = left / width;
    if (right / width >= result.at(-1).last) result.at(-1).to = right / width;
    return result;
}

/** A word of a line and where it is, as parts of the length of the line from its left end. */
export interface WordPlace {
    text: string;
    from: number;
    to: number;
    /** 0 to 100. */
    confidence: number;
}

/** What is known of the picture of a line before the model reads it. */
export interface Crop {
    /** How wide the model gets it, and how much of that the line fills, in pixels. */
    padded: number;
    content: number;
    /** The darkest shade of each of its columns, where the picture could be read. */
    ink: Uint8Array | null;
}

/** What the model said of the lines that it was given at one time. */
export interface Batch {
    readings: Reading[];
    steps: number;
    /** How wide the pictures of these lines were, in pixels: that of the widest of them. */
    inputWidth: number;
}

/** Reads what the model gives for several lines at a time: for each line, each step and each character a number. */
export function readBatch(data: ArrayLike<number>, dims: readonly number[], inputWidth: number, dictionary: string[]): Batch {
    if (dims.length !== 3) throw new Error('The model that reads the lines gave something else than lines.');
    const [count, steps, classes] = dims;
    const readings: Reading[] = [];
    for (let index = 0; index < count; index++) readings.push(decode(data, index * steps * classes, steps, classes, dictionary));
    return { readings, steps, inputWidth };
}

/** What the model said of one line: what it read, in how many steps, of a picture how wide. */
export interface Heard {
    reading: Reading;
    steps: number;
    inputWidth: number;
}

/**
 * What the model said of each line, for the lines in the order in which the library
 * was asked to read them. Nothing for a line of which the reading here is not the text
 * that the library gives: then something is not as it is thought to be.
 */
export function readingsOf(texts: string[], crops: Crop[], batches: Batch[]): (Heard | null)[] {
    const read = batches.flatMap(({ readings, steps, inputWidth }) => readings.map(reading => ({ reading, steps, inputWidth })));
    if (read.length !== crops.length || texts.length !== crops.length) return texts.map(() => null);
    const heard: (Heard | null)[] = texts.map(() => null);
    runOrder(crops.map(crop => crop.padded)).forEach((line, turn) => {
        if (read[turn].reading.text === texts[line]) heard[line] = read[turn];
    });
    return heard;
}

/** The words of a line with their places. */
export function wordsOf({ reading, steps, inputWidth }: Heard, { content, ink }: Crop): WordPlace[] {
    return snapToGaps(toWordSpans(reading, steps, inputWidth, content), ink)
        .map(({ text, from, to, confidence }) => ({ text, from, to, confidence }));
}

/** The words of each line with their places: see readingsOf. */
export function placeWords(texts: string[], crops: Crop[], batches: Batch[]): (WordPlace[] | null)[] {
    return readingsOf(texts, crops, batches).map((heard, line) => heard && wordsOf(heard, crops[line]));
}

/** A part of the picture of a line: its columns from the first to before the last. */
export interface Part {
    from: number;
    to: number;
}

/** A part that was read by itself. */
export interface ReadPart extends Part {
    text: string;
    /** How sure the model is of it, 0 to 1. */
    score: number;
}

/** In which column of the picture of a line a character is. */
const columnOf = ({ step }: ReadCharacter, { steps, inputWidth }: Heard, { content, ink }: Crop) =>
    Math.min(1, ((step + 0.5) * inputWidth) / steps / content) * ink.length;

/**
 * The parts of a line that have ink, of which the model read nothing but signs. The
 * model for the Arabic alphabet leaves out the numbers in a line of text, and reads
 * the same numbers well when they stand alone. So what it left out is read again by
 * itself: see addNumbers. `height` is that of the picture of the line, in pixels.
 */
export function unreadParts(heard: Heard, crop: Crop, height: number): Part[] {
    const isWhite = whiteOf(crop.ink);
    if (!isWhite) return [];
    const width = crop.ink.length;
    // The ink of the line in runs, joined where the white between them is narrower than that between words.
    const runs: Part[] = [];
    for (let x = 0; x < width; x++) {
        if (isWhite(x)) continue;
        const last = runs.at(-1);
        if (last && x - last.to < WORD_GAP * height) last.to = x + 1;
        else runs.push({ from: x, to: x + 1 });
    }
    const read = heard.reading.characters.filter(character => !BESIDE_NUMBER.test(character.text)).map(character => columnOf(character, heard, crop));
    const apart = read.slice(1).map((column, index) => column - read[index]).filter(distance => distance > 0);
    // A character belongs to the ink within half of how far the characters are apart. Never
    // more than a part of the height was tried, and read fewer numbers (bench/, script "arabic").
    const reach = apart.length ? median(apart) / 2 : REACH * height;
    const isUnread = (run: Part) => !read.some(column => column >= run.from - reach && column <= run.to + reach);
    const margin = Math.round(PART_MARGIN * height);
    // Each part with its ink, which is narrower than the part by the white around it.
    type Found = { part: Part; ink: Part };
    const found: Found[] = [];
    let previous: { run: Part; found: Found | null } | undefined;
    runs.forEach((run, index) => {
        let mine: Found | null = null;
        if (isUnread(run)) {
            if (previous?.found && run.from - previous.run.to < NUMBER_GAP * height) {
                mine = previous.found;
            } else {
                // With white around it, but none of the ink of its neighbours.
                const from = Math.max(previous ? Math.ceil((previous.run.to + run.from) / 2) : 0, run.from - margin);
                mine = { part: { from, to: 0 }, ink: { from: run.from, to: 0 } };
                found.push(mine);
            }
            const after = runs[index + 1];
            mine.part.to = Math.min(after ? Math.floor((after.from + run.to) / 2) : width, run.to + margin);
            mine.ink.to = run.to;
        }
        previous = { run, found: mine };
    });
    return found.filter(({ ink }) => ink.to - ink.from >= MIN_PART * height).map(({ part }) => part);
}

/**
 * The numbers in a part that was read by itself, when it has nothing but numbers and
 * the model is sure of them. Nothing otherwise.
 */
export function numbersIn({ text, score }: Pick<ReadPart, 'text' | 'score'>): string[] | null {
    const words = text.trim().split(/\s+/).filter(Boolean);
    if (!words.length || !words.every(word => NUMBER.test(word))) return null;
    return score >= (words.join('') === '1' ? SURE_OF_ONE : SURE) ? words : null;
}

/**
 * What the model said of a line, with the numbers in it that were read by themselves.
 * Each number is a word of its own at its place. The signs that the model did read
 * there are left out, as the number was read with them.
 */
export function addNumbers(heard: Heard, crop: Crop, parts: ReadPart[]): Heard {
    const numbers = parts.flatMap((part) => {
        const words = numbersIn(part);
        return words ? [{ ...part, text: words.join(' ') }] : [];
    });
    if (!numbers.length || !crop.ink?.length) return heard;
    const toStep = (column: number) => ((column / crop.ink.length) * crop.content * heard.steps) / heard.inputWidth - 0.5;
    const isInside = (character: ReadCharacter) => numbers.some((part) => {
        const column = columnOf(character, heard, crop);
        return column >= part.from && column <= part.to;
    });
    const space = (column: number, probability: number): ReadCharacter => ({ text: ' ', step: toStep(column), probability });
    const characters = [
        ...heard.reading.characters.filter(character => !isInside(character)),
        ...numbers.flatMap(({ from, to, text, score }) => {
            const digits = Array.from(text);
            const each = (to - from) / (digits.length + 2);
            return [
                space(from + each / 2, score),
                ...digits.map((digit, index) => ({ text: digit, step: toStep(from + (index + 1.5) * each), probability: score })),
                space(to - each / 2, score),
            ];
        }),
    ].sort((a, b) => a.step - b.step)
        // No spaces at the ends, and one between two words.
        .filter((character, index, all) => character.text !== ' ' || (index > 0 && all[index - 1].text !== ' '));
    while (characters.at(-1)?.text === ' ') characters.pop();
    return {
        ...heard,
        reading: {
            text: characters.map(character => character.text).join(''),
            score: characters.length ? characters.reduce((sum, character) => sum + character.probability, 0) / characters.length : 0,
            characters,
        },
    };
}

/**
 * The library leaves out the lines of which it is not sure, and does not say which.
 * It keeps the order, so each line that it gives is the next one that was read with
 * the same text and the same sureness. This gives what belongs to each line it gives.
 */
export function matchLines<T>(given: { text: string; score: number }[], read: { text: string; score: number; value: T }[]): (T | null)[] {
    let next = 0;
    return given.map(({ text, score }) => {
        while (next < read.length && (read[next].text !== text || read[next].score !== score)) next++;
        return next < read.length ? read[next++].value : null;
    });
}
