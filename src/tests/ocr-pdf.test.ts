import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setupOcrTool } from '@/js/logic/ocr-pdf';
import { forget, forgetOld } from '@/js/ocr/checkpoint';
import { describeEngine, describePages, describeSuggestion, rememberedLanguages, setupOcrControls } from '@/js/ocr/controls';
import { analyzeDocument, applyTextLayer, inspectPdf, recognizeDocument } from '@/js/ocr/pipeline';
import type { RecognizeHooks } from '@/js/ocr/pipeline';
import { mountReview } from '@/js/ocr/review';
import { suggestLanguages } from '@/js/ocr/suggest';
import type { Suggestion } from '@/js/ocr/suggest';
import type { OcrResult, PageInfo, PageKind } from '@/js/ocr/types';
import { state } from '@/js/state';
import { showAlert, toolTemplates } from '@/js/ui';
import { downloadFile } from '@/js/utils/helpers';
import { LanguageError } from '@/js/utils/ocr-languages';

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
  applyTextLayer: vi.fn(),
  inspectPdf: vi.fn(() => ({ isSigned: false, isEncrypted: false })),
  SIGNED_WARNING: 'This PDF is digitally signed. Changing it makes the signature invalid.',
  isAbortError: (e: Error) => e?.name === 'AbortError',
  selectPages: (await import('@/js/ocr/pages')).selectPages,
}));
vi.mock('@/js/ocr/review', () => ({ mountReview: vi.fn(() => ({ destroy: vi.fn() })) }));
// The real one keeps what was read in the browser.
vi.mock('@/js/ocr/checkpoint', () => ({ forget: vi.fn(), forgetOld: vi.fn() }));
// The real one reads pages with the engines.
vi.mock('@/js/ocr/suggest', () => ({ suggestLanguages: vi.fn(async () => null) }));

// -------------------- HELPERS --------------------
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const isShown = (id: string) => !byId(id).classList.contains('hidden');
const control = <T extends HTMLElement = HTMLInputElement>(name: string) => document.querySelector<T>(`[data-ocr="${name}"]`);
const language = (code: string) => document.querySelector<HTMLInputElement>(`.lang-checkbox[value="${code}"]`);
const tick = () => new Promise((resolve) => setTimeout(resolve));
const file = new File(['%PDF-1.7 a scan'], 'Report.PDF', { type: 'application/pdf' });

const info = (pageIndex: number, kind: PageKind, isOwn = false): PageInfo => ({ pageIndex, kind, textLength: 0, imageCoverage: 1, isOwn });
const INFOS = [info(0, 'scanned'), info(1, 'text'), info(2, 'scanned')];

function recognized(confidence = 95): OcrResult {
  const word = (text: string, left: number) => ({ text, confidence, box: { x0: left, y0: 10, x1: left + 90, y1: 40 } });
  const line = {
    words: [word('Hello', 10), word('world', 110)], box: { x0: 10, y0: 10, x1: 200, y1: 40 },
    baseline: { x0: 10, y0: 34, x1: 200, y1: 34 }, ascent: 24, paragraph: 0,
  };
  const page = (pageIndex: number) => ({ pageIndex, width: 1000, height: 1400, imageToPdf: [1, 0, 0, 1, 0, 0] as const, lines: [line], orientation: 0 as const, skew: 0 });
  return { engine: 'tesseract', languages: ['eng'], pages: [page(0), page(2)] as unknown as OcrResult['pages'], failed: [] };
}

function change(element: HTMLInputElement | HTMLSelectElement, value: string | boolean) {
  if (typeof value === 'boolean') (element as HTMLInputElement).checked = value;
  else element.value = value;
  element.dispatchEvent(new Event(element.matches('[data-ocr="range"], [data-ocr="search"]') ? 'input' : 'change', { bubbles: true }));
}

/** Opens the tool with a file, as choosing a file does. */
async function open(infos: PageInfo[] | Error = INFOS) {
  if (infos instanceof Error) vi.mocked(analyzeDocument).mockRejectedValue(infos);
  else vi.mocked(analyzeDocument).mockResolvedValue(infos);
  state.files = [file];
  setupOcrTool();
  // Reading the file takes a moment.
  await vi.waitFor(() => expect(control<HTMLElement>('summary').textContent).not.toBe('Looking at the pages...'));
}

async function run() {
  byId('process-btn').click();
  await tick();
}

