import { describe, it, expect, vi, beforeEach } from 'vitest';
import { downloadConvertedPdf, setupWordToPdfTool } from '@/js/logic/word-to-pdf';
import { ConversionError, convertToPdf, disposeLibreOffice } from '@/js/utils/libreoffice';
import * as ui from '@/js/ui';
import * as helpers from '@/js/utils/helpers';
import { state } from '@/js/state';
import { isOutdated } from '@/js/pwa';

// -------------------- MOCKS --------------------
const pdf = vi.hoisted(() => ({ numPages: 2, getPage: vi.fn(), destroy: vi.fn() }));

vi.mock('pdfjs-dist', () => ({
  getDocument: vi.fn(({ data }: { data: Uint8Array }) => {
    structuredClone(data.buffer, { transfer: [data.buffer] }); // pdf.js empties the buffer it is given.
    return { promise: Promise.resolve(pdf) };
  }),
}));

vi.mock('@/js/utils/libreoffice', () => ({
  ConversionError: class extends Error {
    constructor(public reason: string, message: string) {
      super(message);
    }
  },
  convertToPdf: vi.fn(),
  disposeLibreOffice: vi.fn(),
}));

vi.mock('@/js/pwa', () => ({ isOutdated: vi.fn() }));

vi.mock('@/js/ui', () => ({
  showLoader: vi.fn(),
  hideLoader: vi.fn(),
  showAlert: vi.fn(),
}));

vi.mock('@/js/utils/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/js/utils/helpers')>()),
  downloadFile: vi.fn(),
}));

// -------------------- HELPERS --------------------
const byId = (id: string) => document.getElementById(id);
const isPanelHidden = () => byId('word-to-pdf-options').classList.contains('hidden');
const pageHolders = () => byId('word-preview-pages').children;
const canvasCount = () => document.querySelectorAll('#word-preview-pages canvas').length;

let notify: (isIntersecting: boolean, page: number) => void;
global.IntersectionObserver = vi.fn().mockImplementation((callback) => {
  notify = (isIntersecting, page) => callback([{ target: pageHolders()[page - 1], isIntersecting }]);
  return { observe: vi.fn(), disconnect: vi.fn() };
});

async function upload(fileName: string) {
  state.files = [new File(['content'], fileName)];
  await setupWordToPdfTool();
}

