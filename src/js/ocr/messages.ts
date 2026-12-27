import { languageName, LanguageError, ORIENTATION_DATA } from '../utils/ocr-languages.js';
import { ModelError } from '../utils/ocr-models.js';
import { MODEL_DOWNLOAD, ModelLanguageError } from './engines/paddle-models.js';
import type { Progress } from './pipeline.js';
import { ProtectedPdfError } from './text-layer.js';
import { readableWords } from './text.js';
import type { OcrLine, OcrPage, OcrResult, OcrWord } from './types.js';

/** The engine is less sure of words below this, from 0 to 100. Most of those are still right. */
export const UNCERTAIN = 70;

export function describeTime(seconds: number) {
    if (seconds < 50) return 'less than a minute left';
    const minutes = Math.round(seconds / 60);
    return `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} left`;
}

/** What is going on, and how far it is, from 0 to 1. */
export function describeProgress(progress: Progress): { text: string; fraction: number } {
    if (progress.stage === 'download') {
        const name = progress.name === ORIENTATION_DATA ? 'the data to tell which way up a page is'
            : progress.name === MODEL_DOWNLOAD ? 'the AI model' : languageName(progress.name);
        return { text: `Downloading ${name}...`, fraction: 0 };
    }
    if (progress.stage === 'start') return { text: 'Starting the engine...', fraction: 0 };
    const { done, total, secondsLeft, resumed } = progress;
    const time = secondsLeft === null || done === total ? '' : `, ${describeTime(secondsLeft)}`;
    // Pages of work that was stopped, or that ended with the tab: see checkpoint.ts.
    const before = resumed ? ` (${resumed} read before)` : '';
    return { text: `Recognized ${done} of ${total} ${total === 1 ? 'page' : 'pages'}${before}${time}`, fraction: total ? done / total : 1 };
}

/** What is told when someone stopped the work after pages were read. */
export function describeStopped(read: number, total: number) {
    return `Stopped after ${read} of ${total} pages. What was read is kept on this device: start again to go on from there.`;
}

/** What is told of the pages that were to be read, and were not, when the work was stopped. */
export function describeLeft(left: number) {
    return left === 1 ? '1 page was not read.' : `${left} pages were not read.`;
}

export const listed = (names: string[]) => names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];

/** Why the AI engine cannot be used with the chosen languages. */
export function describeModelLanguages({ reason, languages }: ModelLanguageError) {
    const names = listed(languages.map(languageName));
    return reason === 'mixed'
        ? `The AI engine reads two writing systems in a document at most, so it cannot read ${names} together. Choose fewer languages, or the Standard engine.`
        : `The AI engine cannot read ${names}. Choose the Standard engine for ${languages.length > 1 ? 'these languages' : 'this language'}.`;
}

export function describeError(e: unknown): { title: string; message: string } {
    if (e instanceof ModelLanguageError) return { title: 'Language Not Available', message: describeModelLanguages(e) };
    if (e instanceof ModelError) {
        return {
            title: 'AI Model Not Available',
            message: 'Could not download the AI model. Please check your connection and try again. Once it is downloaded, it also works offline.',
        };
    }
    if (e instanceof LanguageError) {
        return {
            title: 'Language Not Available',
            message: `Could not download ${languageName(e.code)}. Please check your connection and try again. Languages you download while online also work offline.`,
        };
    }
    if (e instanceof ProtectedPdfError) {
        return { title: 'Protected PDF', message: 'This PDF is protected. Please remove the protection with the Decrypt tool first.' };
    }
    return { title: 'OCR Error', message: 'The text could not be recognized. The engine may have failed to load. Please try again.' };
}

export interface Suspect {
    page: OcrPage;
    line: OcrLine;
    word: OcrWord;
}

/** The words that someone should have a look at, in the order of the document. */
export function findSuspects(result: OcrResult, threshold = UNCERTAIN): Suspect[] {
    return result.pages.flatMap(page => page.lines.flatMap(line => readableWords(line)
        .filter(word => word.confidence < threshold && !word.corrected)
        .map(word => ({ page, line, word }))));
}

export const countWords = (result: OcrResult) =>
    result.pages.reduce((sum, page) => sum + page.lines.reduce((count, line) => count + readableWords(line).length, 0), 0);

const pages = (count: number) => `${count} ${count === 1 ? 'page' : 'pages'}`;
const list = (indexes: number[]) => indexes.map(index => index + 1).join(', ');

/** What came out, in a few sentences. */
export function describeResult(result: OcrResult, skipped: number[] = []) {
    const words = countWords(result);
    const withText = result.pages.filter(page => page.lines.some(line => readableWords(line).length)).length;
    const parts = [words
        ? `Found ${words.toLocaleString('en')} ${words === 1 ? 'word' : 'words'} on ${pages(withText)}.`
        : 'No text was found.'];
    const turned = result.pages.filter(page => page.orientation).length;
    if (turned) parts.push(`${pages(turned)} ${turned === 1 ? 'was' : 'were'} turned upright.`);
    const suspects = findSuspects(result).length;
    if (suspects) parts.push(`${suspects.toLocaleString('en')} ${suspects === 1 ? 'word is' : 'words are'} uncertain.`);
    if (result.failed.length) parts.push(`${result.failed.length === 1 ? 'Page' : 'Pages'} ${list(result.failed)} could not be read.`);
    if (skipped.length) parts.push(`${skipped.length === 1 ? 'Page' : 'Pages'} ${list(skipped)} changed in the meantime and got no text.`);
    return parts.join(' ');
}
