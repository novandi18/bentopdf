import engineUrl from '../ocr/engines/paddle-worker.ts?worker&url';
import { DETECTION_MODEL, MODEL_VERSION, modelPacks } from '../ocr/engines/paddle-models.js';
import type { ModelPack } from '../ocr/engines/paddle-models.js';
import { isOutdated } from '../pwa.js';
import { fetchFile } from './helpers.js';

/**
 * The files of the "AI" text recognition: its models, the program that runs them
 * (ONNX Runtime), and the script of the engine. They are large, so they are downloaded
 * when the engine is first used, from this site, and kept on the device. After that
 * the engine also works offline.
 */

// Both folders are filled by scripts/prepare-engines.mjs.
const MODEL_URL = `${import.meta.env.BASE_URL}ocr-ai/${MODEL_VERSION}/`;
/** The engine loads its script from this folder itself. */
export const RUNTIME_URL = `${import.meta.env.BASE_URL}ort/${import.meta.env.ORT_VERSION}/`;
const RUNTIME_FILE = 'ort-wasm-simd-threaded.jsep.wasm.gz';
/** The script of the engine, which runs in a worker (src/js/ocr/engines/paddle-worker.ts). */
export const ENGINE_URL = engineUrl;
const CACHE_PREFIX = 'ocr-ai-';
const CACHE_NAME = `${CACHE_PREFIX}${MODEL_VERSION}-${import.meta.env.ORT_VERSION}`;

export class ModelError extends Error {
    constructor(public reason: 'download' | 'storage', cause: unknown) {
        super(`AI model, ${reason}: ${cause}`);
        this.name = 'ModelError';
    }
}

/** The files of model packs, as the engine gets them. */
export interface ModelFiles {
    detection: ArrayBuffer;
    /** The model of each pack, in the order of the packs. */
    recognitions: ArrayBuffer[];
    runtime: ArrayBuffer;
}

const modelUrl = (model: string) => `${MODEL_URL}${model}.tar`;
const runtimeUrl = `${RUNTIME_URL}${RUNTIME_FILE}`;
const sharedUrls = [modelUrl(DETECTION_MODEL), runtimeUrl];
const isEngineScript = (url: string) => /\/paddle-worker[-.]/.test(url);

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
    const names = await caches.keys().catch((): string[] => []);
    await Promise.all(names.filter(name => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME).map(name => caches.delete(name)));
}

/** The file from the device, or from this site. A downloaded file is kept on the device. */
async function load(url: string, onBytes: (loaded: number, total: number) => void) {
    const cache = await openCache();
    const stored = await cache?.match(url);
    if (stored) {
        onBytes(0, 0);
        return stored.arrayBuffer();
    }

    let data: ArrayBuffer;
    try {
        // Skips the HTTP cache when the file is stored here. It would keep a second copy.
        const response = await fetchFile(url, { cache: cache ? 'no-store' : 'default' });
        const total = Number(response.headers.get('Content-Length')) || 0;
        let loaded = 0;
        onBytes(0, total);
        const counter = new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                loaded += chunk.byteLength;
                onBytes(loaded, total);
                controller.enqueue(chunk);
            },
        });
        data = await new Response(response.body.pipeThrough(counter)).arrayBuffer();
    } catch (e) {
        throw new ModelError('download', e);
    }
    // Failing to store it, e.g. on a full disk, only means downloading it again.
    await cache?.put(url, new Response(data.slice(0))).catch(e => console.warn('Could not store a file of the AI text recognition:', e));
    return data;
}

/**
 * The worker of the engine is started from its URL. Offline, the service worker answers
 * that request from this store (see vite.config.ts), so the response is stored with its
 * original headers. A new version of the app can come with a new script, which has
 * another name. The one before it is removed then.
 */
async function keepEngine() {
    try {
        const cache = await openCache();
        if (!cache || await cache.match(ENGINE_URL)) return;
        await cache.put(ENGINE_URL, await fetchFile(ENGINE_URL, { cache: 'no-store' }));
        const current = new URL(ENGINE_URL, location.href).href;
        const earlier = (await cache.keys()).filter(({ url }) => isEngineScript(url) && url !== current);
        await Promise.all(earlier.map(script => cache.delete(script)));
    } catch (e) {
        // With a connection, the engine works without it.
        console.warn('Could not store the engine of the AI text recognition:', e);
    }
}

/**
 * For when the app starts. With models on the device, the engine is expected to work
 * offline, also after a new version of the app replaced its script.
 */
export async function refreshEngine() {
    try {
        // Without this, every visitor would get an empty store.
        if (!navigator.onLine || !(await caches.has(CACHE_NAME))) return;
    } catch {
        return;
    }
    if ((await getStoredModelPacks()).length > 0) await keepEngine();
}

/** The program that runs the models is stored packed. Some servers already unpack it. */
async function unpack(data: ArrayBuffer) {
    const [first, second] = new Uint8Array(data, 0, 2);
    if (first !== 0x1f || second !== 0x8b) return data;
    return new Response(new Response(data).body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

/**
 * The files that the engine needs to read the languages of packs. Downloads those that
 * are not on the device, and tells how far that is, from 0 to 1.
 */
export async function loadModelPacks(packs: ModelPack[], onProgress?: (fraction: number) => void): Promise<ModelFiles> {
    const urls = [modelUrl(DETECTION_MODEL), runtimeUrl, ...packs.map(({ model }) => modelUrl(model))];
    const sizes = new Map<string, { loaded: number; total: number }>();
    const track = (url: string) => (loaded: number, total: number) => {
        sizes.set(url, { loaded, total });
        // Until the size of every file is known, the fraction would fall back later.
        if (sizes.size < urls.length) return;
        const sum = [...sizes.values()].reduce((a, b) => ({ loaded: a.loaded + b.loaded, total: a.total + b.total }));
        if (sum.total > 0 && sum.loaded > 0) onProgress?.(Math.min(1, sum.loaded / sum.total));
    };
    await removeOldVersions();
    const files = urls.map(url => load(url, track(url)));
    const engine = keepEngine();
    try {
        const [detection, runtime, ...recognitions] = await Promise.all(files);
        await engine;
        return { detection, recognitions, runtime: await unpack(runtime) };
    } catch (e) {
        await Promise.allSettled([...files, engine]); // Otherwise a retry would download the other files twice.
        throw e;
    }
}

/** The files that the engine needs to read the languages of one pack. */
export async function loadModelPack(pack: ModelPack, onProgress?: (fraction: number) => void) {
    const { detection, recognitions: [recognition], runtime } = await loadModelPacks([pack], onProgress);
    return { detection, recognition, runtime };
}

/** The packs that are on the device, by their ids. */
export async function getStoredModelPacks() {
    const cache = await openCache();
    if (!cache) return [];
    const has = async (url: string) => Boolean(await cache.match(url));
    if (!(await Promise.all(sharedUrls.map(has))).every(Boolean)) return [];
    const stored = await Promise.all(modelPacks.map(({ model }) => has(modelUrl(model))));
    return modelPacks.filter((_, index) => stored[index]).map(({ id }) => id);
}

/** Stores a pack for later. Check getStoredModelPacks() afterwards, because the disk can be full. */
export async function downloadModelPack(pack: ModelPack, onProgress?: (fraction: number) => void) {
    await loadModelPack(pack, onProgress);
}

/** Removes a pack from the device. What all packs share goes with the last one. */
export async function removeModelPack(pack: ModelPack) {
    const cache = await openCache();
    if (!cache) return;
    await cache.delete(modelUrl(pack.model));
    if ((await getStoredModelPacks()).length === 0) await caches.delete(CACHE_NAME);
}
