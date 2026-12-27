import { describe, it, expect } from 'vitest';
import { alphabetOf, countLetters, isBetter, isForeign } from '@/js/ocr/engines/scripts';

const CYRILLIC = alphabetOf(['Cyrillic'], 'аеорсухАВЕКМНОРСТХ');
const LATIN = alphabetOf(['Latin']);
const ARABIC = alphabetOf(['Arabic']);
const CHINESE = alphabetOf(['Han', 'Hiragana', 'Katakana']);
const sure = (text: string, score = 0.95) => ({ text, score });

describe('The writing system of a line that a model read', () => {
  it('should count the letters of an alphabet among all letters', () => {
    expect(countLetters('Привет, мир! 2024', CYRILLIC)).toEqual({ letters: 9, own: 9, clear: 6 });
    expect(countLetters('Windows и Linux', CYRILLIC)).toEqual({ letters: 13, own: 1, clear: 1 });
    expect(countLetters('12.5 % (3)', CYRILLIC)).toEqual({ letters: 0, own: 0, clear: 0 });
    expect(countLetters('日本語のテキスト abc', CHINESE)).toEqual({ letters: 11, own: 8, clear: 8 });
    // The marks of a letter are not letters: they would count each letter twice.
    expect(countLetters('كِتَاب', ARABIC)).toMatchObject({ letters: 4, own: 4 });
    // The digits of a writing system are not its letters.
    expect(countLetters('٣٤٥', ARABIC)).toMatchObject({ letters: 0, own: 0 });
    expect(LATIN.isLatin).toBe(true);
    expect(CYRILLIC.isLatin).toBe(false);
  });

  it('should have a line read again of which hardly a letter is clearly of the model that read it', () => {
    expect(isForeign(sure('Der schnelle braune Fuchs'), CYRILLIC, LATIN)).toBe(true);
    expect(isForeign(sure('Съешь ещё этих булок'), CYRILLIC, LATIN)).toBe(false);
    // Words of both: the model for the Latin alphabet does not read the Russian ones.
    expect(isForeign(sure('Работает в Windows и Linux'), CYRILLIC, LATIN)).toBe(false);
    expect(isForeign(sure('Windows и Linux'), CYRILLIC, LATIN)).toBe(true);
    // Latin letters for which the model put Cyrillic ones that look the same.
    expect(isForeign(sure('Dеr sсhnеllе brаunе Fuсhs'), CYRILLIC, LATIN)).toBe(true);
    // A model reads a line without letters as well as any other.
    expect(isForeign(sure('48 250,00'), CYRILLIC, LATIN)).toBe(false);
    expect(isForeign(sure(''), CYRILLIC, LATIN)).toBe(false);
  });

  it('should have every line read by both models when neither is the one for the Latin alphabet', () => {
    // Seen: the model for Russian reads a line of Arabic as the digits in it, and is sure of them.
    expect(isForeign(sure('914639104    48250', 0.84), CYRILLIC, ARABIC)).toBe(true);
    expect(isForeign(sure('Съешь ещё этих булок'), CYRILLIC, ARABIC)).toBe(true);
    expect(isForeign(sure('هذا سطر'), ARABIC, CHINESE)).toBe(true);
    // The model for the Latin alphabet would read Russian as the Latin letters that look like it.
    expect(isForeign(sure('Съешь ещё этих булок', 0.5), CYRILLIC, LATIN)).toBe(false);
  });

  it('should keep of a line the reading with clearly more letters of the model that read it', () => {
    expect(isBetter(sure('Der schnelle Fuchs'), LATIN, sure('Dег sсhnеllе Fuсhs', 0.6), CYRILLIC)).toBe(true);
    // How sure a model is counts: letters that it guessed are worth less.
    expect(isBetter(sure('abcdef', 0.2), LATIN, sure('абв', 0.9), CYRILLIC)).toBe(false);
    expect(isBetter(sure('abcdef', 0.9), LATIN, sure('абв', 0.9), CYRILLIC)).toBe(true);
    // A word in capitals that both alphabets have: the first model knows both, and chose.
    expect(isBetter(sure('MOCKBA', 0.97), LATIN, sure('МОСКВА', 0.95), CYRILLIC)).toBe(false);
    expect(isBetter(sure('中文文本的一行'), CHINESE, sure('لا ىلع', 0.4), ARABIC)).toBe(true);
    expect(isBetter(sure('一二', 0.3), CHINESE, sure('هذا سطر من النص العربي', 0.7), ARABIC)).toBe(false);
    // Only the digits of a line were read, by the model that does not know its letters.
    expect(isBetter(sure('رقم 48250 في'), ARABIC, sure('48250', 0.84), CYRILLIC)).toBe(true);
  });

  it('should keep the surer reading of a line that is in the letters of neither model', () => {
    const english = (score: number) => sure('Invoice number', score);
    expect(isBetter(english(0.9), CHINESE, english(0.8), ARABIC)).toBe(true);
    expect(isBetter(english(0.8), CHINESE, english(0.9), ARABIC)).toBe(false);
    expect(isBetter(english(0.9), CHINESE, english(0.9), ARABIC)).toBe(false);
  });

  it('should keep the first reading when the second model read nothing', () => {
    expect(isBetter(sure('', 0), LATIN, sure('abc', 0.5), CYRILLIC)).toBe(false);
    expect(isBetter(undefined, LATIN, sure('abc', 0.5), CYRILLIC)).toBe(false);
  });
});