// -------------------- TESTS --------------------
describe('OCR tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorage.clear();
    state.files = [];
    state.pdfDoc = null;
    document.body.innerHTML = `<button id="back-to-grid"></button>${toolTemplates['ocr-pdf']()}`;
    vi.mocked(recognizeDocument).mockResolvedValue(recognized());
    vi.mocked(applyTextLayer).mockResolvedValue({ bytes: new Uint8Array([1, 2, 3]), written: [0, 2], skipped: [], pages: [] });
  });

  afterEach(() => vi.restoreAllMocks());

  it('should look for the languages of the scans while the settings are made', async () => {
    vi.mocked(suggestLanguages).mockResolvedValue({ scripts: [{ name: 'Latin alphabet', languages: ['eng', 'ind'], language: 'ind' }] });
    await open();
    await vi.waitFor(() => expect(control<HTMLElement>('suggestion').hidden).toBe(false));
    const [bytes, pages, hooks] = vi.mocked(suggestLanguages).mock.calls[0];
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe('%PDF-1.7 a scan');
    // The pages that are scans, counted from 0.
    expect(pages).toEqual(INFOS.filter(({ kind }) => kind === 'scanned').map(({ pageIndex }) => pageIndex));
    expect(hooks.selected).toEqual([]);
    expect(control<HTMLElement>('suggestionText').textContent).toBe('The text looks like Indonesian.');

    control<HTMLElement>('useSuggestion').click();
    expect(byId<HTMLButtonElement>('process-btn').disabled).toBe(false);
    await run();
    expect(vi.mocked(recognizeDocument).mock.calls[0][1].languages).toEqual(['ind']);
  });

  it.each([
    ['the work starts', async () => {
      change(language('eng'), true);
      await run();
    }],
    ['the tool is left', async () => byId('back-to-grid').click()],
  ])('should stop looking for the languages when %s', async (_, act) => {
    let stopped: AbortSignal;
    // The look takes longer than someone needs to choose a language.
    vi.mocked(suggestLanguages).mockImplementation((_, __, { signal }) => {
      stopped = signal;
      return new Promise(() => {});
    });
    await open();
    await vi.waitFor(() => expect(stopped).toBeDefined());
    expect(stopped.aborted).toBe(false);

    await act();
    expect(stopped.aborted).toBe(true);
    expect(control<HTMLElement>('suggestion').hidden).toBe(true);
  });

  it('should not look for the languages of a file without scans', async () => {
    await open([{ pageIndex: 0, kind: 'text', textLength: 500, imageCoverage: 0, isOwn: false }]);
    await tick();
    expect(suggestLanguages).not.toHaveBeenCalled();
  });

  it('should look at the pages of the file at once, and tell what it would do', async () => {
    setupOcrTool();
    expect(control<HTMLElement>('summary').textContent).toBe('');
    expect(byId<HTMLButtonElement>('process-btn').disabled).toBe(true);

    await open();
    expect(new TextDecoder().decode(vi.mocked(analyzeDocument).mock.calls[0][0] as Uint8Array)).toBe('%PDF-1.7 a scan');
    expect(control<HTMLElement>('summary').textContent).toBe('2 pages of 3 are scans without text. 2 pages will be recognized.');
    // Nothing can start before a language is chosen.
    expect(byId<HTMLButtonElement>('process-btn').disabled).toBe(true);
    change(language('eng'), true);
    expect(byId<HTMLButtonElement>('process-btn').disabled).toBe(false);
    expect(control<HTMLElement>('selected').textContent).toBe('English');
    expect(control<HTMLElement>('warning').textContent).toBe('');
  });

  it('should warn that adding text makes a digital signature invalid', async () => {
    vi.mocked(inspectPdf).mockReturnValueOnce({ isSigned: true, isEncrypted: false });
    await open();
    await vi.waitFor(() => expect(control<HTMLElement>('warning').textContent)
      .toBe('This PDF is digitally signed. Changing it makes the signature invalid.'));
    expect(new TextDecoder().decode(vi.mocked(inspectPdf).mock.calls[0][0])).toBe('%PDF-1.7 a scan');
  });

  it('should not look at the same file again when the tool is set up again', async () => {
    await open();
    setupOcrTool();
    expect(analyzeDocument).toHaveBeenCalledTimes(1);
  });

  it('should take every page for a scan when the pages cannot be looked at', async () => {
    state.pdfDoc = { getPageCount: () => 4 } as any;
    await open(new Error('broken'));
    expect(control<HTMLElement>('summary').textContent).toBe('All 4 pages are scans without text. 4 pages will be recognized.');
  });

  it('should recognize the scanned pages with the chosen settings, and show the text', async () => {
    await open();
    change(language('eng'), true);
    change(language('ind'), true);
    change(control<HTMLSelectElement>('quality'), 'best');
    change(control('deskew'), false);
    await run();

    const [bytes, options] = vi.mocked(recognizeDocument).mock.calls[0];
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe('%PDF-1.7 a scan');
    expect(options).toMatchObject({
      pages: [0, 2], languages: ['eng', 'ind'], engine: 'tesseract', quality: 'best', autoRotate: true, deskew: false,
    });
    expect(isShown('ocr-options')).toBe(false);
    expect(isShown('ocr-progress')).toBe(false);
    expect(isShown('ocr-results')).toBe(true);
    expect(byId('ocr-summary').textContent).toBe('Found 4 words on 2 pages.');
    expect(byId<HTMLTextAreaElement>('ocr-text-output').value).toBe('Hello world\n\nHello world');
    // Nothing is uncertain, so there is nothing to check.
    expect(isShown('ocr-review-panel')).toBe(false);
  });

  it('should show how far the work is', async () => {
    let hooks: RecognizeHooks;
    let finish: (result: OcrResult) => void;
    vi.mocked(recognizeDocument).mockImplementation((_, __, given) => {
      hooks = given;
      return new Promise((resolve) => (finish = resolve));
    });
    await open();
    change(language('eng'), true);
    await run();

    expect(isShown('ocr-progress')).toBe(true);
    hooks.onProgress({ stage: 'download', name: 'eng' });
    expect(byId('progress-status').textContent).toBe('Downloading English...');
    hooks.onProgress({ stage: 'recognize', done: 1, total: 2, secondsLeft: 100 });
    expect(byId('progress-status').textContent).toBe('Recognized 1 of 2 pages, about 2 minutes left');
    expect(byId('progress-bar').style.width).toBe('50%');

    finish(recognized());
    await tick();
    expect(isShown('ocr-results')).toBe(true);
  });

  it('should say so when there is nothing to recognize', async () => {
    await open([info(0, 'text'), info(1, 'text')]);
    change(language('eng'), true);
    await run();

    expect(showAlert).toHaveBeenCalledWith('Nothing to Recognize', expect.stringContaining('"Pages"'));
    expect(recognizeDocument).not.toHaveBeenCalled();
    expect(isShown('ocr-options')).toBe(true);
    expect(isShown('ocr-progress')).toBe(false);
  });

  it('should explain a failure, and let the settings be changed', async () => {
    vi.mocked(recognizeDocument).mockRejectedValue(new LanguageError('download', 'eng', null));
    await open();
    change(language('eng'), true);
    await run();

    expect(showAlert).toHaveBeenCalledWith('Language Not Available', expect.stringContaining('Could not download English'));
    expect(isShown('ocr-options')).toBe(true);
    expect(isShown('ocr-results')).toBe(false);
  });

  it.each([
    ['Cancel is pressed', () => byId('ocr-cancel').click()],
    ['the tool is left', () => byId('back-to-grid').click()],
  ])('should stop when %s, without calling it an error', async (_, stop) => {
    let signal: AbortSignal;
    vi.mocked(recognizeDocument).mockImplementation((_, __, hooks) => {
      signal = hooks.signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))));
    });
    await open();
    change(language('eng'), true);
    await run();
    stop();
    await tick();

    expect(signal.aborted).toBe(true);
    expect(showAlert).not.toHaveBeenCalled();
    expect(isShown('ocr-options')).toBe(true);
    expect(isShown('ocr-progress')).toBe(false);
  });

  describe('when the work is stopped after pages were read', () => {
    /** Reads the last page that was asked for, and then waits until it is stopped. */
    const readOnePage = () => vi.mocked(recognizeDocument).mockImplementation((_, __, hooks) => {
      hooks.onPage(recognized().pages[1]);
      return new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))));
    });

    async function stop() {
      await open();
      change(language('eng'), true);
      await run();
      byId('ocr-cancel').click();
      await tick();
    }

    it('should keep what is read, to go on with the work later', async () => {
      await open();
      // What nobody went on with is forgotten when the tool is opened.
      expect(forgetOld).toHaveBeenCalledTimes(1);
      change(language('eng'), true);
      await run();
      expect(vi.mocked(recognizeDocument).mock.calls[0][2].resume).toBe(true);
      expect(isShown('ocr-stopped')).toBe(false);
    });

    it('should offer what was read, and show it as the result', async () => {
      readOnePage();
      await stop();
      expect(isShown('ocr-options')).toBe(true);
      expect(isShown('ocr-stopped')).toBe(true);
      expect(byId('ocr-stopped-text').textContent).toBe('Stopped after 1 of 2 pages. What was read is kept on this device: start again to go on from there.');
      expect(byId('ocr-use-partial').textContent).toBe('Use the Page That Was Read');

      byId('ocr-use-partial').click();
      expect(isShown('ocr-options')).toBe(false);
      expect(isShown('ocr-results')).toBe(true);
      expect(byId('ocr-summary').textContent).toBe('Found 2 words on 1 page. 1 page was not read.');
      expect(byId<HTMLTextAreaElement>('ocr-text-output').value).toBe('Hello world');

      byId('download-searchable-pdf').click();
      await tick();
      const [, result] = vi.mocked(applyTextLayer).mock.calls[0];
      expect(result).toMatchObject({ engine: 'tesseract', languages: ['eng'], failed: [] });
      expect(result.pages.map(({ pageIndex }) => pageIndex)).toEqual([2]);
      // The text is in a PDF now: nothing is left to go on with.
      expect(forget).toHaveBeenCalledWith(result.pages);
    });

    it('should name the pages in their order, however they were read', async () => {
      vi.mocked(recognizeDocument).mockImplementation((_, __, hooks) => {
        const [first, last] = recognized().pages;
        hooks.onPage(last);
        hooks.onPage(first);
        return new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError'))));
      });
      await stop();
      expect(byId('ocr-use-partial').textContent).toBe('Use the 2 Pages That Were Read');
      byId('ocr-use-partial').click();
      expect(byId('ocr-summary').textContent).toBe('Found 4 words on 2 pages.');
      byId('download-searchable-pdf').click();
      await tick();
      expect(vi.mocked(applyTextLayer).mock.calls[0][1].pages.map(({ pageIndex }) => pageIndex)).toEqual([0, 2]);
    });

    it('should take the offer back when the work starts again, and when another file is chosen', async () => {
      readOnePage();
      await stop();
      vi.mocked(recognizeDocument).mockResolvedValue(recognized());
      await run();
      expect(isShown('ocr-stopped')).toBe(false);
      expect(byId('ocr-summary').textContent).toBe('Found 4 words on 2 pages.');

      byId('ocr-again-btn').click();
      readOnePage();
      await run();
      byId('ocr-cancel').click();
      await tick();
      expect(isShown('ocr-stopped')).toBe(true);
      state.files = [new File(['%PDF-1.7 another'], 'Other.pdf', { type: 'application/pdf' })];
      setupOcrTool();
      expect(isShown('ocr-stopped')).toBe(false);
    });

    it('should remove what was read from the device when that is chosen', async () => {
      readOnePage();
      await stop();
      byId('ocr-discard-partial').click();
      const [pages] = vi.mocked(forget).mock.calls[0];
      expect(pages.map(({ pageIndex }) => pageIndex)).toEqual([2]);
      expect(isShown('ocr-stopped')).toBe(false);
      expect(isShown('ocr-options')).toBe(true);
    });

    it('should offer nothing when no page was read', async () => {
      vi.mocked(recognizeDocument).mockImplementation((_, __, hooks) =>
        new Promise((_, reject) => hooks.signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')))));
      await stop();
      expect(isShown('ocr-options')).toBe(true);
      expect(isShown('ocr-stopped')).toBe(false);
    });

    it('should keep what was read for later when the PDF could not be made', async () => {
      vi.mocked(applyTextLayer).mockRejectedValue(new Error('broken'));
      await open();
      change(language('eng'), true);
      await run();
      byId('download-searchable-pdf').click();
      await tick();
      expect(forget).not.toHaveBeenCalled();
    });
  });

  it('should stop when the tool is closed while it works', async () => {
    let hooks: RecognizeHooks;
    vi.mocked(recognizeDocument).mockImplementation((_, __, given) => {
      hooks = given;
      return new Promise(() => {});
    });
    await open();
    change(language('eng'), true);
    await run();
    document.body.innerHTML = '';

    hooks.onProgress({ stage: 'start' });
    expect(hooks.signal.aborted).toBe(true);
  });

  it('should add the text to the PDF that was chosen, and download it', async () => {
    await open();
    change(language('eng'), true);
    change(control('autoRotate'), false);
    await run();
    byId('download-searchable-pdf').click();
    await tick();

    const [bytes, result, options] = vi.mocked(applyTextLayer).mock.calls[0];
    expect(new TextDecoder().decode(bytes as Uint8Array)).toBe('%PDF-1.7 a scan');
    expect(result.pages).toHaveLength(2);
    expect(options).toEqual({ fixOrientation: false });
    const [blob, name] = vi.mocked(downloadFile).mock.calls[0];
    expect(name).toBe('Report-searchable.pdf');
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBe(3);
  });

  it('should explain why the PDF could not be made', async () => {
    vi.mocked(applyTextLayer).mockRejectedValue(new Error('broken'));
    await open();
    change(language('eng'), true);
    await run();
    byId('download-searchable-pdf').click();
    await tick();
    expect(showAlert).toHaveBeenCalledWith('OCR Error', expect.any(String));
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it('should download the text in the chosen format', async () => {
    await open();
    change(language('eng'), true);
    await run();
    // Text without tables has no files for tables.
    expect(Array.from(byId<HTMLSelectElement>('ocr-export-format').options, option => option.value)).toEqual(['txt', 'md', 'hocr', 'json']);
    byId<HTMLSelectElement>('ocr-export-format').value = 'md';
    byId('ocr-export-btn').click();
    await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());

    const [blob, name] = vi.mocked(downloadFile).mock.calls[0];
    expect(name).toBe('Report.md');
    expect(blob.type).toBe('text/markdown;charset=utf-8');
  });

  it('should copy the text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await open();
    change(language('eng'), true);
    await run();
    byId('copy-text-btn').click();
    await tick();
    expect(writeText).toHaveBeenCalledWith('Hello world\n\nHello world');
    expect(byId('copy-text-btn').querySelector('[data-lucide="check"], .lucide-check')).not.toBeNull();
  });

  it('should offer to check the words that the engine is not sure of', async () => {
    vi.mocked(recognizeDocument).mockResolvedValue(recognized(40));
    await open();
    change(language('eng'), true);
    await run();

    expect(byId('ocr-summary').textContent).toBe('Found 4 words on 2 pages. 4 words are uncertain.');
    expect(isShown('ocr-review-panel')).toBe(true);
    expect(byId('ocr-review-title').textContent).toBe('Check Uncertain Words (4)');
    // The pictures of the lines are only made when the list is opened.
    expect(mountReview).not.toHaveBeenCalled();
    const panel = byId<HTMLDetailsElement>('ocr-review-panel');
    panel.open = true;
    panel.dispatchEvent(new Event('toggle'));
    await tick();
    expect(mountReview).toHaveBeenCalledTimes(1);
    expect(vi.mocked(mountReview).mock.calls[0][0]).toBe(byId('ocr-review'));

    // A correction changes the text that is shown and exported.
    const result = vi.mocked(mountReview).mock.calls[0][2];
    Object.assign(result.pages[0].lines[0].words[0], { text: 'Hallo', corrected: true });
    vi.mocked(mountReview).mock.calls[0][3]();
    expect(byId<HTMLTextAreaElement>('ocr-text-output').value).toContain('Hallo world');
  });

  it('should start over with other settings', async () => {
    await open();
    change(language('eng'), true);
    await run();
    byId('ocr-again-btn').click();

    expect(isShown('ocr-results')).toBe(false);
    expect(isShown('ocr-options')).toBe(true);
    await run();
    expect(recognizeDocument).toHaveBeenCalledTimes(2);
  });
});

