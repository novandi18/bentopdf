import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { EditorSession } from '@/js/logic/pdf-editor';
import { askPassword, setupEditorOcr } from '@/js/logic/pdf-editor-ocr';
import { protectLike, unlockPdf } from '@/js/utils/qpdf';
import {
  analyzeDocument, applyTextLayer, inspectPdf, ProtectedPdfError, readStoredResult, recognizeDocument, recognizeImage,
  removeTextLayers,
} from '@/js/ocr/pipeline';
import type { RecognizeHooks } from '@/js/ocr/pipeline';
import { forget, forgetOld } from '@/js/ocr/checkpoint';
import { mountReview } from '@/js/ocr/review';
import { suggestLanguages } from '@/js/ocr/suggest';
import { setupTextEditing, type TextEditHost } from '@/js/logic/pdf-editor-text';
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
// Changing the text has tests of its own. Here it only has to be set up.
vi.mock('@/js/logic/pdf-editor-text', () => ({ setupTextEditing: vi.fn() }));
// The real ones need pdf.js, which draws the pages.
vi.mock('@/js/ocr/pipeline', async () => ({
  analyzeDocument: vi.fn(),
  recognizeDocument: vi.fn(),
  recognizeImage: vi.fn(),
  applyTextLayer: vi.fn(),
  removeTextLayers: vi.fn(),
  readStoredResult: vi.fn(),
  inspectPdf: vi.fn(),
  ProtectedPdfError: (await import('@/js/ocr/text-layer')).ProtectedPdfError,
  SIGNED_WARNING: 'This PDF is digitally signed. Changing it makes the signature invalid.',
  isAbortError: (e: Error) => e?.name === 'AbortError',
  selectPages: (await import('@/js/ocr/pages')).selectPages,
}));
vi.mock('@/js/ocr/review', () => ({ mountReview: vi.fn(() => ({ destroy: vi.fn() })) }));
// The real one keeps what was read in the browser.
vi.mock('@/js/ocr/checkpoint', () => ({ forget: vi.fn(), forgetOld: vi.fn() }));
// The real one reads pages with the engines.
vi.mock('@/js/ocr/suggest', () => ({ suggestLanguages: vi.fn(async () => null) }));
// The real one is tried on real PDFs in qpdf-protection.test.ts.
vi.mock('@/js/utils/qpdf', async (importOriginal) => ({
  QpdfFailure: (await importOriginal<typeof import('@/js/utils/qpdf')>()).QpdfFailure,
  unlockPdf: vi.fn(),
  protectLike: vi.fn(),
}));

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

/** A page with a heading and under it a table of two rows and two columns. */
function withTable(pageIndex: number): OcrPage {
  const { lines: [line], ...rest } = page(pageIndex, 'Prices');
  const cell = (text: string, row: number, column: number) => ({ ...page(pageIndex, text).lines[0], cell: { table: 0, row, column } });
  return {
    ...rest,
    lines: [line, cell('Item', 0, 0), cell('Price', 0, 1), cell('Paper', 1, 0), cell('12.50', 1, 1)],
    tables: [{ box: { x0: 10, y0: 50, x1: 400, y1: 120 }, rows: 2, columns: 2 }],
  };
}

const recognized = (...pages: OcrPage[]): OcrResult => ({ engine: 'tesseract', languages: ['eng'], pages, failed: [] });

