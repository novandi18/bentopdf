import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setupOcrTool } from '@/js/logic/ocr-pdf';
import { describePages, rememberedLanguages, setupOcrControls } from '@/js/ocr/controls';
import { analyzeDocument, applyTextLayer, recognizeDocument } from '@/js/ocr/pipeline';
import type { RecognizeHooks } from '@/js/ocr/pipeline';
import { mountReview } from '@/js/ocr/review';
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
  isAbortError: (e: Error) => e?.name === 'AbortError',
  selectPages: (await import('@/js/ocr/pages')).selectPages,
}));
vi.mock('@/js/ocr/review', () => ({ mountReview: vi.fn(() => ({ destroy: vi.fn() })) }));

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
    byId<HTMLSelectElement>('ocr-export-format').value = 'md';
    byId('ocr-export-btn').click();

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
    expect(note.textContent).toBe('Uses the model "Russian, Ukrainian and Belarusian". It is downloaded once, 25 to 35 MB.');
    expect(controls.getSettings().engine).toBe('paddle');

    change(language('kor'), true);
    expect(note.textContent).toContain('cannot read Korean and Russian together');
    change(language('rus'), false);
    change(language('kor'), false);
    change(language('heb'), true);
    expect(note.textContent).toContain('cannot read Hebrew');
    change(language('heb'), false);
    change(language('ara'), true);
    expect(note.textContent).toContain('leaves out the digits');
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
