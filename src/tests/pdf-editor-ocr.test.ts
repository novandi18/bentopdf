import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { EditorSession } from '@/js/logic/pdf-editor';
import { setupEditorOcr } from '@/js/logic/pdf-editor-ocr';
import {
  analyzeDocument, applyTextLayer, recognizeDocument, recognizeImage, removeTextLayers,
} from '@/js/ocr/pipeline';
import type { RecognizeHooks } from '@/js/ocr/pipeline';
import { mountReview } from '@/js/ocr/review';
import type { OcrPage, OcrResult, PageInfo, PageKind } from '@/js/ocr/types';
import { showAlert, toolTemplates } from '@/js/ui';
import { downloadFile } from '@/js/utils/helpers';

// -------------------- MOCKS --------------------
vi.mock('@/js/ui', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/js/ui')>()), showAlert: vi.fn() }));
vi.mock('@/js/pwa', () => ({ trackTask: vi.fn((work: Promise<unknown>) => work), isOutdated: vi.fn() }));
vi.mock('@/js/utils/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/js/utils/helpers')>()),
  downloadFile: vi.fn(),
}));
// The real ones need pdf.js, which draws the pages.
vi.mock('@/js/ocr/pipeline', async () => ({
  analyzeDocument: vi.fn(),
  recognizeDocument: vi.fn(),
  recognizeImage: vi.fn(),
  applyTextLayer: vi.fn(),
  removeTextLayers: vi.fn(),
  isAbortError: (e: Error) => e?.name === 'AbortError',
  selectPages: (await import('@/js/ocr/pages')).selectPages,
}));
vi.mock('@/js/ocr/review', () => ({ mountReview: vi.fn(() => ({ destroy: vi.fn() })) }));

// -------------------- HELPERS --------------------
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const isShown = (id: string) => !byId(id).classList.contains('hidden');
const status = () => byId('editor-ocr-status').textContent;
const dialog = (id: string) => byId<HTMLDialogElement>(id);
const tick = () => new Promise((resolve) => setTimeout(resolve));
const readText = (blob: Blob) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as string);
  reader.readAsText(blob);
});

const OPENED = new Uint8Array([1]);
const IN_EDITOR = new Uint8Array([2]);
const WITH_TEXT = new Uint8Array([3]);

const info = (pageIndex: number, kind: PageKind, isOwn = false): PageInfo => ({ pageIndex, kind, textLength: 0, imageCoverage: 1, isOwn });
const INFOS = [info(0, 'scanned'), info(1, 'text'), info(2, 'scanned')];

function page(pageIndex: number, text = 'Hello world', confidence = 95): OcrPage {
  const words = text.split(' ').map((word, index) => ({ text: word, confidence, box: { x0: 10 + index * 100, y0: 10, x1: 100 + index * 100, y1: 40 } }));
  const line = { words, box: { x0: 10, y0: 10, x1: 400, y1: 40 }, baseline: { x0: 10, y0: 34, x1: 400, y1: 34 }, ascent: 24, paragraph: 0 };
  return { pageIndex, width: 1000, height: 1400, imageToPdf: [1, 0, 0, 1, 0, 0], lines: [line], orientation: 0, skew: 0 };
}

const recognized = (...pages: OcrPage[]): OcrResult => ({ engine: 'tesseract', languages: ['eng'], pages, failed: [] });

let controller: AbortController;
let session: EditorSession & { [name in 'getBytes' | 'replaceDocument' | 'captureArea']: ReturnType<typeof vi.fn> };

/** Opens the editor with a file, and waits until its pages were looked at. */
async function open(infos = INFOS) {
  vi.mocked(analyzeDocument).mockResolvedValue(infos);
  setupEditorOcr(session);
  await vi.waitFor(() => expect(status()).not.toBe('Looking at the pages...'));
}

/** Chooses English in the settings, and starts. */
async function recognize() {
  byId('editor-ocr-start').click();
  await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(2));
  await tick();
  const english = document.querySelector<HTMLInputElement>('#editor-ocr-dialog .lang-checkbox[value="eng"]');
  english.checked = true;
  english.dispatchEvent(new Event('change', { bubbles: true }));
  byId('editor-ocr-run').click();
  await tick();
}

