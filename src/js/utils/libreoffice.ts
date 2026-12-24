import type { WorkerBrowserConverter } from '@matbee/libreoffice-converter/browser';
import { version } from '@matbee/libreoffice-converter/package.json';
import { isOutdated } from '../pwa.js';
import { fetchFile } from './helpers.js';

export type ConversionFailure = 'unsupported' | 'download' | 'timeout' | 'document' | 'engine';

export class ConversionError extends Error {
    constructor(public reason: ConversionFailure, message: string) {
        super(message);
        this.name = 'ConversionError';
    }
}

export type ProgressCallback = (message: string) => void;
type Engine = { wasm: Blob; data: Blob };

// Put here by scripts/prepare-engines.mjs.
const ENGINE_URL = `${import.meta.env.BASE_URL}libreoffice/${version}/`;
const CACHE_PREFIX = 'libreoffice-';
const CACHE_NAME = `${CACHE_PREFIX}${version}`;
const WASM_TYPE = 'application/wasm';
const SCRIPTS = ['converter.worker.js', 'soffice.js', 'soffice.worker.js'];
const PACKED_FILES = ['soffice.wasm.gz', 'soffice.data.gz'];
const START_TIMEOUT = 3 * 60 * 1000;
const CONVERT_TIMEOUT = 3 * 60 * 1000;

let converter: WorkerBrowserConverter | null = null;
let download: Promise<Engine> | null = null;
const downloadListeners = new Set<ProgressCallback>();
let rejectOnCrash: ((error: ConversionError) => void) | null = null;

/**
 * LibreOffice runs on several threads, which browsers only allow on secure pages
 * (HTTPS or localhost) that are served with the COOP and COEP headers.
 */
export function isLibreOfficeSupported() {
    return window.crossOriginIsolated === true;
}

async function openCache() {
    try {
        return await caches.open(CACHE_NAME);
    } catch {
        return null; // Blocked site data, for example in a private window.
    }
}

/** Frees the space of older versions. */
async function removeOldVersions() {
    if (isOutdated()) return; // Another tab is newer than this one, and may just have stored its version.
    const names = await caches.keys().catch(() => []);
    const old = names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME);
    await Promise.all(old.map(name => caches.delete(name)));
}

/** Fails when the file is incomplete, or is not the expected kind of file. */
async function unpack(packed: Blob, type: string) {
    // Some servers, such as the Vite dev server, already unpack .gz files.
    const [first, second] = new Uint8Array(await packed.slice(0, 2).arrayBuffer());
    const isGzipped = first === 0x1f && second === 0x8b;
    const stream = isGzipped ? packed.stream().pipeThrough(new DecompressionStream('gzip')) : packed.stream();
    const file = await new Response(stream, { headers: { 'Content-Type': type } }).blob();

    if (type === WASM_TYPE && (await file.slice(0, 4).text()) !== '\0asm') {
        throw new Error('The downloaded file is not a WebAssembly module.');
    }
    return file;
}

async function fetchEngineFile(name: string, type: string, onBytes: (loaded: number, total: number) => void) {
    const packedName = `${name}.gz`;
    const cacheKey = `${ENGINE_URL}${packedName}`;
    const cache = await openCache();

    const cached = await cache?.match(cacheKey);
    if (cached) {
        try {
            return await unpack(await cached.blob(), type);
        } catch (e) {
            console.warn('Downloading the converter again, because the stored copy is damaged:', e);
            await cache.delete(cacheKey);
        }
    }

    // Skips the HTTP cache when we store the file ourselves. It would keep a
    // second copy, and could answer a retry with the same damaged file.
    const response = await fetchFile(cacheKey, { cache: cache ? 'no-store' : 'default' });
    const total = Number(response.headers.get('Content-Length')) || 0;
    let loaded = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            loaded += chunk.byteLength;
            onBytes(loaded, total);
            controller.enqueue(chunk);
        },
    });
    const packed = await new Response(response.body.pipeThrough(counter)).blob();
    const file = await unpack(packed, type);
    // Failing to store it, e.g. on a full disk, only means downloading it again.
    await cache?.put(cacheKey, new Response(packed)).catch(e => console.warn('Could not cache the converter:', e));
    return file;
}

/**
 * The engine loads its scripts by URL. Offline, the service worker answers those
 * requests from this cache, so the responses are stored with their original headers.
 */
async function storeScript(name: string) {
    const url = `${ENGINE_URL}${name}`;
    const cache = await openCache();
    if (await cache?.match(url)) return;
    const response = await fetchFile(url);
    await cache?.put(url, response).catch(e => console.warn('Could not cache the converter:', e));
}

async function fetchEngine(onProgress: ProgressCallback): Promise<Engine> {
    const sizes = new Map<string, { loaded: number; total: number }>();
    const track = (name: string) => (loaded: number, total: number) => {
        sizes.set(name, { loaded, total });
        const sum = [...sizes.values()].reduce((a, b) => ({ loaded: a.loaded + b.loaded, total: a.total + b.total }));
        const percent = Math.floor((sum.loaded / sum.total) * 100);
        if (sizes.size < 2 || !Number.isFinite(percent)) onProgress('Downloading converter...');
        else if (percent < 100) onProgress(`Downloading converter... ${percent}%`);
        else onProgress('Preparing converter...');
    };

    await removeOldVersions();
    const wasm = fetchEngineFile('soffice.wasm', WASM_TYPE, track('wasm'));
    const data = fetchEngineFile('soffice.data', 'application/octet-stream', track('data'));
    // The worker loads its scripts itself, but cannot tell us when one is missing.
    const files = [wasm, data, ...SCRIPTS.map(storeScript)];
    try {
        await Promise.all(files);
        return { wasm: await wasm, data: await data };
    } catch (e) {
        await Promise.allSettled(files); // Otherwise a retry would download the other files twice.
        throw new ConversionError('download', `Could not download the converter: ${e}`);
    }
}