// -------------------- TESTS --------------------
describe('Word to PDF Tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    pdf.numPages = 2;
    pdf.getPage.mockResolvedValue({
      getViewport: () => ({ width: 595, height: 842 }),
      render: vi.fn(() => ({ promise: Promise.resolve() })),
    });
    HTMLCanvasElement.prototype.getContext = vi.fn();
    vi.mocked(convertToPdf).mockImplementation(async () => new Uint8Array(2048));
    document.body.innerHTML = `
      <div id="tool-interface">
        <button id="back-to-grid"></button>
        <input id="file-input" type="file" />
        <div id="word-to-pdf-options">
          <p id="word-preview-text"></p>
          <div id="word-preview-pages"></div>
        </div>
      </div>
    `;
  });

  it('should preview every page of the converted document', async () => {
    await upload('report.docx');

    expect(byId('word-preview-text').textContent).toBe('2 pages, 2 KB');
    expect(pageHolders()).toHaveLength(2);
    expect((pageHolders()[0] as HTMLElement).getAttribute('aria-label')).toBe('Page 1');
    expect(isPanelHidden()).toBe(false);
    expect(ui.hideLoader).toHaveBeenCalled();
  });

  it.each([
    [true, 'Reload Needed'],
    [false, 'Download Failed'],
  ])('should ask to reload only when the version was replaced: %s', async (outdated, title) => {
    vi.mocked(isOutdated).mockReturnValueOnce(outdated);
    vi.mocked(convertToPdf).mockRejectedValueOnce(new ConversionError('download', 'missing'));
    await upload('report.docx');
    expect(ui.showAlert).toHaveBeenCalledWith(title, expect.any(String));
  });

  it('should only keep pages near the visible area rendered', async () => {
    await upload('report.docx');
    vi.useFakeTimers();
    notify(true, 1);
    await vi.advanceTimersByTimeAsync(300);
    expect(canvasCount()).toBe(1);

    notify(false, 1);
    expect(canvasCount()).toBe(0);
    vi.useRealTimers();
  });

  it('should not render pages that are only scrolled past', async () => {
    await upload('report.docx');
    pdf.getPage.mockClear();
    vi.useFakeTimers();
    notify(true, 2);
    await vi.advanceTimersByTimeAsync(50);
    notify(false, 2);
    await vi.advanceTimersByTimeAsync(300);
    vi.useRealTimers();

    expect(pdf.getPage).not.toHaveBeenCalled();
    expect(canvasCount()).toBe(0);
  });

  it.each([
    ['succeeds', async () => new Uint8Array(8)],
    ['fails', async () => { throw new ConversionError('document', 'details'); }],
  ])('should block the tool during a conversion and release it when that %s', async (_, result) => {
    let inertWhileConverting: boolean;
    vi.mocked(convertToPdf).mockImplementation(async () => {
      inertWhileConverting = byId('tool-interface').inert;
      return result();
    });
    await upload('report.docx');

    expect(inertWhileConverting).toBe(true);
    expect(byId('tool-interface').inert).toBe(false);
  });

  it('should download the PDF under the name of the document', async () => {
    await upload('Laporan v1.2 final.DOCX');
    downloadConvertedPdf();

    const [blob, fileName] = vi.mocked(helpers.downloadFile).mock.calls[0];
    expect(fileName).toBe('Laporan v1.2 final.pdf');
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBe(2048);
  });

  it.each(['photo.png', 'slides.pptx', 'no-extension'])('should reject the unsupported file %s', async (fileName) => {
    await upload(fileName);

    expect(ui.showAlert).toHaveBeenCalledWith('Unsupported File', expect.any(String));
    expect(convertToPdf).not.toHaveBeenCalled();
    expect(isPanelHidden()).toBe(true);
  });

  it.each([
    ['download', 'Download Failed'],
    ['document', 'Could Not Open Document'],
    ['timeout', 'Conversion Took Too Long'],
    ['engine', 'Converter Stopped'],
    ['unsupported', 'Converter Not Available'],
  ] as const)('should explain a "%s" failure', async (reason, title) => {
    vi.mocked(convertToPdf).mockRejectedValue(new ConversionError(reason, 'details'));
    await upload('report.docx');

    expect(ui.showAlert).toHaveBeenCalledWith(title, expect.any(String));
    expect(isPanelHidden()).toBe(true);
    expect(ui.hideLoader).toHaveBeenCalled();
  });

  it('should ask for HTTPS on an insecure page', async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    vi.mocked(convertToPdf).mockRejectedValue(new ConversionError('unsupported', 'details'));
    await upload('report.docx');

    expect(ui.showAlert).toHaveBeenCalledWith('Secure Connection Required', expect.stringContaining('HTTPS'));
  });

  it('should replace the result when another file is uploaded', async () => {
    await upload('first.docx');
    pdf.numPages = 1;
    await upload('second.odt');
    downloadConvertedPdf();

    expect(pageHolders()).toHaveLength(1);
    expect(byId('word-preview-text').textContent).toBe('1 page, 2 KB');
    expect(pdf.destroy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(helpers.downloadFile).mock.calls[0][1]).toBe('second.pdf');
  });

  it('should not offer the previous PDF after a failed upload', async () => {
    await upload('first.docx');
    vi.mocked(convertToPdf).mockRejectedValue(new ConversionError('document', 'details'));
    await upload('broken.docx');
    downloadConvertedPdf();

    expect(helpers.downloadFile).not.toHaveBeenCalled();
  });

  it('should shut the converter down when the tool is closed', async () => {
    await upload('report.docx');
    byId('back-to-grid').click();

    expect(disposeLibreOffice).toHaveBeenCalledTimes(1);
    expect(pdf.destroy).toHaveBeenCalled();
  });
});
