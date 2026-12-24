import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import { version } from '@matbee/libreoffice-converter/package.json';

// -------------------- MOCKS --------------------
const engine = vi.hoisted(() => ({
  created: [] as any[],
  initialize: vi.fn(),
  convert: vi.fn(),
  terminate: vi.fn(),
}));

vi.mock('@matbee/libreoffice-converter/browser', () => ({
  WorkerBrowserConverter: class {
    worker = { terminate: engine.terminate };
    initialize = engine.initialize;
    convert = engine.convert;
    constructor(public options: any) {
      engine.created.push(this);
    }
  },
}));

const CONTENT = '\0asm engine file'; // Starts like a WebAssembly module.
const FOLDER = `/libreoffice/${version}/`;
const PDF = new Uint8Array([1, 2, 3]);
const wordFile = (name = 'report.docx') =>
  ({ name, arrayBuffer: async () => new ArrayBuffer(8) }) as unknown as File;

let store: Map<string, Response>;
let blobs: NodeBlob[];
let respond: (url: string) => Response;

const packed = new Uint8Array(gzipSync(CONTENT));
const respondWith = (...chunks: Uint8Array<ArrayBuffer>[]) => {
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const body = new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(chunk));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'Content-Length': String(size) } });
};
const gzipped = () => respondWith(packed);
const downloads = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url)).filter((url) => url.endsWith('.gz'));

async function loadModule() {
  vi.resetModules();
  return import('@/js/utils/libreoffice');
}

