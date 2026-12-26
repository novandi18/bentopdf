import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getDocument } from 'pdfjs-dist';
import { renderPage } from '@/js/ocr/render';
import { mountReview } from '@/js/ocr/review';
import type { OcrLine, OcrPage, OcrResult } from '@/js/ocr/types';

// -------------------- MOCKS --------------------
vi.mock('pdfjs-dist', () => ({ getDocument: vi.fn(), AnnotationMode: {} }));
vi.mock('@/js/ocr/render', () => ({ renderPage: vi.fn() }));

// -------------------- HELPERS --------------------
function line(top: number, words: [text: string, confidence: number][]): OcrLine {
  return {
    words: words.map(([text, confidence], index) => ({ text, confidence, box: { x0: 100 + index * 220, y0: top, x1: 300 + index * 220, y1: top + 50 } })),
    box: { x0: 100, y0: top, x1: 80 + words.length * 220, y1: top + 50 },
    baseline: { x0: 100, y0: top + 40, x1: 80 + words.length * 220, y1: top + 40 },
    ascent: 40,
    paragraph: 0,
  };
}

const page = (pageIndex: number, lines: OcrLine[]): OcrPage =>
  ({ pageIndex, width: 1200, height: 1600, imageToPdf: [0.5, 0, 0, -0.5, 0, 800], lines, orientation: 0, skew: 0 });

const find = <T extends HTMLElement = HTMLButtonElement>(name: string) => document.querySelector<T>(`[data-review="${name}"]`);
const status = () => find<HTMLElement>('status').textContent;
const input = () => find<HTMLInputElement>('text');
const tick = () => new Promise((resolve) => setTimeout(resolve));

function type(text: string, key = 'Enter') {
  input().value = text;
  input().dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
}