// -------------------- TESTS --------------------
describe('Text recognition in the PDF editor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.clear();
    document.body.innerHTML = toolTemplates.edit();
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new Event('close'));
    };

    controller = new AbortController();
    session = {
      file: Object.assign(new File(['%PDF'], 'Report.pdf'), { arrayBuffer: async () => OPENED.buffer }),
      signal: controller.signal,
      getBytes: vi.fn(async () => IN_EDITOR),
      replaceDocument: vi.fn(async () => {}),
      captureArea: vi.fn(async () => new Blob(['png'])),
    };
    vi.mocked(recognizeDocument).mockResolvedValue(recognized(page(0), page(2)));
    vi.mocked(applyTextLayer).mockImplementation(async (_, result) => ({ bytes: WITH_TEXT, written: [0, 2], skipped: [], pages: result.pages }));
    vi.mocked(removeTextLayers).mockResolvedValue(new Uint8Array([4]));
    vi.mocked(recognizeImage).mockResolvedValue(page(0, 'Text of the area'));
  });

  afterEach(() => {
    controller.abort();
    vi.restoreAllMocks();
  });

  it('should tell at once whether the file has scanned pages', async () => {
    await open();
    expect(isShown('editor-ocr')).toBe(true);
    expect(vi.mocked(analyzeDocument).mock.calls[0][0]).toEqual(OPENED);
    expect(status()).toBe('2 pages of 3 are scans without text. Recognize their text to search, select and copy it.');
    expect(isShown('editor-ocr-cancel')).toBe(false);
    expect(isShown('editor-ocr-export')).toBe(false);
    expect(isShown('editor-ocr-undo')).toBe(false);
  });

  it('should not suggest to recognize a file that has no scans', async () => {
    await open([info(0, 'text')]);
    expect(status()).toBe('No page is a scan without text.');
  });

  it('should stay quiet when the pages cannot be looked at', async () => {
    vi.mocked(analyzeDocument).mockRejectedValue(new Error('broken'));
    setupEditorOcr(session);
    await vi.waitFor(() => expect(status()).toBe(''));
    expect(showAlert).not.toHaveBeenCalled();
  });

  it('should look at the PDF as it is in the editor when the settings are opened', async () => {
    await open();
    byId('editor-ocr-start').click();
    expect(dialog('editor-ocr-dialog').open).toBe(true);
    await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(2));
    await tick();

    expect(vi.mocked(analyzeDocument).mock.calls[1][0]).toBe(IN_EDITOR);
    expect(document.querySelector('#editor-ocr-dialog [data-ocr="summary"]').textContent).toContain('2 pages of 3 are scans');
    // Nothing can start before a language is chosen.
    expect(byId<HTMLButtonElement>('editor-ocr-run').disabled).toBe(true);
    byId('editor-ocr-close').click();
    expect(dialog('editor-ocr-dialog').open).toBe(false);
    expect(recognizeDocument).not.toHaveBeenCalled();
  });

  it('should close the settings and explain when the PDF cannot be read', async () => {
    await open();
    vi.mocked(analyzeDocument).mockRejectedValue(new Error('broken'));
    byId('editor-ocr-start').click();
    await vi.waitFor(() => expect(showAlert).toHaveBeenCalledWith('OCR Error', expect.any(String)));
    expect(dialog('editor-ocr-dialog').open).toBe(false);
  });

  it('should add the recognized text to the PDF in the editor, and show the PDF with it', async () => {
    await open();
    await recognize();

    expect(dialog('editor-ocr-dialog').open).toBe(false);
    const [bytes, options] = vi.mocked(recognizeDocument).mock.calls[0];
    expect(bytes).toBe(IN_EDITOR);
    expect(options).toMatchObject({ pages: [0, 2], languages: ['eng'], engine: 'tesseract', autoRotate: true });
    // The text is written into the PDF as it is then: it may have been changed meanwhile.
    expect(session.getBytes).toHaveBeenCalledTimes(2);
    expect(vi.mocked(applyTextLayer).mock.calls[0]).toEqual([IN_EDITOR, expect.objectContaining({ pages: [page(0), page(2)] }), { fixOrientation: true }]);
    expect(session.replaceDocument).toHaveBeenCalledWith(WITH_TEXT);
    expect(status()).toBe('Found 4 words on 2 pages. The text is now part of the PDF: it can be searched, selected and copied.');
    expect(isShown('editor-ocr-export')).toBe(true);
    expect(isShown('editor-ocr-undo')).toBe(true);
    // Nothing is uncertain, so there is nothing to check.
    expect(isShown('editor-ocr-review')).toBe(false);
    expect(isShown('editor-ocr-progress')).toBe(false);
  });

  it('should show how far the work is, and let nothing else start meanwhile', async () => {
    let hooks: RecognizeHooks;
    let finish: (result: OcrResult) => void;
    vi.mocked(recognizeDocument).mockImplementation((_, __, given) => {
      hooks = given;
      return new Promise((resolve) => (finish = resolve));
    });
    await open();
    await recognize();

    expect(byId<HTMLButtonElement>('editor-ocr-start').disabled).toBe(true);
    expect(byId<HTMLButtonElement>('editor-ocr-snip').disabled).toBe(true);
    expect(isShown('editor-ocr-cancel')).toBe(true);
    hooks.onProgress({ stage: 'recognize', done: 1, total: 2, secondsLeft: 20 });
    expect(status()).toBe('Recognized 1 of 2 pages, less than a minute left');
    expect(isShown('editor-ocr-progress')).toBe(true);
    expect(byId('editor-ocr-bar').style.width).toBe('50%');

    finish(recognized(page(0)));
    await tick();
    expect(byId<HTMLButtonElement>('editor-ocr-start').disabled).toBe(false);
    expect(isShown('editor-ocr-cancel')).toBe(false);
  });

  it('should say which pages got no text because they changed meanwhile', async () => {
    vi.mocked(applyTextLayer).mockImplementation(async (_, result) => ({ bytes: WITH_TEXT, written: [], skipped: [0, 2], pages: result.pages }));
    await open();
    await recognize();
    expect(status()).toBe('Found 4 words on 2 pages. Pages 1, 3 changed in the meantime and got no text.');
  });

  it('should stop when Cancel is pressed, without calling it an error', async () => {
    let signal: AbortSignal;
    vi.mocked(recognizeDocument).mockImplementation((_, __, hooks) => {
      signal = hooks.signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))));
    });
    await open();
    await recognize();
    byId('editor-ocr-cancel').click();
    await tick();

    expect(signal.aborted).toBe(true);
    expect(status()).toBe('Stopped.');
    expect(showAlert).not.toHaveBeenCalled();
    expect(session.replaceDocument).not.toHaveBeenCalled();
    expect(isShown('editor-ocr-cancel')).toBe(false);
  });

  it('should stop when the editor is closed, and show nothing more', async () => {
    let signal: AbortSignal;
    vi.mocked(recognizeDocument).mockImplementation((_, __, hooks) => {
      signal = hooks.signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))));
    });
    await open();
    await recognize();
    const before = status();
    controller.abort();
    await tick();

    expect(signal.aborted).toBe(true);
    expect(status()).toBe(before);
    expect(showAlert).not.toHaveBeenCalled();
    // The buttons belong to the editor that was closed.
    byId('editor-ocr-start').click();
    expect(dialog('editor-ocr-dialog').open).toBe(false);
  });

  it('should explain a failure', async () => {
    vi.mocked(recognizeDocument).mockRejectedValue(new Error('no engine'));
    await open();
    await recognize();
    expect(showAlert).toHaveBeenCalledWith('OCR Error', expect.any(String));
    expect(isShown('editor-ocr-export')).toBe(false);
    expect(byId<HTMLButtonElement>('editor-ocr-start').disabled).toBe(false);
  });

  it('should keep what was recognized before of other pages', async () => {
    await open();
    await recognize();
    vi.mocked(recognizeDocument).mockResolvedValue(recognized(page(2, 'Read again'), page(4, 'New page')));
    vi.mocked(analyzeDocument).mockClear();
    byId('editor-ocr-start').click();
    await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(1));
    await tick();
    byId('editor-ocr-run').click();
    await tick();

    byId<HTMLSelectElement>('editor-ocr-format').value = 'txt';
    byId('editor-ocr-download').click();
    const [blob, name] = vi.mocked(downloadFile).mock.calls[0];
    expect(name).toBe('Report.txt');
    expect(await readText(blob)).toBe('Hello world\n\nRead again\n\nNew page');
  });

  it('should let the uncertain words be checked, and save the corrections in the PDF', async () => {
    vi.mocked(recognizeDocument).mockResolvedValue(recognized(page(0, 'He11o world', 40)));
    await open();
    await recognize();
    expect(status()).toContain('2 words are uncertain.');
    expect(isShown('editor-ocr-review')).toBe(true);

    byId('editor-ocr-review').click();
    await vi.waitFor(() => expect(mountReview).toHaveBeenCalledTimes(1));
    expect(dialog('editor-ocr-review-dialog').open).toBe(true);
    const [container, bytes, result, onChange] = vi.mocked(mountReview).mock.calls[0];
    expect(container).toBe(byId('editor-ocr-review-body'));
    expect(bytes).toBe(IN_EDITOR);

    Object.assign(result.pages[0].lines[0].words[0], { text: 'Hello', corrected: true });
    onChange();
    vi.mocked(applyTextLayer).mockClear();
    byId('editor-ocr-review-close').click();
    await tick();

    expect(vi.mocked(mountReview).mock.results[0].value.destroy).toHaveBeenCalled();
    // The pages are as they were left: nothing is turned a second time.
    expect(vi.mocked(applyTextLayer).mock.calls[0][2]).toEqual({ fixOrientation: false });
    expect(vi.mocked(applyTextLayer).mock.calls[0][1].pages[0].lines[0].words[0].text).toBe('Hello');
    expect(session.replaceDocument).toHaveBeenCalledTimes(2);
    expect(status()).toBe('The corrections are saved in the PDF.');
  });

  it('should not write the PDF again when nothing was corrected', async () => {
    vi.mocked(recognizeDocument).mockResolvedValue(recognized(page(0, 'He11o world', 40)));
    await open();
    await recognize();
    byId('editor-ocr-review').click();
    await vi.waitFor(() => expect(mountReview).toHaveBeenCalledTimes(1));
    byId('editor-ocr-review-close').click();
    await tick();

    expect(applyTextLayer).toHaveBeenCalledTimes(1);
    expect(session.replaceDocument).toHaveBeenCalledTimes(1);
  });

  it('should remove the recognized text from the PDF again', async () => {
    await open();
    await recognize();
    byId('editor-ocr-undo').click();
    await tick();

    expect(removeTextLayers).toHaveBeenCalledWith(IN_EDITOR);
    expect(session.replaceDocument).toHaveBeenLastCalledWith(new Uint8Array([4]));
    expect(status()).toBe('The recognized text was removed from the PDF.');
    expect(isShown('editor-ocr-undo')).toBe(false);
    expect(isShown('editor-ocr-export')).toBe(false);
  });

  it('should leave the PDF as it is when it has no recognized text to remove', async () => {
    vi.mocked(removeTextLayers).mockResolvedValue(null);
    await open();
    await recognize();
    byId('editor-ocr-undo').click();
    await tick();
    expect(session.replaceDocument).toHaveBeenCalledTimes(1);
  });

  it('should read the text in an area that is drawn on a page', async () => {
    localStorage.setItem('bentopdf-ocr-settings', JSON.stringify({ languages: ['eng', 'ind'] }));
    await open();
    byId('editor-ocr-snip').click();
    expect(status()).toBe('Draw a box around the text on the page.');
    await vi.waitFor(() => expect(dialog('editor-ocr-snip-dialog').open).toBe(true));

    expect(session.captureArea).toHaveBeenCalledTimes(1);
    const [picture, options] = vi.mocked(recognizeImage).mock.calls[0];
    expect(picture).toBeInstanceOf(Blob);
    expect(options).toEqual({ languages: ['eng', 'ind'], engine: 'tesseract' });
    expect(byId<HTMLTextAreaElement>('editor-ocr-snip-text').value).toBe('Text of the area');
    expect(status()).toBe('');

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    byId('editor-ocr-snip-copy').click();
    await tick();
    expect(writeText).toHaveBeenCalledWith('Text of the area');
    expect(byId('editor-ocr-snip-copy').textContent).toBe('Copied');
    byId('editor-ocr-snip-close').click();
    expect(dialog('editor-ocr-snip-dialog').open).toBe(false);
  });

  it('should say so when the area has no text', async () => {
    localStorage.setItem('bentopdf-ocr-settings', JSON.stringify({ languages: ['eng'] }));
    vi.mocked(recognizeImage).mockResolvedValue({ ...page(0), lines: [] });
    await open();
    byId('editor-ocr-snip').click();
    await vi.waitFor(() => expect(status()).toBe('No text was found in the area.'));
    expect(dialog('editor-ocr-snip-dialog').open).toBe(false);
  });

  it('should ask for the languages before an area can be read', async () => {
    await open();
    byId('editor-ocr-snip').click();
    expect(showAlert).toHaveBeenCalledWith('No Languages Selected', expect.stringContaining('Recognize Text (OCR)'));
    expect(session.captureArea).not.toHaveBeenCalled();
  });

  it('should stop waiting for the area when Cancel is pressed', async () => {
    localStorage.setItem('bentopdf-ocr-settings', JSON.stringify({ languages: ['eng'] }));
    session.captureArea.mockImplementation((stop: AbortSignal) =>
      new Promise((_, reject) => stop.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')))));
    await open();
    byId('editor-ocr-snip').click();
    await tick();
    byId('editor-ocr-cancel').click();
    await tick();

    expect(status()).toBe('Stopped.');
    expect(recognizeImage).not.toHaveBeenCalled();
    expect(showAlert).not.toHaveBeenCalled();
  });
});
