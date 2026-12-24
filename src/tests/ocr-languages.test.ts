import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import * as idb from 'idb-keyval';
import { tesseractLanguages } from '@/js/config/tesseract-languages';
import { downloadLanguage, ensureLanguages, getStoredLanguages, removeLanguage } from '@/js/utils/ocr-languages';

// -------------------- MOCKS --------------------
vi.mock('idb-keyval', () => ({ get: vi.fn(), set: vi.fn(), del: vi.fn(), keys: vi.fn() }));

const key = (code: string) => `./${code}.traineddata`; // The name Tesseract itself looks for.
const packed = new Uint8Array(gzipSync('language data'));
const damaged = packed.slice(0, 12);
const unpacked = new Uint8Array([1, 2, 3, 4]);

let store: Map<string, unknown>;
let respond: (url: string) => Response;
const downloads = () => vi.mocked(fetch).mock.calls.map(([url]) => /tesseract\.js-data\/(\w+)\//.exec(String(url))[1]);

// -------------------- TESTS --------------------
describe('OCR languages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => respond(url)));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    respond = () => new Response(packed);
    store = new Map();
    vi.mocked(idb.get).mockImplementation(async (name: string) => store.get(name) as any);
    vi.mocked(idb.set).mockImplementation(async (name: string, value) => void store.set(name, value));
    vi.mocked(idb.del).mockImplementation(async (name: string) => void store.delete(name));
    vi.mocked(idb.keys).mockImplementation(async () => [...store.keys()] as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should list the stored languages by name, also those Tesseract stored itself', async () => {
    store.set(key('ind'), unpacked).set(key('deu'), packed).set('something else', 1);
    expect(await getStoredLanguages()).toEqual(['deu', 'ind']);
  });

  it('should store a language where Tesseract looks for it', async () => {
    await downloadLanguage('ind');
    expect(store.get(key('ind'))).toEqual(packed);
  });

  it.each([
    ['missing', () => new Response('', { status: 404 })],
    ['incomplete', () => new Response(damaged)],
    ['empty', () => new Response('')],
  ])('should not store a file that is %s', async (_, response) => {
    respond = response;
    await expect(downloadLanguage('ind')).rejects.toMatchObject({ reason: 'download', code: 'ind' });
    expect(store.size).toBe(0);
  });

  it('should tell a full disk apart from a failed download', async () => {
    vi.mocked(idb.set).mockRejectedValueOnce(new Error('QuotaExceededError'));
    await expect(downloadLanguage('ind')).rejects.toMatchObject({ reason: 'storage' });
  });

  it('should remove a language', async () => {
    store.set(key('ind'), packed).set(key('eng'), packed);
    await removeLanguage('ind');
    expect(await getStoredLanguages()).toEqual(['eng']);
  });

  it('should only download the languages that are missing', async () => {
    store.set(key('eng'), unpacked).set(key('deu'), packed);
    const onDownload = vi.fn();
    await ensureLanguages(['eng', 'deu', 'ind'], onDownload);

    expect(downloads()).toEqual(['ind']);
    expect(onDownload.mock.calls).toEqual([['ind']]);
  });

  it('should replace a damaged language and leave the intact one alone', async () => {
    store.set(key('eng'), damaged).set(key('ind'), packed);
    await ensureLanguages(['eng', 'ind'], vi.fn());

    expect(downloads()).toEqual(['eng']);
    expect(store.get(key('eng'))).toEqual(packed);
    expect(idb.del).not.toHaveBeenCalled();
  });

  it('should name the language that is not available', async () => {
    store.set(key('eng'), packed);
    vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(ensureLanguages(['eng', 'ind'], vi.fn())).rejects.toMatchObject({ reason: 'download', code: 'ind' });
    expect(await getStoredLanguages()).toEqual(['eng']);
  });

  it('should let OCR continue when nothing can be stored', async () => {
    const blocked = async () => Promise.reject(new Error('blocked'));
    vi.mocked(idb.get).mockImplementation(blocked);
    vi.mocked(idb.set).mockImplementation(blocked);
    vi.mocked(idb.keys).mockImplementation(blocked);

    await expect(ensureLanguages(['eng', 'ind'], vi.fn())).resolves.toBeUndefined();
    expect(await getStoredLanguages()).toEqual([]);
  });

  it('should not offer languages whose files do not exist', () => {
    expect(tesseractLanguages).not.toHaveProperty('kur');
    expect(tesseractLanguages).not.toHaveProperty('tgl');
    expect(tesseractLanguages).toMatchObject({ kmr: expect.any(String), fil: expect.any(String) });
  });
});
