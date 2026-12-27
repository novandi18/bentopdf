import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as idb from 'idb-keyval';
import { forget, forgetOld, hash, keep, KEEP, keyOf, recall } from '@/js/ocr/checkpoint';
import type { OcrPage } from '@/js/ocr/types';

vi.mock('idb-keyval', () => ({
  createStore: vi.fn(() => 'the store'),
  get: vi.fn(), getMany: vi.fn(), setMany: vi.fn(), delMany: vi.fn(), keys: vi.fn(),
}));

// -------------------- HELPERS --------------------
const stored = new Map<string, unknown>();

function page(pageIndex: number, text = 'Hello'): OcrPage {
  const box = { x0: 10, y0: 10, x1: 90, y1: 40 };
  return {
    pageIndex, width: 1000, height: 1400, imageToPdf: [1, 0, 0, 1, 0, 0], orientation: 0, skew: 0,
    lines: [{ words: [{ text, confidence: 90, box }], box, baseline: { x0: 10, y0: 34, x1: 90, y1: 34 }, ascent: 24, paragraph: 0 }],
  };
}

/** A canvas of one row, as far as the code looks at one. */
function canvas(pixels: number[], width = pixels.length / 4) {
  const data = new Uint8ClampedArray(pixels);
  return { width, height: pixels.length / 4 / width, getContext: () => ({ getImageData: () => ({ data }) }) } as unknown as HTMLCanvasElement;
}

const WHITE = [255, 255, 255, 255];
const BLACK = [0, 0, 0, 255];
const NOW = 1_800_000_000_000;

// -------------------- TESTS --------------------
describe('What was read on pages, kept to go on with the work', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stored.clear();
    vi.mocked(idb.get).mockImplementation(async (key: string) => stored.get(key) as any);
    vi.mocked(idb.getMany).mockImplementation(async (keys: string[]) => keys.map(key => stored.get(key)) as any);
    vi.mocked(idb.setMany).mockImplementation(async (entries: [string, unknown][]) => entries.forEach(([key, value]) => stored.set(key, value)));
    vi.mocked(idb.delMany).mockImplementation(async (keys: string[]) => keys.forEach(key => stored.delete(key)));
    vi.mocked(idb.keys).mockImplementation(async () => [...stored.keys()] as any);
  });

  describe('the key of a picture', () => {
    it('should be the same for the same picture and settings', () => {
      const settings = { engine: 'tesseract', languages: ['eng'] };
      expect(keyOf(canvas([...WHITE, ...BLACK]), settings)).toBe(keyOf(canvas([...WHITE, ...BLACK]), { ...settings }));
      expect(keyOf(canvas([...WHITE, ...BLACK]), settings)).toMatch(/^[0-9a-f]{32}$/);
    });

    it('should be another for another picture, size or setting', () => {
      const settings = { engine: 'tesseract', languages: ['eng'] };
      const key = keyOf(canvas([...WHITE, ...BLACK, ...WHITE, ...WHITE]), settings);
      const others = [
        keyOf(canvas([...WHITE, ...WHITE, ...BLACK, ...WHITE]), settings),
        // One shade of one pixel.
        keyOf(canvas([...WHITE, ...BLACK, 255, 255, 254, 255, ...WHITE]), settings),
        // The same pixels as two rows of two.
        keyOf(canvas([...WHITE, ...BLACK, ...WHITE, ...WHITE], 2), settings),
        keyOf(canvas([...WHITE, ...BLACK, ...WHITE, ...WHITE]), { ...settings, languages: ['eng', 'deu'] }),
        keyOf(canvas([...WHITE, ...BLACK, ...WHITE, ...WHITE]), { ...settings, engine: 'paddle' }),
      ];
      expect(new Set([key, ...others]).size).toBe(6);
    });

    it('should tell bytes apart whatever their number and place in memory', () => {
      const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(hash(bytes, 1)).toMatch(/^[0-9a-f]{8}$/);
      expect(hash(bytes, 1)).not.toBe(hash(bytes, 2));
      // The same bytes, where they do not start at a word of the memory.
      expect(hash(bytes.subarray(1, 6), 1)).toBe(hash(new Uint8Array([2, 3, 4, 5, 6]), 1));
      // A zero more at the end is another text.
      expect(hash(new Uint8Array([1, 2, 3]), 1)).not.toBe(hash(new Uint8Array([1, 2, 3, 0]), 1));
      expect(hash(new Uint8Array(0), 7)).toMatch(/^[0-9a-f]{8}$/);
    });
  });

  it('should give back what was read on a picture, as the page that it is now', async () => {
    await keep('abc', page(4), NOW);
    expect(idb.createStore).toHaveBeenCalledWith('bentopdf-ocr-work', 'pages');
    expect(vi.mocked(idb.setMany).mock.calls[0][1]).toBe('the store');
    // The number of the page is not part of what was read: pages can be moved.
    expect(stored.get('abc')).not.toHaveProperty('pageIndex');

    const found = await recall('abc', 7, NOW + 1000);
    expect(found).toEqual(page(7));
    expect(await recall('other', 7, NOW)).toBeNull();
  });

  it('should not give back what is older than three days', async () => {
    await keep('abc', page(0), NOW);
    expect(await recall('abc', 0, NOW + KEEP)).not.toBeNull();
    expect(await recall('abc', 0, NOW + KEEP + 1)).toBeNull();
    // A page without its time was not stored whole.
    stored.delete('at:abc');
    expect(await recall('abc', 0, NOW)).toBeNull();
  });

  it('should forget the pages whose text is in the PDF', async () => {
    const first = page(0);
    const second = page(1, 'World');
    await keep('one', first, NOW);
    await keep('two', second, NOW);
    const again = await recall('one', 0, NOW);

    await forget([again]);
    expect([...stored.keys()]).toEqual(['two', 'at:two']);
    // A page that was never kept, as one of a single page that is read.
    await forget([page(5)]);
    expect(idb.delMany).toHaveBeenCalledTimes(1);
    await forget([second, first]);
    expect(stored.size).toBe(0);
  });

  it('should forget what is too old to go on with, and only that', async () => {
    await keep('old', page(0), NOW - KEEP - 1);
    await keep('new', page(1), NOW - KEEP + 1000);
    stored.set('at:broken', undefined);
    stored.set('broken', page(2));

    await forgetOld(NOW);
    expect([...stored.keys()]).toEqual(['new', 'at:new']);
    // The pages themselves are not read for this.
    expect(vi.mocked(idb.get).mock.calls.map(([key]) => key)).toEqual(['at:old', 'at:new', 'at:broken']);

    await forgetOld(NOW);
    expect(idb.delMany).toHaveBeenCalledTimes(1);
  });

  it('should do without the store when the browser does not give one', async () => {
    const blocked = async () => {
      throw new Error('The operation is insecure.');
    };
    vi.mocked(idb.getMany).mockImplementation(blocked);
    vi.mocked(idb.setMany).mockImplementation(blocked);
    vi.mocked(idb.delMany).mockImplementation(blocked);
    vi.mocked(idb.keys).mockImplementation(blocked);

    const read = page(0);
    await expect(keep('abc', read, NOW)).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
    expect(await recall('abc', 0, NOW)).toBeNull();
    await expect(forget([read])).resolves.toBeUndefined();
    await expect(forgetOld(NOW)).resolves.toBeUndefined();
  });
});
