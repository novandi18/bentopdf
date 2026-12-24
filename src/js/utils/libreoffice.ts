import type { WorkerBrowserConverter } from '@matbee/libreoffice-converter/browser';
import { version } from '@matbee/libreoffice-converter/package.json';

export type ConversionFailure = 'unsupported' | 'download' | 'timeout' | 'document' | 'engine';

export class ConversionError extends Error {
    constructor(public reason: ConversionFailure, message: string) {
        super(message);
        this.name = 'ConversionError';
    }
}

type ProgressCallback = (message: string) => void;

// Put here by scripts/prepare-libreoffice.mjs.
const ENGINE_URL = `${import.meta.env.BASE_URL}libreoffice/${version}/`;
const CACHE_PREFIX = 'libreoffice-';
const CACHE_NAME = `${CACHE_PREFIX}${version}`;
const WASM_TYPE = 'application/wasm';
const SCRIPTS = ['converter.worker.js', 'soffice.js', 'soffice.worker.js'];
const START_TIMEOUT = 3 * 60 * 1000;
const CONVERT_TIMEOUT = 3 * 60 * 1000;

let converter: WorkerBrowserConverter | null = null;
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
        const names = await caches.keys();
        const outdated = names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME);
        await Promise.all(outdated.map(name => caches.delete(name)));
        return await caches.open(CACHE_NAME);
    } catch {
        return null; // Blocked site data, for example in a private window.
    }
}

async function fetchFromServer(name: string, init?: RequestInit) {
    const response = await fetch(`${ENGINE_URL}${name}`, init);
    // A missing file can come back as the index.html fallback with status 200.
    if (!response.ok || response.headers.get('Content-Type')?.includes('text/html')) {
        throw new Error(`${name} responded with ${response.status}`);
    }
    return response;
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
    const response = await fetchFromServer(packedName, { cache: cache ? 'no-store' : 'default' });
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

async function downloadEngine(onProgress: ProgressCallback) {
    const files = new Map<string, { loaded: number; total: number }>();
    const track = (name: string) => (loaded: number, total: number) => {
        files.set(name, { loaded, total });
        const sum = [...files.values()].reduce((a, b) => ({ loaded: a.loaded + b.loaded, total: a.total + b.total }));
        const percent = Math.floor((sum.loaded / sum.total) * 100);
        if (files.size < 2 || !Number.isFinite(percent)) onProgress('Downloading converter...');
        else if (percent < 100) onProgress(`Downloading converter... ${percent}%`);
        else onProgress('Preparing converter...');
    };

    try {
        const [wasm, data] = await Promise.all([
            fetchEngineFile('soffice.wasm', WASM_TYPE, track('wasm')),
            fetchEngineFile('soffice.data', 'application/octet-stream', track('data')),
            // The worker loads these itself, but cannot tell us when one is missing.
            ...SCRIPTS.map(name => fetchFromServer(name)),
        ]);
        return { wasm, data } as { wasm: Blob; data: Blob };
    } catch (e) {
        throw new ConversionError('download', `Could not download the converter: ${e}`);
    }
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
    const [{ WorkerBrowserConverter }, { wasm, data }] = await Promise.all([
        import('@matbee/libreoffice-converter/browser'),
        downloadEngine(onProgress),
    ]);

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

/**
 * Converts an office document to PDF. The file never leaves the browser.
 * Only one conversion can run at a time, so callers have to block further input.
 */
export async function convertToPdf(file: File, onProgress: ProgressCallback): Promise<Uint8Array> {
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
        const result = await guard(converter.convert(input, { outputFormat: 'pdf' }, file.name), CONVERT_TIMEOUT);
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
