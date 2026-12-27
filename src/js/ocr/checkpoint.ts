import { createStore, delMany, get, getMany, keys as allKeys, setMany } from 'idb-keyval';
import type { UseStore } from 'idb-keyval';
import type { OcrPage } from './types.js';

/**
 * What was read on pages, kept on this device until the text is in the PDF.
 *
 * Reading a few hundred pages takes many minutes. With this, the work goes on where it
 * was after the tab was closed or the work was stopped: a page whose picture was read
 * before, with the same settings, is not read again.
 *
 * The key of a page is made of its picture and not of the file. The editor writes its
 * file anew each time, and a page that was changed since has to be read again.
 */

/** Milliseconds for which what was read is kept. Later, nobody goes on with the work. */
export const KEEP = 3 * 24 * 60 * 60 * 1000;
/** Counted up when what is stored of a page changes its form. */
const VERSION = 1;
/** Before the key of a page: the key of the time at which it was stored. Read without the page, which is large. */
const TIME = 'at:';

type StoredPage = Omit<OcrPage, 'pageIndex'>;

let store: UseStore | undefined;
/** Opened when it is first needed. Kept apart from the languages, which are stored for good. */
const open = () => (store ??= createStore('bentopdf-ocr-work', 'pages'));

/** The keys of the pages that went through here, to forget what is stored of them later. */
const keysOfPages = new WeakMap<OcrPage, string>();

function toWords(bytes: Uint8Array | Uint8ClampedArray) {
    if (bytes.byteOffset % 4 === 0 && bytes.byteLength % 4 === 0) return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
    const padded = new Uint8Array(Math.ceil(bytes.byteLength / 4) * 4);
    padded.set(bytes);
    return new Uint32Array(padded.buffer);
}

/**
 * MurmurHash3, with 32-bit words in place of bytes. Not for secrets: it only tells
 * pictures apart, and it does that for a whole page in a few hundredths of a second.
 */
export function hash(bytes: Uint8Array | Uint8ClampedArray, seed: number) {
    const words = toWords(bytes);
    let result = seed;
    for (let index = 0; index < words.length; index++) {
        let word = Math.imul(words[index], 0xcc9e2d51);
        word = (word << 15) | (word >>> 17);
        result ^= Math.imul(word, 0x1b873593);
        result = (result << 13) | (result >>> 19);
        result = (Math.imul(result, 5) + 0xe6546b64) | 0;
    }
    result ^= bytes.byteLength;
    result = Math.imul(result ^ (result >>> 16), 0x85ebca6b);
    result = Math.imul(result ^ (result >>> 13), 0xc2b2ae35);
    return ((result ^ (result >>> 16)) >>> 0).toString(16).padStart(8, '0');
}

/**
 * Names what an engine reads on a picture with these settings. Two pages have the same
 * key when they look the same to the engine, and no other two in practice: the key has
 * 128 bits.
 */
export function keyOf(canvas: HTMLCanvasElement, settings: unknown) {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const about = new TextEncoder().encode(JSON.stringify([VERSION, canvas.width, canvas.height, settings]));
    return hash(data, 1) + hash(data, 2) + hash(about, 1) + hash(about, 2);
}

/** What was read before on the picture with this key, as the page with this number. Nothing when that is not kept. */
export async function recall(key: string, pageIndex: number, now = Date.now()): Promise<OcrPage | null> {
    try {
        const [stored, savedAt] = await getMany<StoredPage | number>([key, TIME + key], open()) as [StoredPage, number];
        if (!stored || !(now - savedAt <= KEEP)) return null;
        const page = { ...stored, pageIndex };
        keysOfPages.set(page, key);
        return page;
    } catch {
        // Without the store, each page is read. That is all.
        return null;
    }
}

/** Keeps what was read on the picture with this key. */
export async function keep(key: string, page: OcrPage, now = Date.now()) {
    keysOfPages.set(page, key);
    const { pageIndex, ...stored } = page;
    try {
        await setMany([[key, stored], [TIME + key, now]], open());
    } catch (e) {
        console.warn('What was read could not be kept. The work cannot be gone on with later.', e);
    }
}

/** Forgets what is kept of these pages: their text is in the PDF now. */
export async function forget(pages: OcrPage[]) {
    const known = pages.map(page => keysOfPages.get(page)).filter(Boolean);
    if (!known.length) return;
    try {
        await delMany(known.flatMap(key => [key, TIME + key]), open());
    } catch {
        // It is forgotten when it is old.
    }
}

/** Forgets what was kept for so long that nobody goes on with the work. */
export async function forgetOld(now = Date.now()) {
    try {
        const times = (await allKeys<string>(open())).filter(key => key.startsWith(TIME));
        const old: string[] = [];
        for (const time of times) {
            if (!(now - await get<number>(time, open()) <= KEEP)) old.push(time, time.slice(TIME.length));
        }
        if (old.length) await delMany(old, open());
    } catch {
        // Tried again the next time.
    }
}
