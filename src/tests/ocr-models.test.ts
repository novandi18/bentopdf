import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { gzipSync } from 'node:zlib';
import { modelPacks } from '@/js/ocr/engines/paddle-models';
import { isOutdated } from '@/js/pwa';
import { downloadModelPack, ENGINE_URL, getStoredModelPacks, loadModelPack, loadModelPacks, ModelError, refreshEngine, removeModelPack, RUNTIME_URL } from '@/js/utils/ocr-models';

// -------------------- MOCKS --------------------
vi.mock('@/js/pwa', () => ({ isOutdated: vi.fn() }));

// -------------------- HELPERS --------------------
const DETECTION = '/ocr-ai/PP-OCRv5/PP-OCRv5_mobile_det.tar';
const LATIN = '/ocr-ai/PP-OCRv5/latin_PP-OCRv5_mobile_rec.tar';
const KOREAN = '/ocr-ai/PP-OCRv5/korean_PP-OCRv5_mobile_rec.tar';
const RUNTIME = `${RUNTIME_URL}ort-wasm-simd-threaded.jsep.wasm.gz`;
const ENGINE = ENGINE_URL;
const EARLIER_ENGINE = '/assets/paddle-worker-earlier.js';
const PROGRAM = 'the program that runs the models';
const PACKED = gzipSync(PROGRAM);

const latin = modelPacks.find(({ id }) => id === 'latin');
const korean = modelPacks.find(({ id }) => id === 'korean');
const text = (data: ArrayBuffer) => new TextDecoder().decode(data);

/** What the browser keeps on the device, by the name of each store. */
let stores: Map<string, Map<string, Response>>;
let site: Record<string, () => Response>;

