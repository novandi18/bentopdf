import { del, get, keys, set } from 'idb-keyval';
import { tesseractLanguages } from '../config/tesseract-languages.js';

// Tesseract looks for its languages in this same place, under these same names, so
// languages people used before are found here too.
const storageKey = (code: string) => `./${code}.traineddata`;
const STORAGE_KEY = /^\.\/(.+)\.traineddata$/;

const downloadUrl = (code: string) =>
    `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${code}/4.0.0_best_int/${code}.traineddata.gz`;

export class LanguageError extends Error {
    constructor(public reason: 'download' | 'storage', public code: string, cause: unknown) {
        super(`Language ${code}, ${reason}: ${cause}`);
        this.name = 'LanguageError';
    }
}

export const languageName = (code: string): string => tesseractLanguages[code] ?? code;

/** Files are stored packed. Those stored by Tesseract itself are already unpacked. */
async function isIntact(data: unknown) {
    if (!(data instanceof Uint8Array) || data.length === 0) return false;
    if (data[0] !== 0x1f || data[1] !== 0x8b) return true;
    try {
        const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
        return (await new Response(stream).arrayBuffer()).byteLength > 0;
    } catch {
        return false;
    }
}

export async function getStoredLanguages(): Promise<string[]> {
    try {
        const codes = (await keys()).map(key => STORAGE_KEY.exec(String(key))?.[1]).filter(Boolean);
        return codes.sort((a, b) => languageName(a).localeCompare(languageName(b)));
    } catch {
        return []; // Blocked site data, for example in a private window.
    }
}

export async function downloadLanguage(code: string) {
    let data: Uint8Array;
    try {
        const response = await fetch(downloadUrl(code));
        if (!response.ok) throw new Error(`Status ${response.status}`);
        data = new Uint8Array(await response.arrayBuffer());
        if (!(await isIntact(data))) throw new Error('The downloaded file is damaged.');
    } catch (e) {
        throw new LanguageError('download', code, e);
    }
    try {
        await set(storageKey(code), data);
    } catch (e) {
        throw new LanguageError('storage', code, e);
    }
}

export const removeLanguage = (code: string) => del(storageKey(code));

/** Downloads the languages that are missing or damaged, so that OCR can start. */
export async function ensureLanguages(codes: string[], onDownload: (code: string) => void) {
    for (const code of codes) {
        const stored = await get(storageKey(code)).catch(() => undefined);
        if (await isIntact(stored)) continue;
        onDownload(code);
        try {
            await downloadLanguage(code);
        } catch (e) {
            // Without storage, Tesseract downloads the language into memory itself.
            if (e.reason !== 'storage') throw e;
            console.warn(e);
        }
    }
}
