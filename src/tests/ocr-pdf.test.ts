import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Tesseract from 'tesseract.js';
import { version } from 'tesseract.js/package.json';
import { setupOcrTool } from '@/js/logic/ocr-pdf';
import { ensureLanguages, LanguageError } from '@/js/utils/ocr-languages';
import { showAlert } from '@/js/ui';
import { state } from '@/js/state';

// -------------------- MOCKS --------------------
vi.mock('tesseract.js', () => ({ default: { createWorker: vi.fn() } }));
vi.mock('@/js/ui', () => ({ showAlert: vi.fn() }));
vi.mock('@/js/utils/ocr-languages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/js/utils/ocr-languages')>()),
  ensureLanguages: vi.fn(),
}));

const byId = (id: string) => document.getElementById(id);
const isShown = (id: string) => !byId(id).classList.contains('hidden');
const tick = () => new Promise((resolve) => setTimeout(resolve));

async function run() {
  byId('process-btn').click();
  await tick();
}

// -------------------- TESTS --------------------
describe('OCR', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(ensureLanguages).mockResolvedValue(undefined);
    vi.mocked(Tesseract.createWorker).mockReturnValue(new Promise(() => {}));
    document.body.innerHTML = `
      <div id="ocr-options">
        <input id="lang-search" />
        <div id="lang-list">
          <input type="checkbox" class="lang-checkbox" value="eng" checked />
          <input type="checkbox" class="lang-checkbox" value="ind" checked />
        </div>
        <p id="selected-langs-display"></p>
        <input id="ocr-resolution" value="2" />
        <input id="ocr-binarize" type="checkbox" />
        <input id="ocr-whitelist" />
        <button id="process-btn"></button>
      </div>
      <div id="ocr-progress" class="hidden">
        <p id="progress-status"></p><div id="progress-bar"></div><pre id="progress-log"></pre>
      </div>
      <div id="ocr-results" class="hidden"></div>
    `;
    setupOcrTool();
  });

  afterEach(() => vi.restoreAllMocks());

  it('should start the packaged engine after the languages are there', async () => {
    let finish: () => void;
    vi.mocked(ensureLanguages).mockImplementation((_, onDownload) => {
      onDownload('ind');
      return new Promise((resolve) => (finish = resolve));
    });
    await run();
    expect(byId('progress-status').textContent).toContain('Indonesian');
    expect(Tesseract.createWorker).not.toHaveBeenCalled();

    finish();
    await tick();
    expect(ensureLanguages).toHaveBeenCalledWith(['eng', 'ind'], expect.any(Function));
    expect(Tesseract.createWorker).toHaveBeenCalledWith('eng+ind', 1, expect.objectContaining({
      workerPath: `/tesseract/${version}/worker.min.js`,
      corePath: `/tesseract/${version}`,
      workerBlobURL: false,
      cacheMethod: 'readOnly',
    }));
  });

  describe('when the tool is closed half-way', () => {
    const worker = { setParameters: vi.fn(), recognize: vi.fn(), terminate: vi.fn() };
    const getDocument = vi.fn();
    const close = () => (document.body.innerHTML = '');
    const render = vi.fn(() => ({ promise: Promise.resolve() }));

    beforeEach(() => {
      vi.stubGlobal('pdfjsLib', { getDocument });
      state.files = [new File(['scan'], 'scan.pdf')];
      vi.mocked(Tesseract.createWorker).mockResolvedValue(worker as unknown as Tesseract.Worker);
      HTMLCanvasElement.prototype.getContext = vi.fn();
      getDocument.mockReturnValue({
        promise: Promise.resolve({ numPages: 3, getPage: async () => ({ getViewport: () => ({ width: 1, height: 1 }), render }) }),
      });
    });

    afterEach(() => vi.unstubAllGlobals());

    it.each([
      ['succeeds', () => Promise.resolve()],
      ['fails', () => Promise.reject(new LanguageError('download', 'ind', 'offline'))],
    ])('should stop silently after a language download that %s', async (_, end) => {
      vi.mocked(ensureLanguages).mockImplementation(async () => {
        close();
        await end();
      });
      await run();
      expect(Tesseract.createWorker).not.toHaveBeenCalled();
      expect(showAlert).not.toHaveBeenCalled();
    });

    it('should stop the engine, without an alert over the next tool', async () => {
      worker.recognize.mockImplementation(async () => {
        close();
        throw new Error('stopped');
      });
      await run();
      await vi.waitFor(() => expect(worker.terminate).toHaveBeenCalledTimes(1));
      expect(worker.recognize).toHaveBeenCalledTimes(1);
      expect(showAlert).not.toHaveBeenCalled();
    });

    it('should not start with the next page', async () => {
      render.mockImplementationOnce(() => {
        close();
        return { promise: Promise.resolve() };
      });
      worker.recognize.mockResolvedValue({ data: { text: '' } });
      HTMLCanvasElement.prototype.toBlob = (callback) => callback(new Blob(['png']));
      await run();
      await vi.waitFor(() => expect(worker.terminate).toHaveBeenCalledTimes(1));
      expect(render).toHaveBeenCalledTimes(1);
    });

    it('should read the file that was picked, not one of the next tool', async () => {
      const picked = state.files[0];
      const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer');
      vi.mocked(ensureLanguages).mockImplementation(async () => void (state.files = [new File(['other'], 'other.pdf')]));
      await run();
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith(picked));
    });
  });

  it('should name a language that is not available and return to the options', async () => {
    vi.mocked(ensureLanguages).mockRejectedValue(new LanguageError('download', 'ind', 'offline'));
    await run();

    expect(showAlert).toHaveBeenCalledWith('Language Not Available', expect.stringContaining('Indonesian'));
    expect(isShown('ocr-options')).toBe(true);
    expect(isShown('ocr-progress')).toBe(false);
  });

  it.each([
    ['reports an error', () => vi.mocked(Tesseract.createWorker).mock.calls[0][2].errorHandler(new Error('bad language'))],
    ['cannot be loaded', null],
  ])('should not hang when the engine %s', async (_, reportError) => {
    if (!reportError) vi.mocked(Tesseract.createWorker).mockRejectedValue(new Error('missing file'));
    await run();
    reportError?.();
    await tick();

    expect(showAlert).toHaveBeenCalledWith('OCR Error', expect.any(String));
    expect(isShown('ocr-options')).toBe(true);
    expect(isShown('ocr-progress')).toBe(false);
  });
});