describe('LibreOffice engine', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    engine.created.length = 0;
    engine.initialize.mockResolvedValue(undefined);
    engine.convert.mockResolvedValue({ data: PDF });
    store = new Map();
    blobs = [];
    respond = gzipped;

    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => respond(url)));
    vi.stubGlobal('caches', {
      keys: vi.fn(async () => ['libreoffice-1.0.0', `libreoffice-${version}`, 'something-else']),
      delete: vi.fn(async () => true),
      open: vi.fn(async () => ({
        match: async (url: string) => store.get(url)?.clone(),
        put: async (url: string, response: Response) => void store.set(url, response),
        delete: async (url: string) => store.delete(url),
      })),
    });
    URL.createObjectURL = vi.fn((blob: any) => {
      blobs.push(blob);
      return `blob:${blobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('should refuse to start on a page that is not cross-origin isolated', async () => {
    vi.stubGlobal('crossOriginIsolated', false);
    const { convertToPdf } = await loadModule();

    await expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'unsupported' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('should unpack the engine and convert the document', async () => {
    const { convertToPdf } = await loadModule();

    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
    expect(engine.convert).toHaveBeenCalledWith(expect.any(Uint8Array), { outputFormat: 'pdf' }, 'report.docx');
    expect(await Promise.all(blobs.map((blob) => blob.text()))).toEqual([CONTENT, CONTENT]);
    expect(blobs[0].type).toBe('application/wasm');
    expect(downloads()).toEqual([`${FOLDER}soffice.wasm.gz`, `${FOLDER}soffice.data.gz`]);
    expect(engine.created[0].options).toMatchObject({
      browserWorkerJs: `${FOLDER}converter.worker.js`,
      sofficeJs: `${location.origin}${FOLDER}soffice.js`,
      sofficeWorkerJs: `${location.origin}${FOLDER}soffice.worker.js`,
      sofficeWasm: 'blob:1',
      sofficeData: 'blob:2',
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it('should accept files that the server has already unpacked', async () => {
    respond = () => new Response(CONTENT);
    const { convertToPdf } = await loadModule();
    await convertToPdf(wordFile(), vi.fn());

    expect(await blobs[0].text()).toBe(CONTENT);
  });

  it('should report download progress', async () => {
    respond = () => respondWith(packed.slice(0, 10), packed.slice(10));
    const onProgress = vi.fn();
    const { convertToPdf } = await loadModule();
    await convertToPdf(wordFile(), onProgress);

    const messages = onProgress.mock.calls.map(([message]) => message);
    expect(messages[0]).toBe('Loading converter...');
    expect(messages).toContainEqual(expect.stringMatching(/^Downloading converter\.\.\. \d{1,2}%$/));
    expect(messages).toContain('Preparing converter...');
    expect(messages.at(-1)).toBe('Converting document...');
  });

  it('should reuse the running engine for the next document', async () => {
    const { convertToPdf } = await loadModule();
    await convertToPdf(wordFile(), vi.fn());
    await convertToPdf(wordFile('second.odt'), vi.fn());

    expect(engine.created).toHaveLength(1);
    expect(downloads()).toHaveLength(2);
  });

  it('should load the engine from the cache after a restart and drop old versions', async () => {
    const { convertToPdf, disposeLibreOffice } = await loadModule();
    await convertToPdf(wordFile(), vi.fn());
    disposeLibreOffice();
    await convertToPdf(wordFile(), vi.fn());

    expect(engine.terminate).toHaveBeenCalledTimes(1);
    expect(engine.created).toHaveLength(2);
    expect(downloads()).toHaveLength(2);
    expect(await Promise.all(blobs.map((blob) => blob.text()))).toEqual(Array(4).fill(CONTENT));
    expect(new Set(vi.mocked(caches.delete).mock.calls.flat())).toEqual(new Set(['libreoffice-1.0.0']));
  });

  it('should replace a damaged copy in the cache', async () => {
    store.set(`${FOLDER}soffice.wasm.gz`, new Response(packed.slice(0, 12)));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { convertToPdf } = await loadModule();

    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
    expect(await store.get(`${FOLDER}soffice.wasm.gz`).clone().arrayBuffer()).toHaveProperty('byteLength', packed.length);
    warn.mockRestore();
  });

  it('should work when the cache is blocked', async () => {
    vi.stubGlobal('caches', { keys: vi.fn().mockRejectedValue(new Error('blocked')) });
    const { convertToPdf } = await loadModule();

    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
  });

  it.each([
    ['a missing file', () => new Response('', { status: 404 })],
    ['an HTML fallback page', () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } })],
    ['an incomplete file', () => respondWith(packed.slice(0, 12))],
    ['a different file', () => new Response('{"error":"busy"}')],
  ])('should report a failed download and not cache %s', async (_, response) => {
    respond = (url) => (url.endsWith('soffice.wasm.gz') ? response() : gzipped());
    const { convertToPdf } = await loadModule();

    await expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'download' });
    expect(store.has(`${FOLDER}soffice.wasm.gz`)).toBe(false);

    respond = gzipped;
    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
  });

  it('should report a missing engine script as a failed download', async () => {
    respond = (url) => (url.endsWith('soffice.js') ? new Response('', { status: 404 }) : gzipped());
    const { convertToPdf } = await loadModule();

    await expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'download' });
    expect(engine.created).toHaveLength(0);
  });

  it.each([
    'Failed to load document: loadComponentFromURL returned an empty reference',
    'Empty document',
  ])('should keep the engine running when a document cannot be opened: %s', async (message) => {
    engine.convert.mockRejectedValueOnce(new Error(message));
    const { convertToPdf } = await loadModule();

    await expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'document' });
    expect(engine.terminate).not.toHaveBeenCalled();
    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
  });

  it('should report a file that can no longer be read, without starting the engine', async () => {
    const { convertToPdf } = await loadModule();
    const missing = { name: 'gone.docx', arrayBuffer: () => Promise.reject(new Error('NotFoundError')) };

    await expect(convertToPdf(missing as unknown as File, vi.fn())).rejects.toMatchObject({ reason: 'document' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('should restart the engine after a crash inside LibreOffice', async () => {
    engine.convert.mockRejectedValueOnce(new Error('memory access out of bounds'));
    const { convertToPdf } = await loadModule();

    await expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'engine' });
    expect(engine.terminate).toHaveBeenCalledTimes(1);
    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
    expect(engine.created).toHaveLength(2);
  });

  it('should stop a conversion that hangs and start fresh afterwards', async () => {
    const { convertToPdf } = await loadModule();
    await convertToPdf(wordFile(), vi.fn());

    vi.useFakeTimers();
    engine.convert.mockReturnValueOnce(new Promise(() => {}));
    const hanging = expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'timeout' });
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
    await hanging;
    vi.useRealTimers();

    expect(engine.terminate).toHaveBeenCalledTimes(1);
    await convertToPdf(wordFile(), vi.fn());
    expect(engine.created).toHaveLength(2);
  });

  it('should report a crash of the worker during a conversion', async () => {
    const { convertToPdf } = await loadModule();
    engine.convert.mockImplementationOnce(() => {
      setTimeout(() => engine.created[0].options.onError(new Error('out of memory')));
      return new Promise(() => {});
    });

    await expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'engine' });
    expect(engine.terminate).toHaveBeenCalledTimes(1);
  });

  it('should report an engine that cannot start, and recover', async () => {
    engine.initialize.mockRejectedValueOnce(new Error('WASM initialization timeout'));
    const { convertToPdf } = await loadModule();

    await expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'engine' });
    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
  });

  it('should give up on an engine that never finishes starting', async () => {
    let started: () => void;
    const starting = new Promise<void>((resolve) => (started = resolve));
    engine.initialize.mockImplementationOnce(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      started();
      return new Promise(() => {});
    });
    const { convertToPdf } = await loadModule();
    const hanging = expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'timeout' });
    await starting;
    await vi.advanceTimersByTimeAsync(3 * 60 * 1000);
    await hanging;
    vi.useRealTimers();

    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
    expect(engine.created).toHaveLength(2);
  });

  it('should ignore late errors of an engine that has been replaced', async () => {
    engine.initialize.mockRejectedValueOnce(new Error('no answer'));
    const { convertToPdf } = await loadModule();
    await expect(convertToPdf(wordFile(), vi.fn())).rejects.toMatchObject({ reason: 'engine' });

    const nextTask = () => new Promise((resolve) => setTimeout(resolve));
    engine.convert.mockImplementationOnce(async () => {
      await nextTask();
      engine.created[0].options.onError(new Error('Worker load timeout'));
      await nextTask();
      return { data: PDF };
    });
    expect(await convertToPdf(wordFile(), vi.fn())).toBe(PDF);
    expect(engine.terminate).toHaveBeenCalledTimes(1);
  });
});