let controller: AbortController;
let session: EditorSession & { [name in 'getBytes' | 'replaceDocument' | 'captureArea' | 'showPage' | 'addButtons' | 'onPage']: ReturnType<typeof vi.fn> };
/** Tells the code that the editor shows another page, counted from 0. */
const turnTo = (page: number) => session.onPage.mock.calls[0][0](page);
const pageList = () => Array.from(byId('editor-ocr-page-list').children, item => item.textContent);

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
      currentPage: vi.fn(async () => 0),
      showPage: vi.fn(async () => {}),
      addButtons: vi.fn(async () => {}),
      onPage: vi.fn(() => () => {}),
      engine: new ArrayBuffer(8),
    };
    vi.mocked(recognizeDocument).mockResolvedValue(recognized(page(0), page(2)));
    vi.mocked(applyTextLayer).mockImplementation(async (_, result) => ({ bytes: WITH_TEXT, written: [0, 2], skipped: [], pages: result.pages }));
    vi.mocked(removeTextLayers).mockResolvedValue(new Uint8Array([4]));
    vi.mocked(recognizeImage).mockResolvedValue(page(0, 'Text of the area'));
    vi.mocked(readStoredResult).mockResolvedValue(null);
    vi.mocked(inspectPdf).mockReturnValue({ isSigned: false, isEncrypted: false });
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

  it('should look for the languages of the scans when the settings are opened', async () => {
    vi.mocked(suggestLanguages).mockResolvedValue({ scripts: [{ name: 'Latin alphabet', languages: ['eng', 'ind'], language: 'ind' }] });
    await open();
    // Not before someone wants text recognized.
    expect(suggestLanguages).not.toHaveBeenCalled();

    byId('editor-ocr-start').click();
    const box = document.querySelector<HTMLElement>('#editor-ocr-dialog [data-ocr="suggestion"]');
    await vi.waitFor(() => expect(box.hidden).toBe(false));
    const [bytes, pages] = vi.mocked(suggestLanguages).mock.calls[0];
    expect(bytes).toBe(IN_EDITOR);
    expect(pages).toEqual(INFOS.filter(({ kind }) => kind === 'scanned').map(({ pageIndex }) => pageIndex));
    expect(box.textContent).toContain('The text looks like Indonesian.');

    byId('editor-ocr-close').click();
    expect(box.hidden).toBe(true);
  });

  it('should stop looking for the languages when the settings are closed, and when the editor is', async () => {
    const signals: AbortSignal[] = [];
    // The look takes longer than someone needs to choose a language.
    vi.mocked(suggestLanguages).mockImplementation((_, __, { signal }) => {
      signals.push(signal);
      return new Promise(() => {});
    });
    await open();
    byId('editor-ocr-start').click();
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);
    byId('editor-ocr-close').click();
    expect(signals[0].aborted).toBe(true);

    byId('editor-ocr-start').click();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    controller.abort();
    expect(signals[1].aborted).toBe(true);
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

  describe('when the work is stopped after pages were read', () => {
    /** Reads these pages, and then waits until it is stopped. */
    const readOnly = (...pages: OcrPage[]) => vi.mocked(recognizeDocument).mockImplementation((_, __, hooks) => {
      pages.forEach(read => hooks.onPage(read));
      return new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))));
    });

    async function stop() {
      await open();
      await recognize();
      byId('editor-ocr-cancel').click();
      await tick();
    }

    it('should keep what is read to go on with the work later, until the text is in the PDF', async () => {
      await open();
      // What nobody went on with is forgotten when a file is opened.
      expect(forgetOld).toHaveBeenCalledTimes(1);
      await recognize();
      expect(vi.mocked(recognizeDocument).mock.calls[0][2].resume).toBe(true);
      expect(forget).toHaveBeenCalledWith(vi.mocked(applyTextLayer).mock.calls[0][1].pages);
      expect(isShown('editor-ocr-partial')).toBe(false);
    });

    it('should offer to add the text of the pages that were read', async () => {
      readOnly(page(2, 'Last page'));
      await stop();
      expect(status()).toBe('Stopped after 1 of 2 pages. What was read is kept on this device: start again to go on from there.');
      expect(isShown('editor-ocr-partial')).toBe(true);
      expect(byId('editor-ocr-partial').textContent).toBe('Add the Text of 1 Page');
      expect(session.replaceDocument).not.toHaveBeenCalled();
      expect(forget).not.toHaveBeenCalled();

      byId('editor-ocr-partial').click();
      await tick();
      const [bytes, result, options] = vi.mocked(applyTextLayer).mock.calls[0];
      expect(bytes).toBe(IN_EDITOR);
      expect(result).toMatchObject({ engine: 'tesseract', languages: ['eng'], failed: [] });
      expect(result.pages.map(({ pageIndex }) => pageIndex)).toEqual([2]);
      expect(options).toEqual({ fixOrientation: true });
      expect(session.replaceDocument).toHaveBeenCalledWith(WITH_TEXT);
      expect(forget).toHaveBeenCalledWith(result.pages);
      expect(status()).toBe('Found 2 words on 1 page. The text is now part of the PDF: it can be searched, selected and copied. 1 page was not read.');
      // Offered once.
      expect(isShown('editor-ocr-partial')).toBe(false);
      expect(isShown('editor-ocr-export')).toBe(true);
    });

    it('should add the pages in their order, however they were read', async () => {
      readOnly(page(2), page(0));
      await stop();
      expect(byId('editor-ocr-partial').textContent).toBe('Add the Text of 2 Pages');
      byId('editor-ocr-partial').click();
      await tick();
      expect(vi.mocked(applyTextLayer).mock.calls[0][1].pages.map(({ pageIndex }) => pageIndex)).toEqual([0, 2]);
      expect(status()).toBe('Found 4 words on 2 pages. The text is now part of the PDF: it can be searched, selected and copied.');
    });

    it('should remove what was read from the device when that is chosen', async () => {
      readOnly(page(2), page(0));
      await stop();
      expect(isShown('editor-ocr-discard')).toBe(true);
      byId('editor-ocr-discard').click();

      const [pages] = vi.mocked(forget).mock.calls[0];
      expect(pages.map(({ pageIndex }) => pageIndex)).toEqual([0, 2]);
      expect(status()).toBe('What was read is removed from this device.');
      expect(isShown('editor-ocr-partial')).toBe(false);
      expect(isShown('editor-ocr-discard')).toBe(false);
      expect(applyTextLayer).not.toHaveBeenCalled();
    });

    it('should take the offer back when other work starts', async () => {
      readOnly(page(0));
      await stop();
      expect(isShown('editor-ocr-partial')).toBe(true);

      vi.mocked(recognizeDocument).mockResolvedValue(recognized(page(0), page(2)));
      await recognize();
      expect(isShown('editor-ocr-partial')).toBe(false);
      expect(vi.mocked(applyTextLayer).mock.calls[0][1].pages).toHaveLength(2);
    });

    it('should offer nothing when the editor is closed', async () => {
      readOnly(page(0));
      await open();
      await recognize();
      controller.abort();
      await tick();
      expect(isShown('editor-ocr-partial')).toBe(false);
    });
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
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());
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

  describe('with a PDF that was recognized at an earlier time', () => {
    const BEFORE = [info(0, 'recognized', true), info(1, 'text')];

    it('should let its words be checked, exported and removed again', async () => {
      vi.mocked(readStoredResult).mockResolvedValue(recognized(page(0, 'He11o world', 40)));
      await open(BEFORE);
      await vi.waitFor(() => expect(isShown('editor-ocr-review')).toBe(true));

      expect(readStoredResult).toHaveBeenCalledWith(OPENED);
      expect(isShown('editor-ocr-export')).toBe(true);
      expect(isShown('editor-ocr-undo')).toBe(true);
      byId<HTMLSelectElement>('editor-ocr-format').value = 'txt';
      byId('editor-ocr-download').click();
      await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());
      expect(await readText(vi.mocked(downloadFile).mock.calls[0][0])).toBe('He11o world');
    });

    it('should not look for words in a PDF that has no text of this app', async () => {
      await open([info(0, 'recognized'), info(1, 'scanned')]);
      await tick();
      expect(readStoredResult).not.toHaveBeenCalled();
      expect(isShown('editor-ocr-undo')).toBe(false);
    });

    it('should still let the text be removed when its words were not kept', async () => {
      await open(BEFORE);
      await vi.waitFor(() => expect(isShown('editor-ocr-undo')).toBe(true));
      expect(isShown('editor-ocr-export')).toBe(false);
      expect(isShown('editor-ocr-review')).toBe(false);

      // Without the text, the pages are the scans that they were.
      vi.mocked(analyzeDocument).mockResolvedValue(INFOS);
      byId('editor-ocr-undo').click();
      await tick();
      expect(removeTextLayers).toHaveBeenCalledWith(IN_EDITOR);
      expect(isShown('editor-ocr-undo')).toBe(false);
    });

    it('should keep what is recognized now when that is ready first', async () => {
      let finish: (result: OcrResult) => void;
      vi.mocked(readStoredResult).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      await open(BEFORE);
      vi.mocked(analyzeDocument).mockResolvedValue([info(0, 'scanned')]);
      vi.mocked(recognizeDocument).mockResolvedValue(recognized(page(0, 'Read now')));
      await recognize();
      finish(recognized(page(0, 'Read before')));
      await tick();

      byId<HTMLSelectElement>('editor-ocr-format').value = 'txt';
      byId('editor-ocr-download').click();
      await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());
      expect(await readText(vi.mocked(downloadFile).mock.calls[0][0])).toBe('Read now');
    });
  });

  describe('with a PDF that is protected', () => {
    beforeEach(() => vi.mocked(inspectPdf).mockReturnValue({ isSigned: false, isEncrypted: true }));

    it('should say so at once, where it would otherwise tell about the scans', async () => {
      setupEditorOcr(session);
      await vi.waitFor(() => expect(status()).toContain('This PDF is protected.'));
      expect(analyzeDocument).not.toHaveBeenCalled();
      expect(showAlert).not.toHaveBeenCalled();
    });

    it('should explain it before anything is recognized', async () => {
      setupEditorOcr(session);
      await vi.waitFor(() => expect(status()).toContain('This PDF is protected.'));
      byId('editor-ocr-start').click();
      await vi.waitFor(() => expect(showAlert).toHaveBeenCalledWith('Protected PDF', expect.stringContaining('Decrypt tool')));
      expect(dialog('editor-ocr-dialog').open).toBe(false);
      expect(recognizeDocument).not.toHaveBeenCalled();
    });

    it('should be an error of its own kind', () => {
      expect(new ProtectedPdfError().name).toBe('ProtectedPdfError');
    });
  });

  describe('with a PDF that is protected, and its password', () => {
    const LOCKED = new TextEncoder().encode('%PDF-1.7 trailer << /Encrypt 5 0 R >>');
    const UNLOCKED = new Uint8Array([7]);
    const LOCKED_AGAIN = new Uint8Array([8]);
    const typePassword = async (password: string) => {
      await vi.waitFor(() => expect(dialog('editor-password-dialog').open).toBe(true));
      byId<HTMLInputElement>('editor-password').value = password;
      byId('editor-password-form').dispatchEvent(new Event('submit', { cancelable: true }));
    };

    beforeEach(() => {
      // The file as it was opened cannot be read. Without its protection, it can.
      vi.mocked(inspectPdf).mockImplementation(bytes => ({ isSigned: false, isEncrypted: bytes !== UNLOCKED }));
      session.getBytes.mockResolvedValue(LOCKED);
      vi.mocked(unlockPdf).mockImplementation(async (_, password) => {
        if (password !== 'owner') throw new (await import('@/js/utils/qpdf')).QpdfFailure('password', 'wrong');
        return { pdf: UNLOCKED as Uint8Array<ArrayBuffer>, isOwner: true, mayModify: true };
      });
      vi.mocked(protectLike).mockResolvedValue(LOCKED_AGAIN as Uint8Array<ArrayBuffer>);
      vi.mocked(analyzeDocument).mockResolvedValue(INFOS);
    });

    it('should say that the password will be asked for', async () => {
      setupEditorOcr(session);
      await vi.waitFor(() => expect(status()).toBe('This PDF is protected. To recognize or change its text, you are asked for its password.'));
      expect(dialog('editor-password-dialog').open).toBe(false);
    });

    it('should ask for it when the text is to be recognized, and look at the pages without the protection', async () => {
      setupEditorOcr(session);
      await vi.waitFor(() => expect(status()).toContain('This PDF is protected.'));
      byId('editor-ocr-start').click();
      await typePassword('owner');

      await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(1));
      expect(vi.mocked(analyzeDocument).mock.calls[0][0]).toBe(UNLOCKED);
      expect(dialog('editor-password-dialog').open).toBe(false);
      expect(dialog('editor-ocr-dialog').open).toBe(true);
      expect(byId<HTMLInputElement>('editor-password').value).toBe('');
      expect(showAlert).not.toHaveBeenCalled();
    });

    it('should ask again when the password is wrong', async () => {
      setupEditorOcr(session);
      byId('editor-ocr-start').click();
      await typePassword('guess');
      await vi.waitFor(() => expect(byId('editor-password-text').textContent).toBe('That is not a password of this PDF. Please try again.'));
      await typePassword('owner');
      await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(1));
    });

    it('should close the settings, and call nothing an error, when no password is given', async () => {
      setupEditorOcr(session);
      byId('editor-ocr-start').click();
      await vi.waitFor(() => expect(dialog('editor-password-dialog').open).toBe(true));
      byId('editor-password-no').click();
      await vi.waitFor(() => expect(dialog('editor-ocr-dialog').open).toBe(false));
      expect(showAlert).not.toHaveBeenCalled();
      expect(analyzeDocument).not.toHaveBeenCalled();
    });

    it('should write the recognized text into the PDF, and protect the PDF as it was', async () => {
      setupEditorOcr(session);
      byId('editor-ocr-start').click();
      await typePassword('owner');
      await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(1));
      await tick();
      const english = document.querySelector<HTMLInputElement>('#editor-ocr-dialog .lang-checkbox[value="eng"]');
      english.checked = true;
      english.dispatchEvent(new Event('change', { bubbles: true }));
      byId('editor-ocr-run').click();
      await vi.waitFor(() => expect(session.replaceDocument).toHaveBeenCalled());

      expect(vi.mocked(recognizeDocument).mock.calls[0][0]).toBe(UNLOCKED);
      expect(vi.mocked(applyTextLayer).mock.calls[0][0]).toBe(UNLOCKED);
      expect(protectLike).toHaveBeenCalledWith(WITH_TEXT, LOCKED, 'owner');
      expect(session.replaceDocument).toHaveBeenCalledWith(LOCKED_AGAIN, undefined, 'owner');
      // Asked once.
      expect(dialog('editor-password-dialog').open).toBe(false);
    });

    it('should know the words of an earlier time once the PDF can be read', async () => {
      vi.mocked(analyzeDocument).mockResolvedValue([info(0, 'recognized', true)]);
      vi.mocked(readStoredResult).mockResolvedValue(recognized(page(0)));
      setupEditorOcr(session);
      await vi.waitFor(() => expect(status()).toContain('This PDF is protected.'));
      expect(readStoredResult).not.toHaveBeenCalled();

      byId('editor-ocr-start').click();
      await typePassword('owner');
      await vi.waitFor(() => expect(readStoredResult).toHaveBeenCalledWith(UNLOCKED));
      byId('editor-ocr-close').click();
      await vi.waitFor(() => expect(isShown('editor-ocr-export')).toBe(true));
    });
  });

  describe('the question for the password of a PDF', () => {
    const answer = (password: string) => {
      byId<HTMLInputElement>('editor-password').value = password;
      byId('editor-password-form').dispatchEvent(new Event('submit', { cancelable: true }));
    };

    it('should say why it is asked, and give what was typed', async () => {
      const asked = askPassword('Enter the password.', controller.signal);
      expect(dialog('editor-password-dialog').open).toBe(true);
      expect(byId('editor-password-text').textContent).toBe('Enter the password.');
      answer('open sesame');
      expect(await asked).toBe('open sesame');
      expect(dialog('editor-password-dialog').open).toBe(false);
      // Not kept where the page can be read.
      expect(byId<HTMLInputElement>('editor-password').value).toBe('');
    });

    it('should take an empty password for a password', async () => {
      const asked = askPassword('Enter the password.', controller.signal);
      answer('');
      expect(await asked).toBe('');
    });

    it.each([
      ['Cancel is pressed', () => byId('editor-password-no').click()],
      ['it is closed with the Escape key', () => dialog('editor-password-dialog').close()],
      ['the editor is closed', () => controller.abort()],
    ])('should give nothing when %s', async (_, close) => {
      const asked = askPassword('Enter the password.', controller.signal);
      byId<HTMLInputElement>('editor-password').value = 'half typed';
      close();
      expect(await asked).toBeNull();
      expect(dialog('editor-password-dialog').open).toBe(false);
    });

    it('should start empty the second time', async () => {
      const first = askPassword('Enter the password.', controller.signal);
      answer('guess');
      await first;
      const second = askPassword('Try again.', controller.signal);
      expect(byId<HTMLInputElement>('editor-password').value).toBe('');
      expect(byId('editor-password-text').textContent).toBe('Try again.');
      answer('owner');
      expect(await second).toBe('owner');
    });
  });

  describe('with a PDF that is digitally signed', () => {
    const confirmText = () => byId('editor-confirm-text').textContent;
    beforeEach(() => vi.mocked(inspectPdf).mockReturnValue({ isSigned: true, isEncrypted: false }));

    it('should warn in the settings that the signature will be invalid', async () => {
      await open();
      byId('editor-ocr-start').click();
      await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(2));
      await tick();
      expect(document.querySelector('#editor-ocr-dialog [data-ocr="warning"]').textContent)
        .toBe('This PDF is digitally signed. Changing it makes the signature invalid.');
    });

    it('should show no warning for a PDF that is not signed', async () => {
      vi.mocked(inspectPdf).mockReturnValue({ isSigned: false, isEncrypted: false });
      await open();
      expect(document.querySelector('#editor-ocr-dialog [data-ocr="warning"]').textContent).toBe('');
    });

    it('should ask before the recognized text is removed, and leave the PDF when the answer is no', async () => {
      await open();
      await recognize();
      byId('editor-ocr-undo').click();
      await vi.waitFor(() => expect(dialog('editor-confirm-dialog').open).toBe(true));
      expect(confirmText()).toBe('This PDF is digitally signed. Changing it makes the signature invalid. Do you want to change it?');

      byId('editor-confirm-no').click();
      await tick();
      expect(dialog('editor-confirm-dialog').open).toBe(false);
      expect(removeTextLayers).not.toHaveBeenCalled();
      expect(isShown('editor-ocr-undo')).toBe(true);
    });

    it('should remove the text when the answer is yes', async () => {
      await open();
      await recognize();
      byId('editor-ocr-undo').click();
      await vi.waitFor(() => expect(dialog('editor-confirm-dialog').open).toBe(true));
      byId('editor-confirm-yes').click();
      await tick();

      expect(removeTextLayers).toHaveBeenCalledWith(IN_EDITOR);
      expect(status()).toBe('The recognized text was removed from the PDF.');
    });

    it('should take closing the question for a no', async () => {
      await open();
      await recognize();
      byId('editor-ocr-undo').click();
      await vi.waitFor(() => expect(dialog('editor-confirm-dialog').open).toBe(true));
      dialog('editor-confirm-dialog').close();
      await tick();
      expect(removeTextLayers).not.toHaveBeenCalled();

      // Each question has its own answer: an old one does not answer the next.
      byId('editor-ocr-undo').click();
      await vi.waitFor(() => expect(dialog('editor-confirm-dialog').open).toBe(true));
      byId('editor-confirm-yes').click();
      await tick();
      expect(removeTextLayers).toHaveBeenCalledTimes(1);
    });

    it('should ask before corrections are saved, and keep them out of the PDF when the answer is no', async () => {
      vi.mocked(recognizeDocument).mockResolvedValue(recognized(page(0, 'He11o world', 40)));
      await open();
      await recognize();
      byId('editor-ocr-review').click();
      await vi.waitFor(() => expect(mountReview).toHaveBeenCalledTimes(1));
      vi.mocked(mountReview).mock.calls[0][3]();
      vi.mocked(applyTextLayer).mockClear();
      byId('editor-ocr-review-close').click();
      await vi.waitFor(() => expect(dialog('editor-confirm-dialog').open).toBe(true));
      byId('editor-confirm-no').click();
      await tick();

      expect(applyTextLayer).not.toHaveBeenCalled();
      expect(status()).toBe('The corrections are not saved in the PDF.');
    });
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

  it('should offer the tables as files of their own when the text has tables', async () => {
    const formats = () => Array.from(byId<HTMLSelectElement>('editor-ocr-format').options, option => option.textContent);
    vi.mocked(recognizeDocument).mockResolvedValue(recognized(withTable(0), page(2)));
    await open();
    expect(formats()).not.toContain('Tables (CSV)');
    await recognize();
    await vi.waitFor(() => expect(isShown('editor-ocr-export')).toBe(true));
    expect(formats().slice(-2)).toEqual(['Tables (CSV)', 'Tables (Excel)']);

    byId<HTMLSelectElement>('editor-ocr-format').value = 'tables-csv';
    byId('editor-ocr-download').click();
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());
    const [csv, name] = vi.mocked(downloadFile).mock.calls[0];
    expect(name).toBe('Report.csv');
    expect(await readText(csv)).toBe('Item,Price\r\nPaper,12.50');

    byId<HTMLSelectElement>('editor-ocr-format').value = 'tables-xlsx';
    byId('editor-ocr-download').click();
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalledTimes(2));
    expect(vi.mocked(downloadFile).mock.calls[1][1]).toBe('Report.xlsx');

    // Without the text there are no tables to offer.
    byId('editor-ocr-undo').click();
    await vi.waitFor(() => expect(formats()).not.toContain('Tables (CSV)'));
    expect(isShown('editor-ocr-export')).toBe(false);
  });

  it('should not offer files for tables when the text has none', async () => {
    await open();
    await recognize();
    await vi.waitFor(() => expect(isShown('editor-ocr-export')).toBe(true));
    expect(Array.from(byId<HTMLSelectElement>('editor-ocr-format').options, option => option.value)).toEqual(['txt', 'md', 'hocr', 'json']);
  });

  it('should copy the table of an area for a spreadsheet', async () => {
    localStorage.setItem('bentopdf-ocr-settings', JSON.stringify({ languages: ['eng'] }));
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open();
    byId('editor-ocr-snip').click();
    await vi.waitFor(() => expect(dialog('editor-ocr-snip-dialog').open).toBe(true));
    // An area with text only has nothing to copy as a table.
    expect(isShown('editor-ocr-snip-table')).toBe(false);
    byId('editor-ocr-snip-close').click();

    vi.mocked(recognizeImage).mockResolvedValue(withTable(0));
    byId('editor-ocr-snip').click();
    await vi.waitFor(() => expect(dialog('editor-ocr-snip-dialog').open).toBe(true));
    expect(isShown('editor-ocr-snip-table')).toBe(true);
    byId('editor-ocr-snip-table').click();
    await tick();
    expect(writeText).toHaveBeenCalledWith('Item\tPrice\nPaper\t12.50');
    expect(byId('editor-ocr-snip-table').textContent).toBe('Copied');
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

  describe('for the page that the editor shows', () => {
    it('should tell what the page is', async () => {
      await open();
      expect(isShown('editor-ocr-pages')).toBe(true);
      expect(byId('editor-ocr-page').textContent).toBe('Page 1 of 3 is a scan without text.');
      expect(isShown('editor-ocr-this')).toBe(true);

      turnTo(1);
      expect(byId('editor-ocr-page').textContent).toBe('Page 2 of 3 has text.');
      expect(isShown('editor-ocr-this')).toBe(false);
    });

    it('should say nothing of a page that it does not know', async () => {
      await open();
      turnTo(7);
      expect(isShown('editor-ocr-pages')).toBe(false);
    });

    it('should offer to recognize only this page', async () => {
      await open();
      turnTo(2);
      byId('editor-ocr-this').click();
      await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(2));
      await tick();
      expect(dialog('editor-ocr-dialog').open).toBe(true);
      const range = document.querySelector<HTMLInputElement>('#editor-ocr-dialog [data-ocr="range"]');
      expect(range.value).toBe('3');

      const english = document.querySelector<HTMLInputElement>('#editor-ocr-dialog .lang-checkbox[value="eng"]');
      english.checked = true;
      english.dispatchEvent(new Event('change', { bubbles: true }));
      byId('editor-ocr-run').click();
      await tick();
      expect(vi.mocked(recognizeDocument).mock.calls[0][1].pages).toEqual([2]);
      // The page was chosen for this one time.
      expect(range.value).toBe('');
    });

    it('should offer the page in the settings too', async () => {
      await open();
      turnTo(2);
      byId('editor-ocr-start').click();
      await vi.waitFor(() => expect(analyzeDocument).toHaveBeenCalledTimes(2));
      await tick();
      const only = document.querySelector<HTMLButtonElement>('#editor-ocr-dialog [data-ocr="thisPage"]');
      expect(only.hidden).toBe(false);
      expect(only.textContent).toBe('Only the page that is shown (3)');
      only.click();
      expect(document.querySelector<HTMLInputElement>('#editor-ocr-dialog [data-ocr="range"]').value).toBe('3');
      expect(document.querySelector('#editor-ocr-dialog [data-ocr="summary"]').textContent).toContain('1 page will be recognized.');
    });

    it('should list all pages by what they are, and show the page that is clicked', async () => {
      await open();
      expect(isShown('editor-ocr-all')).toBe(true);
      expect(pageList()).toEqual(['Scans without text (2): 1, 3', 'Text (1): 2']);

      byId('editor-ocr-page-list').querySelectorAll('button')[1].click();
      expect(session.showPage).toHaveBeenCalledWith(2);
    });

    it('should not list the pages of a file that has one page', async () => {
      await open([info(0, 'scanned')]);
      expect(byId('editor-ocr-page').textContent).toBe('Page 1 is a scan without text.');
      expect(isShown('editor-ocr-all')).toBe(false);
    });

    it('should count the pages of a long list, and not name them all', async () => {
      // Every second page is a scan: 30 pages that do not follow one another.
      await open(Array.from({ length: 60 }, (_, index) => info(index, index % 2 ? 'text' : 'scanned')));
      const [scans] = pageList();
      expect(scans).toContain('Scans without text (30): 1, 3, 5');
      expect(scans.endsWith('47 and 6 more')).toBe(true);
    });

    it('should know the pages whose text was recognized meanwhile', async () => {
      await open();
      await recognize();
      expect(byId('editor-ocr-page').textContent).toBe('Page 1 of 3 is a scan whose text was recognized here.');
      expect(isShown('editor-ocr-this')).toBe(false);
      expect(pageList()).toEqual(['Recognized here (2): 1, 3', 'Text (1): 2']);
    });

    it('should look at the pages again when the recognized text was removed', async () => {
      await open();
      await recognize();
      byId('editor-ocr-undo').click();
      await tick();
      expect(vi.mocked(analyzeDocument).mock.calls.at(-1)[0]).toEqual(new Uint8Array([4]));
      expect(pageList()).toEqual(['Scans without text (2): 1, 3', 'Text (1): 2']);
      expect(status()).toBe('The recognized text was removed from the PDF.');
    });

    it('should not call the removal a failure when the pages cannot be looked at again', async () => {
      await open();
      await recognize();
      vi.mocked(analyzeDocument).mockRejectedValueOnce(new Error('broken'));
      byId('editor-ocr-undo').click();
      await tick();
      expect(status()).toBe('The recognized text was removed from the PDF.');
      expect(showAlert).not.toHaveBeenCalled();
    });

    it('should say nothing of the pages while the text is changed, which hides them', async () => {
      await open();
      const host: TextEditHost = vi.mocked(setupTextEditing).mock.calls[0][0];
      host.onEditing(true);
      expect(isShown('editor-ocr-pages')).toBe(false);
      host.onEditing(false);
      expect(isShown('editor-ocr-pages')).toBe(true);
    });
  });

  describe('in the toolbar of the editor', () => {
    const button = (id: string) => session.addButtons.mock.calls[0][0].find((added: { id: string }) => added.id === id);

    it('should have a button to recognize the text, and one to change it', async () => {
      await open();
      expect(session.addButtons.mock.calls[0][0]).toMatchObject([
        { id: 'recognize-text', label: 'Recognize Text (OCR)' },
        { id: 'edit-text', label: 'Edit Text' },
      ]);

      button('recognize-text').onClick();
      expect(dialog('editor-ocr-dialog').open).toBe(true);
    });

    it('should start to change the text, as the button above the editor does', async () => {
      await open();
      const pressed = vi.fn();
      byId('editor-text-start').addEventListener('click', pressed);
      // The button is shown by the code that changes the text, which is not run here.
      button('edit-text').onClick();
      expect(pressed).not.toHaveBeenCalled();
      byId('editor-text-start').classList.remove('hidden');
      button('edit-text').onClick();
      expect(pressed).toHaveBeenCalledTimes(1);
    });

    it('should do nothing while the text is recognized', async () => {
      let finish: (result: OcrResult) => void;
      vi.mocked(recognizeDocument).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
      await open();
      await recognize();
      expect(dialog('editor-ocr-dialog').open).toBe(false);
      button('recognize-text').onClick();
      expect(dialog('editor-ocr-dialog').open).toBe(false);
      finish(recognized(page(0)));
      await tick();
    });

    it('should work without them when the toolbar cannot take buttons', async () => {
      session.addButtons.mockRejectedValue(new Error('The toolbar of the editor has no place for buttons.'));
      await open();
      await tick();
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('toolbar'), expect.any(Error));
      expect(showAlert).not.toHaveBeenCalled();
      expect(isShown('editor-ocr')).toBe(true);
    });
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