function useStorage() {
  stores = new Map();
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    // As in a browser, a file is known by its full address.
    const address = (file: string | { url: string }) => new URL(typeof file === 'string' ? file : file.url, location.href).href;
    return {
      match: async (url: string) => store.get(address(url))?.clone(),
      put: vi.fn(async (url: string, response: Response) => { store.set(address(url), response); }),
      delete: async (file: string | { url: string }) => store.delete(address(file)),
      keys: async () => [...store.keys()].map((url) => ({ url })),
    };
  };
  const caches = {
    open: vi.fn(open),
    has: async (name: string) => stores.has(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  vi.stubGlobal('caches', caches);
  return caches;
}

const file = (body: string | Uint8Array, length?: number) => () =>
  new Response(body as BodyInit, { headers: length ? { 'Content-Length': String(length) } : {} });

const stored = () => [...(stores.values().next().value?.keys() ?? [])].map((url) => url.replace(location.origin, '')).sort();

// -------------------- TESTS --------------------
describe('Files of the AI text recognition', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(isOutdated).mockReturnValue(false);
    useStorage();
    site = {
      [DETECTION]: file('finds lines', 11),
      [LATIN]: file('reads latin', 11),
      [KOREAN]: file('reads korean', 12),
      [RUNTIME]: file(PACKED, PACKED.length),
      [ENGINE]: () => new Response('the engine', { headers: { 'Content-Type': 'text/javascript', 'Cross-Origin-Embedder-Policy': 'require-corp' } }),
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => site[url]?.() ?? new Response('', { status: 404 })));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should download a model from this site, with the program that runs it unpacked', async () => {
    const files = await loadModelPack(latin);

    expect(vi.mocked(fetch).mock.calls.map(([url]) => url).sort()).toEqual([DETECTION, LATIN, RUNTIME, ENGINE].sort());
    expect(text(files.detection)).toBe('finds lines');
    expect(text(files.recognition)).toBe('reads latin');
    expect(text(files.runtime)).toBe(PROGRAM);
    // Stored in this store, the browser does not need a second copy in its own cache.
    expect(vi.mocked(fetch).mock.calls[0][1]).toEqual({ cache: 'no-store' });
  });

  it('should keep the files on the device, and not download them again', async () => {
    await loadModelPack(latin);
    expect(stored()).toEqual([DETECTION, LATIN, RUNTIME, ENGINE].sort());
    expect(await getStoredModelPacks()).toEqual(['latin']);

    vi.mocked(fetch).mockClear();
    const files = await loadModelPack(latin);
    expect(fetch).not.toHaveBeenCalled();
    expect(text(files.recognition)).toBe('reads latin');
    expect(text(files.runtime)).toBe(PROGRAM);
  });

  it('should give the files of two models at once, each model in its place', async () => {
    const files = await loadModelPacks([korean, latin]);

    expect(vi.mocked(fetch).mock.calls.map(([url]) => url).sort()).toEqual([DETECTION, LATIN, KOREAN, RUNTIME, ENGINE].sort());
    expect(files.recognitions.map(text)).toEqual(['reads korean', 'reads latin']);
    expect(text(files.detection)).toBe('finds lines');
    expect(text(files.runtime)).toBe(PROGRAM);
    expect(await getStoredModelPacks()).toEqual(['latin', 'korean']);
  });

  it('should download only what a second model adds', async () => {
    await downloadModelPack(latin);
    vi.mocked(fetch).mockClear();
    await downloadModelPack(korean);

    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([KOREAN]);
    expect(await getStoredModelPacks()).toEqual(['latin', 'korean']);
  });

  it('should tell how far the download is', async () => {
    const fractions: number[] = [];
    await loadModelPack(latin, (fraction) => fractions.push(fraction));

    expect(fractions.length).toBeGreaterThanOrEqual(3);
    expect(fractions.every((fraction) => fraction > 0 && fraction <= 1)).toBe(true);
    expect(fractions.at(-1)).toBe(1);
    expect(fractions).toEqual(fractions.slice().sort((a, b) => a - b));
  });

  it('should count only what is downloaded, when a part is on the device', async () => {
    await loadModelPack(latin);
    const fractions: number[] = [];
    await loadModelPack(korean, (fraction) => fractions.push(fraction));
    expect(fractions.at(-1)).toBe(1);

    // Nothing is downloaded, so there is no progress to tell.
    const onProgress = vi.fn();
    await loadModelPack(korean, onProgress);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('should use a program that the server already unpacked', async () => {
    site[RUNTIME] = file(PROGRAM);
    expect(text((await loadModelPack(latin)).runtime)).toBe(PROGRAM);
  });

  it('should fail when a file cannot be downloaded, and keep the others for the next try', async () => {
    delete site[LATIN];
    const failed = await loadModelPack(latin).catch((e) => e);
    expect(failed).toBeInstanceOf(ModelError);
    expect(failed).toMatchObject({ name: 'ModelError', reason: 'download' });
    expect(stored()).toEqual([DETECTION, RUNTIME, ENGINE].sort());
    expect(await getStoredModelPacks()).toEqual([]);

    site[LATIN] = file('reads latin');
    vi.mocked(fetch).mockClear();
    await loadModelPack(latin);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([LATIN]);
  });

  it('should not take the page of the site for a model that is missing', async () => {
    site[LATIN] = () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } });
    await expect(loadModelPack(latin)).rejects.toMatchObject({ reason: 'download' });
  });

  it('should work without storing anything when the disk is full', async () => {
    vi.mocked(caches.open).mockImplementation(async () => ({
      match: async (): Promise<undefined> => undefined,
      put: async () => { throw new DOMException('Quota exceeded', 'QuotaExceededError'); },
    }) as any);
    expect(text((await loadModelPack(latin)).recognition)).toBe('reads latin');
    expect(console.warn).toHaveBeenCalled();
  });

  it('should work when the browser blocks site data, as in a private window', async () => {
    vi.mocked(caches.open).mockRejectedValue(new DOMException('Denied', 'SecurityError'));
    expect(text((await loadModelPack(latin)).runtime)).toBe(PROGRAM);
    // The browser may then keep the files in its own cache.
    expect(vi.mocked(fetch).mock.calls[0][1]).toEqual({ cache: 'default' });
    expect(await getStoredModelPacks()).toEqual([]);
    await expect(removeModelPack(latin)).resolves.toBeUndefined();
  });

  it('should remove a model, and what all models share with the last one', async () => {
    await downloadModelPack(latin);
    await downloadModelPack(korean);

    await removeModelPack(latin);
    expect(stored()).toEqual([DETECTION, KOREAN, RUNTIME, ENGINE].sort());
    expect(await getStoredModelPacks()).toEqual(['korean']);

    await removeModelPack(korean);
    expect(stored()).toEqual([]);
  });

  it('should keep the script of the engine as this site sends it, for the service worker to answer with', async () => {
    await loadModelPack(latin);
    const kept = stores.values().next().value.get(new URL(ENGINE, location.href).href);
    expect(await kept.clone().text()).toBe('the engine');
    expect(kept.headers.get('Content-Type')).toBe('text/javascript');
    expect(kept.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
  });

  it('should replace the script of the engine that an earlier version of the app left', async () => {
    await loadModelPack(latin);
    const store = stores.values().next().value;
    store.delete(new URL(ENGINE, location.href).href);
    store.set(new URL(EARLIER_ENGINE, location.href).href, new Response('the earlier engine'));

    vi.mocked(fetch).mockClear();
    await loadModelPack(latin);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([ENGINE]);
    expect(stored()).toEqual([DETECTION, LATIN, RUNTIME, ENGINE].sort());
  });

  it('should give the models when the script of the engine cannot be kept', async () => {
    delete site[ENGINE];
    expect(text((await loadModelPack(latin)).recognition)).toBe('reads latin');
    expect(console.warn).toHaveBeenCalled();
    expect(stored()).toEqual([DETECTION, LATIN, RUNTIME].sort());
  });

  it('should get the new script of the engine when the app starts with models on the device', async () => {
    await loadModelPack(latin);
    const store = stores.values().next().value;
    store.delete(new URL(ENGINE, location.href).href);
    store.set(new URL(EARLIER_ENGINE, location.href).href, new Response('the earlier engine'));
    vi.mocked(fetch).mockClear();

    // Not without a connection.
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await refreshEngine();
    expect(fetch).not.toHaveBeenCalled();

    online.mockReturnValue(true);
    await refreshEngine();
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([ENGINE]);
    expect(stored()).toEqual([DETECTION, LATIN, RUNTIME, ENGINE].sort());

    // And only once.
    await refreshEngine();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('should not store anything when the app starts without models on the device', async () => {
    await refreshEngine();
    expect(caches.open).not.toHaveBeenCalled();
    expect(stores.size).toBe(0);

    // A model that was removed leaves nothing to keep working.
    await loadModelPack(latin);
    stores.values().next().value.delete(new URL(LATIN, location.href).href);
    stores.values().next().value.delete(new URL(ENGINE, location.href).href);
    vi.mocked(fetch).mockClear();
    await refreshEngine();
    expect(fetch).not.toHaveBeenCalled();

    vi.stubGlobal('caches', undefined);
    await expect(refreshEngine()).resolves.toBeUndefined();
  });

  it('should free the space of the models of an older version', async () => {
    stores.set('ocr-ai-PP-OCRv4-1.0.0', new Map());
    stores.set('libreoffice-1', new Map());
    await loadModelPack(latin);
    expect([...stores.keys()].filter((name) => name.startsWith('ocr-ai-'))).toHaveLength(1);
    expect(stores.has('libreoffice-1')).toBe(true);
    expect(stores.has('ocr-ai-PP-OCRv4-1.0.0')).toBe(false);
  });

  it('should leave other versions alone when another tab is newer than this one', async () => {
    vi.mocked(isOutdated).mockReturnValue(true);
    stores.set('ocr-ai-PP-OCRv6-9.9.9', new Map());
    await loadModelPack(latin);
    expect(stores.has('ocr-ai-PP-OCRv6-9.9.9')).toBe(true);
  });
});
