import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';

// Runs the real page markup, tool template and upload handler. Only the
// LibreOffice engine and pdf.js are replaced.
const convertToPdf = vi.hoisted(() => {
  // Some of the tools create these as soon as they are imported.
  globalThis.Worker = class {} as any;
  URL.createObjectURL = () => 'blob:mock';
  URL.revokeObjectURL = () => {};
  return vi.fn();
});

vi.mock('@/js/utils/libreoffice', () => ({
  ConversionError: class extends Error {},
  convertToPdf,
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

describe('Word to PDF upload', () => {
  it('should convert after an upload, and again when the same file is picked', async () => {
    window.scrollTo = vi.fn();
    convertToPdf.mockImplementation(async () => new Uint8Array(8));
    document.documentElement.innerHTML = readFileSync('index.html', 'utf8');
    const { setupToolInterface } = await import('@/js/handlers/toolSelectionHandler');

    setupToolInterface('word-to-pdf');
    expect(convertToPdf).not.toHaveBeenCalled();
    expect(document.getElementById('drop-zone').textContent).toContain('A single DOC, DOCX, ODT, or RTF file');

    const input = document.getElementById('file-input') as HTMLInputElement;
    let value = 'C:\\fakepath\\report.docx';
    Object.defineProperty(input, 'value', { get: () => value, set: (next) => (value = next) });
    Object.defineProperty(input, 'files', { get: () => [new File(['content'], 'report.docx')] });

    for (const count of [1, 2]) {
      input.dispatchEvent(new Event('change'));
      await vi.waitFor(() => {
        expect(convertToPdf).toHaveBeenCalledTimes(count);
        expect(document.getElementById('loader-modal').classList.contains('hidden')).toBe(true);
      });
      expect(value).toBe(''); // Browsers only report the same file again once this is empty.
      expect(document.querySelectorAll('#word-preview-pages > div')).toHaveLength(1);
    }
    expect((document.getElementById('process-btn') as HTMLButtonElement).disabled).toBe(false);
  }, 30000);
});
