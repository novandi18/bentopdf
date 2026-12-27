/**
 * The AI engine has a model for each writing system, and a document can be in two of
 * them. Each line is then read with the model for its own writing system.
 *
 * Every model also reads the Latin letters of English. So the model for the other
 * writing system reads all lines first, which shows what each line is written in:
 * its own letters, or Latin ones. Only the lines that are not in its own letters are
 * read again, with the second model.
 */

/** A line as a model read it, and how sure the model is of it, 0 to 1. */
export interface ReadLine {
    text: string;
    score: number;
}

/** The letters that a model is for. */
export interface Alphabet {
    /** Tells its letters. */
    own: RegExp;
    /**
     * Its letters that look like Latin ones, as the Cyrillic "о" and "с". A model
     * sometimes puts them for the Latin letters, so they do not show that a line is
     * in its writing system.
     */
    alike: Set<string>;
    /** It is the Latin alphabet, of which every model reads the letters of English. */
    isLatin: boolean;
}

const LETTER = /\p{L}/u;
/** A line with a smaller part of its letters in the writing system of a model is not in that writing system. */
const FEW = 0.15;
/** The second reading of a line has to be this much better. The first model knows the letters of both. */
const CLEARLY = 1.2;

/**
 * @param scripts Writing systems by their names in Unicode, such as "Cyrillic".
 * @param alike Their letters that look like Latin ones.
 */
export const alphabetOf = (scripts: string[], alike = ''): Alphabet => ({
    own: new RegExp(`[${scripts.map(name => `\\p{Script=${name}}`).join('')}]`, 'u'),
    alike: new Set(alike),
    isLatin: scripts.includes('Latin'),
});

/**
 * How many letters a text has, how many of them are of an alphabet, and how many of
 * those cannot be taken for Latin letters.
 */
export function countLetters(text: string, { own, alike }: Alphabet) {
    const count = { letters: 0, own: 0, clear: 0 };
    for (const character of text) {
        if (!LETTER.test(character)) continue;
        count.letters++;
        if (!own.test(character)) continue;
        count.own++;
        if (!alike.has(character)) count.clear++;
    }
    return count;
}

/**
 * Whether a line is to be read again with the other model: hardly any of its letters
 * are clearly of the model that read it. A line without letters, such as a number, is
 * read by every model.
 *
 * Two models of which neither is the Latin one do not read each other's letters. What
 * one makes of the letters of the other does not show whose line it is: the model for
 * Russian reads a line of Arabic as the digits in it, and is sure of them. Such models
 * both read every line.
 */
export function isForeign({ text }: ReadLine, alphabet: Alphabet, other: Alphabet) {
    if (!alphabet.isLatin && !other.isLatin) return true;
    const { letters, clear } = countLetters(text, alphabet);
    return clear < FEW * letters;
}

/** How much of a line a model read in its own letters, by how sure it is of the line. */
const fit = ({ text, score }: ReadLine, alphabet: Alphabet) => countLetters(text, alphabet).own * score;

/** Whether the second model read a line better than the first one, which read it as not its own. */
export function isBetter(second: ReadLine | undefined, secondAlphabet: Alphabet, first: ReadLine, firstAlphabet: Alphabet) {
    if (!second?.text) return false;
    const [was, is] = [fit(first, firstAlphabet), fit(second, secondAlphabet)];
    // In the letters of neither: a line of English, when neither model is the Latin one.
    if (!was && !is) return second.score > first.score;
    return is > CLEARLY * was;
}