/** Joins a download that is already running, for example one started in the Offline dialog. */
async function downloadEngine(onProgress: ProgressCallback) {
    downloadListeners.add(onProgress);
    download ??= fetchEngine(message => downloadListeners.forEach(listener => listener(message)))
        .finally(() => { download = null; });
    try {
        return await download;
    } finally {
        downloadListeners.delete(onProgress);
    }
}

/** Stores the converter for later. Check isLibreOfficeStored() afterwards, because the disk can be full. */
export async function downloadLibreOffice(onProgress: ProgressCallback) {
    await downloadEngine(onProgress);
}

export async function isLibreOfficeStored() {
    const cache = await openCache();
    if (!cache) return false;
    const files = await Promise.all([...SCRIPTS, ...PACKED_FILES].map(name => cache.match(`${ENGINE_URL}${name}`)));
    return files.every(Boolean);
}

/** Whether the converter is being downloaded, started or used. */
export const isLibreOfficeBusy = () => download !== null || rejectOnCrash !== null;

export async function removeLibreOffice() {
    disposeLibreOffice();
    const cache = await openCache();
    // Deleting the cache itself only frees the space once nothing refers to it anymore.
    await Promise.all((await cache?.keys() ?? []).map(request => cache.delete(request)));
}

/** Rejects when the work takes too long or its worker crashes, and shuts the engine down. */
async function guard<T>(work: Promise<T>, timeout: number) {
    let timer: ReturnType<typeof setTimeout>;
    const failure = new Promise<never>((_, reject) => {
        rejectOnCrash = reject;
        timer = setTimeout(() => reject(new ConversionError('timeout', 'The converter took too long.')), timeout);
    });
    try {
        return await Promise.race([work, failure]);
    } catch (e) {
        if (e instanceof ConversionError) disposeLibreOffice();
        throw e;
    } finally {
        clearTimeout(timer);
        rejectOnCrash = null;
    }
}

async function startEngine(onProgress: ProgressCallback) {
    onProgress('Loading converter...');
    // Not at the same time as the engine, which would keep downloading and reporting
    // progress after this failed.
    const { WorkerBrowserConverter } = await import('@matbee/libreoffice-converter/browser').catch(e => {
        throw new ConversionError('download', `Could not load the converter: ${e}`);
    });
    const { wasm, data } = await downloadEngine(onProgress);

    onProgress('Starting converter...');
    const wasmUrl = URL.createObjectURL(wasm);
    const dataUrl = URL.createObjectURL(data);
    try {
        const current = new WorkerBrowserConverter({
            browserWorkerJs: `${ENGINE_URL}converter.worker.js`,
            sofficeJs: new URL(`${ENGINE_URL}soffice.js`, location.href).href,
            sofficeWorkerJs: new URL(`${ENGINE_URL}soffice.worker.js`, location.href).href,
            sofficeWasm: wasmUrl,
            sofficeData: dataUrl,
            onError: error => {
                // A failed start can still report errors after it has been replaced.
                if (converter === current) rejectOnCrash?.(new ConversionError('engine', error.message));
            },
        });
        converter = current;
        await guard(current.initialize(), START_TIMEOUT);
    } catch (e) {
        disposeLibreOffice();
        throw e instanceof ConversionError ? e : new ConversionError('engine', String(e));
    } finally {
        URL.revokeObjectURL(wasmUrl);
        URL.revokeObjectURL(dataUrl);
    }
}

type ConvertOptions = {
    format?: 'pdf' | 'xlsx';
    /** Decides how dates are written, and the paper size of sheets that have none. */
    language?: string;
};

/**
 * Converts an office document. The file never leaves the browser.
 * Only one conversion can run at a time, so callers have to block further input.
 */
export async function convertDocument(
    file: File, onProgress: ProgressCallback, { format = 'pdf', language }: ConvertOptions = {},
): Promise<Uint8Array> {
    if (!isLibreOfficeSupported()) {
        throw new ConversionError('unsupported', 'The page is not cross-origin isolated.');
    }
    let input: Uint8Array;
    try {
        input = new Uint8Array(await file.arrayBuffer());
    } catch (e) {
        throw new ConversionError('document', String(e)); // Moved or deleted since it was picked.
    }
    if (!converter) await startEngine(onProgress);

    onProgress('Converting document...');
    try {
        const result = await guard(converter.convert(input, {
            outputFormat: format,
            // The package has no option for the language. But it passes the password on as a
            // part of LibreOffice's own list of load options, which does have one.
            ...(language && { password: `,Language=${language}` }),
        }, file.name), CONVERT_TIMEOUT);
        return result.data;
    } catch (e) {
        if (e instanceof ConversionError) throw e;
        if (/Failed to load document|Empty document/.test(String(e))) {
            throw new ConversionError('document', String(e));
        }
        // Anything else, such as a crash inside LibreOffice, may have damaged it.
        disposeLibreOffice();
        throw new ConversionError('engine', String(e));
    }
}

/** Stops LibreOffice and frees its memory. The next conversion starts it again. */
export function disposeLibreOffice() {
    // The package's own destroy() waits for the worker to answer, which never
    // happens when it hangs, so the worker is terminated directly.
    (converter as unknown as { worker: Worker | null } | null)?.worker?.terminate();
    converter = null;
}