describe('OCR settings', () => {
  const setup = () => {
    document.body.innerHTML = `<div id="root">${toolTemplates['ocr-pdf']()}</div>`;
    return setupOcrControls(byId('ocr-options'));
  };

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('should give no settings before a language is chosen', () => {
    const controls = setup();
    expect(controls.getSettings()).toBeNull();
    change(language('ind'), true);
    expect(controls.getSettings()).toEqual({
      languages: ['ind'], engine: 'tesseract', quality: 'balanced', range: '', autoRotate: true, deskew: true, includeMixed: false, redo: false,
    });
  });

  it('should remember how someone likes to work, but not what was about one file', () => {
    const controls = setup();
    change(language('eng'), true);
    change(language('deu'), true);
    change(control<HTMLSelectElement>('quality'), 'fast');
    change(control('autoRotate'), false);
    change(control('range'), '1-3');
    change(control('includeMixed'), true);
    controls.getSettings();

    expect(rememberedLanguages()).toEqual(['eng', 'deu']);
    expect(setup().getSettings()).toEqual({
      languages: ['eng', 'deu'], engine: 'tesseract', quality: 'fast', range: '', autoRotate: false, deskew: true, includeMixed: false, redo: false,
    });
  });

  it('should clean up scans unless that is switched off, and remember it', () => {
    const controls = setup();
    change(language('eng'), true);
    expect(control('enhance').checked).toBe(true);
    // Not said: each engine gets the pictures as it reads them best.
    expect(controls.getSettings()).not.toHaveProperty('enhance');

    change(control('enhance'), false);
    expect(controls.getSettings()).toMatchObject({ enhance: 'off' });
    const again = setup();
    expect(control('enhance').checked).toBe(false);
    expect(again.getSettings()).toMatchObject({ enhance: 'off' });
    change(control('enhance'), true);
    expect(again.getSettings()).not.toHaveProperty('enhance');
    expect(setup().getSettings()).not.toHaveProperty('enhance');
  });

  it('should offer to clean up scans only for the engine that reads better with it', () => {
    setup();
    const row = () => control('enhance').closest('label');
    expect(row().hidden).toBe(false);
    change(control<HTMLSelectElement>('engine'), 'paddle');
    expect(row().hidden).toBe(true);
    change(control<HTMLSelectElement>('engine'), 'tesseract');
    expect(row().hidden).toBe(false);
  });

  it('should forget languages that this build does not have, and survive settings that are broken', () => {
    localStorage.setItem('bentopdf-ocr-settings', JSON.stringify({ languages: ['fra', 'xxx'], quality: 'best' }));
    expect(rememberedLanguages()).toEqual(['fra']);
    expect(setup().getSettings()).toMatchObject({ languages: ['fra'], quality: 'best' });

    localStorage.setItem('bentopdf-ocr-settings', '{broken');
    expect(rememberedLanguages()).toEqual([]);
    expect(setup().getSettings()).toBeNull();
  });

  it('should tell what the settings would do to the pages of the document', () => {
    const controls = setup();
    const summary = control<HTMLElement>('summary');
    controls.showAnalysis(null);
    expect(summary.textContent).toBe('Looking at the pages...');

    controls.showAnalysis([info(0, 'scanned'), info(1, 'mixed'), info(2, 'recognized', true), info(3, 'text')]);
    expect(summary.textContent).toBe('1 page of 4 is a scan without text. 1 page with text has large pictures. 1 page was recognized before. 1 page will be recognized.');
    change(control('includeMixed'), true);
    expect(summary.textContent).toContain('2 pages will be recognized.');
    change(control('redo'), true);
    expect(summary.textContent).toContain('3 pages will be recognized.');
    change(control('range'), '4');
    expect(summary.textContent).toContain('1 page will be recognized.');
    change(control('range'), '9');
    expect(summary.textContent).toContain('With these settings, there is nothing to recognize.');
  });

  it('should say why the one page that was asked for would not be recognized', () => {
    const controls = setup();
    const summary = control<HTMLElement>('summary');
    controls.showAnalysis([info(0, 'scanned'), info(1, 'mixed'), info(2, 'recognized', true), info(3, 'recognized'), info(4, 'text')]);

    change(control('range'), ' 3 ');
    expect(summary.textContent).toContain('Page 3 was recognized here before. To read it again, tick "Recognize pages again".');
    change(control('redo'), true);
    expect(summary.textContent).toContain('1 page will be recognized.');

    change(control('range'), '4');
    expect(summary.textContent).toContain('Page 4 has text that another program recognized. It cannot be replaced here.');
    change(control('range'), '2');
    expect(summary.textContent).toContain('Page 2 has text already. To read what is in its pictures, tick "Also read the pictures".');
    change(control('range'), '5');
    expect(summary.textContent).toContain('Page 5 has text already.');
    change(control('includeMixed'), true);
    expect(summary.textContent).toContain('1 page will be recognized.');

    // More than one page, or none of the document: the settings as a whole are the reason.
    change(control('includeMixed'), false);
    change(control('range'), '4-5');
    expect(summary.textContent).toContain('With these settings, there is nothing to recognize.');
    change(control('range'), '9');
    expect(summary.textContent).toContain('With these settings, there is nothing to recognize.');
  });

  it('should offer the page that someone looks at as the only page, where there is one', () => {
    const controls = setup();
    const only = control<HTMLButtonElement>('thisPage');
    // The OCR tool shows no pages.
    expect(only.hidden).toBe(true);

    controls.showAnalysis([info(0, 'scanned'), info(1, 'scanned')]);
    controls.showPage(1);
    expect(only.hidden).toBe(false);
    expect(only.textContent).toBe('Only the page that is shown (2)');
    const changed = vi.fn();
    controls.onChange(changed);
    only.click();
    expect(control('range').value).toBe('2');
    expect(control<HTMLElement>('summary').textContent).toContain('1 page will be recognized.');
    expect(changed).toHaveBeenCalled();

    controls.setRange('');
    expect(control('range').value).toBe('');
    expect(control<HTMLElement>('summary').textContent).toContain('2 pages will be recognized.');
    controls.showPage(null);
    expect(only.hidden).toBe(true);
  });

  it('should only offer what would do something in this document', () => {
    const controls = setup();
    const isOffered = (name: string) => !control(name).closest('label').hidden;
    controls.showAnalysis([info(0, 'scanned')]);
    expect(isOffered('includeMixed')).toBe(false);
    expect(isOffered('redo')).toBe(false);

    controls.showAnalysis([info(0, 'mixed'), info(1, 'recognized')]);
    expect(isOffered('includeMixed')).toBe(true);
    // Text of another program cannot be replaced.
    expect(isOffered('redo')).toBe(false);
    controls.showAnalysis([info(0, 'recognized', true)]);
    expect(isOffered('redo')).toBe(true);
  });

  it('should describe the pages of a document', () => {
    expect(describePages([info(0, 'scanned')])).toBe('The page is a scan without text.');
    expect(describePages([info(0, 'scanned'), info(1, 'scanned')])).toBe('All 2 pages are scans without text.');
    expect(describePages([info(0, 'text'), info(1, 'recognized'), info(2, 'recognized')])).toBe('No page is a scan without text. 2 pages were recognized before.');
    expect(describePages([info(0, 'mixed'), info(1, 'mixed')])).toBe('No page is a scan without text. 2 pages with text have large pictures.');
  });

  it('should find a language by a part of its name', () => {
    setup();
    change(control('search'), 'indo');
    const shown = Array.from(document.querySelectorAll<HTMLInputElement>('.lang-checkbox'))
      .filter((box) => box.closest('label').style.display !== 'none').map((box) => box.value);
    expect(shown).toEqual(['ind']);
  });

  it('should tell which model the AI engine uses, and what it cannot read', () => {
    const controls = setup();
    const note = control<HTMLElement>('engineNote');
    change(language('rus'), true);
    expect(note.textContent).toBe('');

    change(control<HTMLSelectElement>('engine'), 'paddle');
    expect(note.textContent).toContain('Uses the model "Russian, Ukrainian and Belarusian".');
    expect(controls.getSettings().engine).toBe('paddle');

    change(language('kor'), true);
    expect(note.textContent).toContain('Uses the models "Russian, Ukrainian and Belarusian" and "Korean": each line is read with the one for its writing system.');
    change(language('ara'), true);
    expect(note.textContent).toContain('cannot read Arabic, Korean and Russian together');
    change(language('rus'), false);
    change(language('kor'), false);
    change(language('ara'), false);
    change(language('heb'), true);
    expect(note.textContent).toContain('cannot read Hebrew');
    change(language('heb'), false);
    change(language('ara'), true);
    expect(note.textContent).toContain('numbers inside a line of Arabic text');
  });

  it('should tell what the AI engine downloads first, once it is known what is on the device', async () => {
    setup();
    const note = control<HTMLElement>('engineNote');
    change(language('rus'), true);
    change(control<HTMLSelectElement>('engine'), 'paddle');
    // The test environment keeps nothing on the device.
    await vi.waitFor(() => expect(note.textContent).toBe('Uses the model "Russian, Ukrainian and Belarusian". It is downloaded once, about 20 MB.'));

    const paddle = { engine: 'paddle' as const };
    expect(describeEngine({ ...paddle, languages: ['rus'] }, ['eslav'])).toBe('Uses the model "Russian, Ukrainian and Belarusian". It is on this device.');
    expect(describeEngine({ ...paddle, languages: ['rus'] }, ['latin'])).toContain('It is downloaded once, about 8 MB.');
    expect(describeEngine({ ...paddle, languages: ['rus', 'deu'] }, [])).toContain('They are downloaded once, about 28 MB.');
    expect(describeEngine({ ...paddle, languages: ['rus', 'deu'] }, ['latin'])).toContain('"Russian, Ukrainian and Belarusian" is downloaded once, about 8 MB.');
    expect(describeEngine({ ...paddle, languages: ['rus', 'deu'] }, ['latin', 'eslav'])).toContain('They are on this device.');
    // The caution of a model is told with either of the two.
    expect(describeEngine({ ...paddle, languages: ['ara', 'deu'] }, ['latin', 'arabic'])).toContain('numbers inside a line of Arabic text');
    expect(describeEngine({ engine: 'tesseract', languages: ['rus'] }, [])).toBe('');
  });

  describe('with the languages that the pages look like', () => {
    const LATIN = ['eng', 'deu', 'fra', 'ind'];
    const german: Suggestion = { scripts: [{ name: 'Latin alphabet', languages: LATIN, language: 'deu' }] };
    const two: Suggestion = {
      scripts: [{ name: 'Latin alphabet', languages: LATIN, language: 'deu' }, { name: 'Cyrillic alphabet', languages: ['rus', 'ukr'], language: 'rus' }],
    };
    const chinese: Suggestion = { scripts: [{ name: 'Chinese script', languages: ['chi_sim', 'chi_tra'], language: null }] };
    const someLatin: Suggestion = { scripts: [{ name: 'Latin alphabet', languages: LATIN, language: null }] };

    it('should offer the languages that were found and are not selected', () => {
      expect(describeSuggestion(german, [])).toEqual({ text: 'The text looks like German.', use: ['deu'] });
      expect(describeSuggestion(german, ['eng'])).toEqual({ text: 'The text looks like German.', use: ['deu'] });
      expect(describeSuggestion(two, ['deu', 'eng'])).toEqual({ text: 'The text looks like German and Russian.', use: ['deu', 'rus'] });
      // Selected already, also among others that someone chose for pages that were not looked at.
      expect(describeSuggestion(german, ['deu'])).toBeNull();
      expect(describeSuggestion(german, ['eng', 'deu'])).toBeNull();
      expect(describeSuggestion(null, ['eng'])).toBeNull();
    });

    it('should tell of a writing system that none of the selected languages is written in', () => {
      expect(describeSuggestion(chinese, ['eng'])).toEqual({
        text: 'The text looks like it is in the Chinese script, which none of the selected languages is written in. Its languages here: Chinese - Simplified and Chinese - Traditional.',
        use: [],
      });
      expect(describeSuggestion(chinese, []).text).toBe('The text looks like it is in the Chinese script. Its languages here: Chinese - Simplified and Chinese - Traditional.');
      expect(describeSuggestion(chinese, ['chi_tra'])).toBeNull();
      // Too many languages to name, and one of them may well be the selected one.
      expect(describeSuggestion(someLatin, ['rus']).text).toBe('The text looks like it is in the Latin alphabet, which none of the selected languages is written in.');
      expect(describeSuggestion(someLatin, ['eng'])).toBeNull();
    });

    it('should select the languages only when someone asks for it', async () => {
      const controls = setup();
      const box = control<HTMLElement>('suggestion');
      change(language('eng'), true);
      expect(box.hidden).toBe(true);

      const look = vi.fn(async () => two);
      controls.suggest(look);
      expect(look).toHaveBeenCalledWith(expect.any(AbortSignal), ['eng']);
      await vi.waitFor(() => expect(box.hidden).toBe(false));
      expect(control<HTMLElement>('suggestionText').textContent).toBe('The text looks like German and Russian.');
      expect(control<HTMLElement>('useSuggestion').textContent).toBe('Use German and Russian');
      // Nothing was changed by itself.
      expect(controls.getSettings().languages).toEqual(['eng']);

      const changed = vi.fn();
      controls.onChange(changed);
      control<HTMLElement>('useSuggestion').click();
      expect(controls.getSettings().languages).toEqual(['deu', 'rus']);
      expect(changed).toHaveBeenCalled();
      expect(box.hidden).toBe(true);
      // Offered again when someone goes back to other languages.
      change(language('rus'), false);
      expect(box.hidden).toBe(false);
    });

    it('should show a writing system without a button, and nothing when the pages do not tell', async () => {
      const controls = setup();
      change(language('eng'), true);
      controls.suggest(async () => chinese);
      await vi.waitFor(() => expect(control<HTMLElement>('suggestion').hidden).toBe(false));
      expect(control<HTMLElement>('useSuggestion').hidden).toBe(true);
      expect(control<HTMLElement>('suggestionText').textContent).toContain('Chinese script');

      controls.suggest(async () => null);
      await tick();
      expect(control<HTMLElement>('suggestion').hidden).toBe(true);
    });

    it('should stop a look that is going on, and not show what it finds afterwards', async () => {
      const controls = setup();
      let finish: (found: Suggestion) => void;
      let stopped: AbortSignal;
      controls.suggest((signal) => {
        stopped = signal;
        return new Promise((resolve) => { finish = resolve; });
      });
      controls.suggest(null);
      expect(stopped.aborted).toBe(true);
      finish(german);
      await tick();
      expect(control<HTMLElement>('suggestion').hidden).toBe(true);
    });

    it('should suggest nothing when the look fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const controls = setup();
      controls.suggest(async () => {
        throw new Error('no engine');
      });
      await tick();
      expect(control<HTMLElement>('suggestion').hidden).toBe(true);
      expect(warn).toHaveBeenCalled();
      // Being stopped is no failure.
      warn.mockClear();
      controls.suggest(async () => {
        throw new DOMException('The work was stopped.', 'AbortError');
      });
      await tick();
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it('should not offer the AI engine in a build without its models', async () => {
    // Someone chose it in a build that had them.
    localStorage.setItem('bentopdf-ocr-settings', JSON.stringify({ languages: ['eng'], engine: 'paddle' }));
    vi.stubEnv('OCR_AI_MODELS', 'none');
    vi.resetModules();
    const { ocrControlsHTML, setupOcrControls: setupWithout } = await import('@/js/ocr/controls');
    document.body.innerHTML = `<div id="root">${ocrControlsHTML()}</div>`;
    const controls = setupWithout(byId('root'));

    expect(Array.from(control<HTMLSelectElement>('engine').options).map((option) => option.value)).toEqual(['tesseract']);
    expect(controls.getSettings()).toMatchObject({ languages: ['eng'], engine: 'tesseract' });
  });
});