// -------------------- TESTS --------------------
describe('Checking uncertain words', () => {
  const pdf = { getPage: vi.fn(async (number: number) => ({ number })), destroy: vi.fn(async () => {}) };
  const context = { fillRect: vi.fn(), setTransform: vi.fn(), drawImage: vi.fn(), strokeRect: vi.fn(), fillStyle: '', strokeStyle: '', lineWidth: 0 };
  const onChange = vi.fn();
  let result: OcrResult;
  let rendered: { width: number; height: number }[];

  const mount = () => mountReview(document.getElementById('review'), new Uint8Array([1, 2, 3]), result, onChange);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    document.body.innerHTML = '<div id="review"></div>';
    rendered = [];
    vi.mocked(getDocument).mockReturnValue({ promise: Promise.resolve(pdf) } as any);
    // The page as it is drawn here: with 2 pixels per point, as it was recognized.
    vi.mocked(renderPage).mockImplementation(async () => {
      rendered.push({ width: 1200, height: 1600 });
      return { canvas: rendered.at(-1) as HTMLCanvasElement, imageToPdf: [0.5, 0, 0, -0.5, 0, 800] };
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as any);
    result = {
      engine: 'tesseract', languages: ['eng'], failed: [],
      pages: [
        page(0, [line(100, [['Clear', 96], ['d0ubt', 40]]), line(200, [['unsure', 65]])]),
        page(3, [line(300, [['he11o', 20], ['fine', 90]])]),
      ],
    };
  });

  // A picture that is still being drawn is finished first, so that it does not use what the next test sets up.
  afterEach(async () => {
    await tick();
    vi.restoreAllMocks();
  });

  it('should show the first word that the engine was not sure of', () => {
    mount();
    expect(status()).toBe('Word 1 of 3, on page 1. The engine is 40% sure of it.');
    expect(input().value).toBe('d0ubt');
    expect(find('previous').disabled).toBe(true);
    expect(find('next').disabled).toBe(false);
    expect(find<HTMLElement>('threshold-value').textContent).toBe('70%');
  });

  it('should save a correction with Enter, and go on to the next word', () => {
    mount();
    type('doubt');

    expect(result.pages[0].lines[0].words[1]).toMatchObject({ text: 'doubt', corrected: true, confidence: 100 });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(status()).toBe('Word 1 of 2, on page 1. The engine is 65% sure of it.');
    expect(input().value).toBe('unsure');
  });

  it('should not save when other keys are pressed', () => {
    mount();
    type('doubt', 'a');
    expect(result.pages[0].lines[0].words[1].text).toBe('d0ubt');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('should take a word out when it is saved empty', () => {
    mount();
    input().value = '  ';
    find('save').click();
    expect(result.pages[0].lines[0].words[1]).toMatchObject({ text: '', corrected: true });
    expect(status()).toContain('Word 1 of 2');
  });

  it('should go to the next and the previous word without changing anything', () => {
    mount();
    find('next').click();
    find('next').click();
    expect(status()).toBe('Word 3 of 3, on page 4. The engine is 20% sure of it.');
    expect(input().value).toBe('he11o');
    expect(find('next').disabled).toBe(true);

    find('previous').click();
    expect(input().value).toBe('unsure');
    expect(onChange).not.toHaveBeenCalled();
    expect(result.pages.flatMap((made) => made.lines).flatMap((made) => made.words).some((word) => word.corrected)).toBe(false);
  });

  it('should take all words as they are when asked to', () => {
    mount();
    find('accept-all').click();

    expect(status()).toBe('No uncertain words are left.');
    expect(find<HTMLElement>('editor').classList.contains('hidden')).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    const words = result.pages.flatMap((made) => made.lines).flatMap((made) => made.words);
    expect(words.filter((word) => word.corrected).map((word) => word.text)).toEqual(['d0ubt', 'unsure', 'he11o']);
    // Their text stays as it was recognized.
    expect(words.find((word) => word.text === 'd0ubt').confidence).toBe(40);
  });

  it('should show more or fewer words when the limit is moved', () => {
    mount();
    const threshold = find<HTMLInputElement>('threshold');
    const move = (value: string) => {
      threshold.value = value;
      threshold.dispatchEvent(new Event('input'));
    };
    move('30');
    expect(status()).toBe('Word 1 of 1, on page 4. The engine is 20% sure of it.');
    expect(find<HTMLElement>('threshold-value').textContent).toBe('30%');
    move('95');
    expect(status()).toContain('Word 1 of 4');
  });

  it('should say so when the engine was sure of everything', () => {
    result.pages = [page(0, [line(100, [['Clear', 96]])])];
    mount();
    expect(status()).toBe('No uncertain words are left.');
    expect(renderPage).not.toHaveBeenCalled();
  });

  it('should show the line of the word, with the word marked', async () => {
    mount();
    await tick();

    expect(new Uint8Array((vi.mocked(getDocument).mock.calls[0][0] as { data: Uint8Array }).data)).toEqual(new Uint8Array([1, 2, 3]));
    expect(pdf.getPage).toHaveBeenCalledWith(1);
    const picture = find<HTMLCanvasElement>('picture');
    // The line, with some of the page around it.
    expect([picture.width, picture.height]).toEqual([468, 98]);
    expect(context.drawImage).toHaveBeenCalledWith(rendered[0], 0, 0);
    // The place of the line on the page is moved to the corner of the picture.
    expect(context.setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, -76, -76);
    expect(context.strokeRect).toHaveBeenCalledWith(317, 97, 206, 56);
  });

  it('should make a long line fit, and draw each page only once', async () => {
    result.pages = [page(0, [line(100, [['a1', 10], ['b2', 10], ['c3', 10], ['d4', 10], ['e5', 10]])])];
    mount();
    await tick();
    const picture = find<HTMLCanvasElement>('picture');
    expect(picture.width).toBe(900);
    expect(picture.height).toBeLessThan(98);

    find('next').click();
    await tick();
    expect(renderPage).toHaveBeenCalledTimes(1);
    expect(context.drawImage).toHaveBeenCalledTimes(2);
  });

  it('should free the picture of a page when a word of another page is shown', async () => {
    mount();
    await tick();
    find('next').click();
    find('next').click();
    await tick();

    expect(pdf.getPage).toHaveBeenLastCalledWith(4);
    expect(getDocument).toHaveBeenCalledTimes(1);
    // Only the last word that was asked for is drawn after the wait.
    expect(rendered[0]).toEqual({ width: 0, height: 0 });
    expect(rendered.at(-1)).toEqual({ width: 1200, height: 1600 });
  });

  it('should go on when the picture cannot be drawn', async () => {
    vi.mocked(renderPage).mockRejectedValue(new Error('no canvas'));
    mount();
    await tick();
    expect(console.error).toHaveBeenCalled();
    type('doubt');
    expect(result.pages[0].lines[0].words[1].text).toBe('doubt');
  });

  it('should free what it holds, and keep the corrections', async () => {
    const review = mount();
    await tick();
    type('doubt');
    review.destroy();
    await tick();

    expect(document.getElementById('review').textContent).toBe('');
    expect(pdf.destroy).toHaveBeenCalledTimes(1);
    expect(rendered.at(-1)).toEqual({ width: 0, height: 0 });
    expect(result.pages[0].lines[0].words[1].text).toBe('doubt');
  });
});
