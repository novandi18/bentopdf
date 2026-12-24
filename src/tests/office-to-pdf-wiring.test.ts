import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

// Runs the real page markup, tool template and upload handler. Only the
// LibreOffice engine and pdf.js are replaced.
const convertDocument = vi.hoisted(() => {
  // Some of the tools create these as soon as they are imported.
  globalThis.Worker = class {} as any;
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => {};
  return vi.fn();
});

vi.mock('@/js/utils/libreoffice', () => ({
  ConversionError: class extends Error {},
  convertDocument,
  disposeLibreOffice: vi.fn(),
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({
    promise: Promise.resolve({
      numPages: 1,
      getPage: async () => ({ getViewport: () => ({ width: 595, height: 842 }) }),
      destroy: vi.fn(),
    }),
  }),
}));

describe('Office to PDF uploads', () => {
  it.each([
    ['word-to-pdf', 'report.docx', 'A single DOC, DOCX, ODT, or RTF file'],
    ['excel-to-pdf', 'report.xls', 'A single XLS, XLSX, XLSM, ODS, or CSV file'],
    ['powerpoint-to-pdf', 'report.ppt', 'A single PPT, PPTX, or ODP file'],
  ])('should convert after an upload to %s, and again when the same file is picked', async (toolId, fileName, hint) => {
    vi.clearAllMocks();
    vi.resetModules(); // The modules hold on to elements of the page.
    window.scrollTo = vi.fn();
    convertDocument.mockImplementation(async () => new Uint8Array(8));
    document.documentElement.innerHTML = readFileSync('index.html', 'utf8');
    const { setupToolInterface } = await import('@/js/handlers/toolSelectionHandler');

    setupToolInterface(toolId);
    const layout = document.getElementById('sheet-layout') as HTMLSelectElement;
    expect(Boolean(layout)).toBe(toolId === 'excel-to-pdf');
    if (layout) layout.value = 'file'; // The other layouts need a real workbook.
    expect(convertDocument).not.toHaveBeenCalled();
    expect(document.getElementById('drop-zone').textContent).toContain(hint);

    const input = document.getElementById('file-input') as HTMLInputElement;
    const file = new File(['content'], fileName);
    file.slice = () => ({ arrayBuffer: async () => new ArrayBuffer(4) }) as Blob; // jsdom cannot read files.
    let value = `C:\\fakepath\\${fileName}`;
    Object.defineProperty(input, 'value', { get: () => value, set: (next) => (value = next) });
    Object.defineProperty(input, 'files', { get: () => [file] });

    for (const count of [1, 2]) {
      input.dispatchEvent(new Event('change'));
      await vi.waitFor(() => {
        expect(convertDocument).toHaveBeenCalledTimes(count);
        expect(document.getElementById('loader-modal').classList.contains('hidden')).toBe(true);
      });
      expect(value).toBe(''); // Browsers only report the same file again once this is empty.
      expect(document.querySelectorAll('#office-preview-pages > div')).toHaveLength(1);
    }
    expect((document.getElementById('process-btn') as HTMLButtonElement).disabled).toBe(false);
  }, 30000);
});
