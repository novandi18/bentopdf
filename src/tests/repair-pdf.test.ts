import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setupRepairTool } from '@/js/logic/repair-pdf';
import { QpdfFailure, repairPdf } from '@/js/utils/qpdf';
import { downloadPreviewedPdf } from '@/js/utils/pdf-preview';
import { downloadFile } from '@/js/utils/helpers';
import { hideLoader, showAlert } from '@/js/ui';
import { state } from '@/js/state';

// -------------------- MOCKS --------------------
const pdf = vi.hoisted(() => ({ numPages: 3, getPage: vi.fn(), destroy: vi.fn() }));
vi.mock('pdfjs-dist', () => ({ getDocument: vi.fn(() => ({ promise: Promise.resolve(pdf) })) }));
vi.mock('@/js/ui', () => ({ showLoader: vi.fn(), hideLoader: vi.fn(), showAlert: vi.fn() }));
vi.mock('@/js/pwa', () => ({ isOutdated: vi.fn() }));
vi.mock('@/js/utils/helpers', async (importActual) => ({
  ...(await importActual<typeof import('@/js/utils/helpers')>()),
  downloadFile: vi.fn(),
}));
vi.mock('@/js/utils/qpdf', async (importActual) => ({
  ...(await importActual<typeof import('@/js/utils/qpdf')>()),
  repairPdf: vi.fn(),
}));
vi.mock('@mssio/qpdf-wasm', () => ({}));

const byId = (id: string) => document.getElementById(id);
const text = () => byId('pdf-preview-text').textContent;
const isPanelHidden = () => byId('repair-pdf-options').classList.contains('hidden');
const finish = (wasDamaged: boolean, lostPages = 0) =>
  vi.mocked(repairPdf).mockImplementation(async () => ({ pdf: new Uint8Array(2048), wasDamaged, lostPages }));

// -------------------- TESTS --------------------
describe('Repair PDF', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    pdf.getPage.mockResolvedValue({ getViewport: () => ({ width: 595, height: 842 }) });
    pdf.numPages = 3;
    state.files = [new File(['%PDF'], 'report.pdf')];
    document.body.innerHTML = `
      <div id="tool-interface">
        <button id="back-to-grid"></button>
        <input id="file-input" type="file">
        <div id="repair-pdf-options" class="hidden">
          <p id="pdf-preview-text"></p>
          <div id="pdf-preview-pages"></div>
        </div>
      </div>
    `;
  });

  it.each([
    [false, 0, /^No damage was found\. 3 pages, 2 KB\.$/],
    [true, 0, /^Repaired\. 3 pages, 2 KB\. Please check/],
    [true, 1, /^Repaired\. 3 pages, 2 KB\. At least 1 page could not be recovered\. Please check/],
    [true, 4, /At least 4 pages could not be recovered/],
  ])('should describe the result (damaged: %s, lost pages: %i)', async (wasDamaged, lostPages, expected) => {
    finish(wasDamaged, lostPages);
    await setupRepairTool();
    expect(text()).toMatch(expected);
    expect(isPanelHidden()).toBe(false);
    expect(byId('pdf-preview-pages').children).toHaveLength(3);
    expect(hideLoader).toHaveBeenCalledTimes(1);

    downloadPreviewedPdf();
    const [blob, name] = vi.mocked(downloadFile).mock.calls[0];
    expect([blob.size, blob.type, name]).toEqual([2048, 'application/pdf', 'repaired-report.pdf']);
  });

  it('should still show the other pages when one cannot be read', async () => {
    finish(true);
    pdf.getPage.mockRejectedValueOnce(new Error('bad page'));
    await setupRepairTool();
    expect(byId('pdf-preview-pages').children).toHaveLength(3);
    expect(showAlert).not.toHaveBeenCalled();
  });

  it.each([
    [new QpdfFailure('document', ''), 'Could Not Repair PDF'],
    [new QpdfFailure('password', ''), 'Protected PDF'],
    [new QpdfFailure('load', ''), 'Download Failed'],
    [new Error('unexpected'), 'Could Not Repair PDF'],
  ])('should explain failure %#, and drop the previous result', async (error, title) => {
    finish(true);
    await setupRepairTool();
    vi.mocked(repairPdf).mockRejectedValue(error);
    await setupRepairTool();

    expect(vi.mocked(showAlert).mock.calls.map(([shown]) => shown)).toEqual([title]);
    expect(isPanelHidden()).toBe(true);
    expect(byId('pdf-preview-pages').children).toHaveLength(0);
    expect(byId('tool-interface').inert).toBe(false);
    downloadPreviewedPdf();
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it('should block the tool while it is working', async () => {
    let wasInert: boolean;
    vi.mocked(repairPdf).mockImplementation(async () => {
      wasInert = byId('tool-interface').inert;
      return { pdf: new Uint8Array(1), wasDamaged: false, lostPages: 0 };
    });
    await setupRepairTool();
    expect(wasInert).toBe(true);
    expect(byId('tool-interface').inert).toBe(false);
  });

  it('should drop the result when the tool is closed', async () => {
    finish(true);
    await setupRepairTool();
    byId('back-to-grid').click();
    expect(pdf.destroy).toHaveBeenCalled();
    downloadPreviewedPdf();
    expect(downloadFile).not.toHaveBeenCalled();
  });
});
