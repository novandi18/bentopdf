import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setupOfficeToPdfTool } from '@/js/logic/office-to-pdf';
import { downloadPreviewedPdf } from '@/js/utils/pdf-preview';
import type { OfficeToolId } from '@/js/logic/office-to-pdf';
import { ConversionError, convertDocument, disposeLibreOffice } from '@/js/utils/libreoffice';
import * as ui from '@/js/ui';
import * as helpers from '@/js/utils/helpers';
import * as spreadsheet from '@/js/utils/spreadsheet';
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
  convertDocument: vi.fn(),
  disposeLibreOffice: vi.fn(),
}));

vi.mock('@/js/utils/spreadsheet', () => ({ csvToXlsx: vi.fn(), fitColumns: vi.fn(), fitOdsColumns: vi.fn() }));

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
const isFocused = (id: string) => document.activeElement === byId(id);
const pageHolders = () => byId('pdf-preview-pages').children;
const canvasCount = () => document.querySelectorAll('#pdf-preview-pages canvas').length;

let notify: (isIntersecting: boolean, page: number) => void;
global.IntersectionObserver = vi.fn().mockImplementation((callback) => {
  notify = (isIntersecting, page) => callback([{ target: pageHolders()[page - 1], isIntersecting }]);
  return { observe: vi.fn(), disconnect: vi.fn() };
});

const ZIP = 'PK\x03\x04';
const OLD_OFFICE = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]);

/** Real files have bytes at the start that show what they are. */
function office(start: BlobPart, fileName: string) {
  const file = new File([start, 'content'], fileName);
  const { slice } = file;
  // jsdom cannot read a blob this way.
  file.slice = (...range) => Object.assign(slice.apply(file, range), { arrayBuffer: () => readBytes(slice.apply(file, range)) });
  return file;
}

const readBytes = (blob: Blob) => new Promise<ArrayBuffer>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as ArrayBuffer);
  reader.readAsArrayBuffer(blob);
});

function showTool(toolId: OfficeToolId, options = '') {
  document.body.innerHTML = `
    <div id="tool-interface">
      <button id="back-to-grid"></button>
      <input id="file-input" type="file" />
      <div id="${toolId}-options">
        ${options}
        <p id="pdf-preview-text"></p>
        <div id="pdf-preview-pages"></div>
      </div>
    </div>
  `;
}

async function upload(fileName: string) {
  state.files = [new File(['content'], fileName)];
  await setupOfficeToPdfTool('word-to-pdf');
}

// -------------------- TESTS --------------------
describe('Office to PDF tools', () => {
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
    vi.mocked(convertDocument).mockImplementation(async () => new Uint8Array(2048));
    showTool('word-to-pdf');
  });

  it('should preview every page of the converted document', async () => {
    await upload('report.docx');

    expect(byId('pdf-preview-text').textContent).toBe('2 pages, 2 KB');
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
    vi.mocked(convertDocument).mockRejectedValueOnce(new ConversionError('download', 'missing'));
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
    vi.mocked(convertDocument).mockImplementation(async () => {
      inertWhileConverting = byId('tool-interface').inert;
      return result();
    });
    await upload('report.docx');

    expect(inertWhileConverting).toBe(true);
    expect(byId('tool-interface').inert).toBe(false);
  });

  it('should download the PDF under the name of the document', async () => {
    await upload('Laporan v1.2 final.DOCX');
    downloadPreviewedPdf();

    const [blob, fileName] = vi.mocked(helpers.downloadFile).mock.calls[0];
    expect(fileName).toBe('Laporan v1.2 final.pdf');
    expect(blob.type).toBe('application/pdf');
    expect(blob.size).toBe(2048);
  });

  it.each(['photo.png', 'slides.pptx', 'no-extension'])('should reject the unsupported file %s', async (fileName) => {
    await upload(fileName);

    expect(ui.showAlert).toHaveBeenCalledWith('Unsupported File', expect.any(String));
    expect(convertDocument).not.toHaveBeenCalled();
    expect(isPanelHidden()).toBe(true);
  });

  it.each([
    ['download', 'Download Failed'],
    ['document', 'Could Not Open Document'],
    ['timeout', 'Conversion Took Too Long'],
    ['engine', 'Converter Stopped'],
    ['unsupported', 'Converter Not Available'],
  ] as const)('should explain a "%s" failure', async (reason, title) => {
    vi.mocked(convertDocument).mockRejectedValue(new ConversionError(reason, 'details'));
    await upload('report.docx');

    expect(ui.showAlert).toHaveBeenCalledWith(title, expect.any(String));
    expect(isPanelHidden()).toBe(true);
    expect(ui.hideLoader).toHaveBeenCalled();
  });

  it('should ask for HTTPS on an insecure page', async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
    vi.mocked(convertDocument).mockRejectedValue(new ConversionError('unsupported', 'details'));
    await upload('report.docx');

    expect(ui.showAlert).toHaveBeenCalledWith('Secure Connection Required', expect.stringContaining('HTTPS'));
  });

  it('should replace the result when another file is uploaded', async () => {
    await upload('first.docx');
    pdf.numPages = 1;
    await upload('second.odt');
    downloadPreviewedPdf();

    expect(pageHolders()).toHaveLength(1);
    expect(byId('pdf-preview-text').textContent).toBe('1 page, 2 KB');
    expect(pdf.destroy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(helpers.downloadFile).mock.calls[0][1]).toBe('second.pdf');
  });

  it('should not offer the previous PDF after a failed upload', async () => {
    await upload('first.docx');
    vi.mocked(convertDocument).mockRejectedValue(new ConversionError('document', 'details'));
    await upload('broken.docx');
    downloadPreviewedPdf();

    expect(helpers.downloadFile).not.toHaveBeenCalled();
  });

  it('should shut the converter down when the tool is closed', async () => {
    await upload('report.docx');
    byId('back-to-grid').click();

    expect(disposeLibreOffice).toHaveBeenCalledTimes(1);
    expect(pdf.destroy).toHaveBeenCalled();
  });

  it.each([
    ['word-to-pdf', 'DOC, DOCX, ODT, or RTF', 'Word'],
    ['excel-to-pdf', 'XLS, XLSX, XLSM, ODS, or CSV', 'Excel'],
    ['powerpoint-to-pdf', 'PPT, PPTX, or ODP', 'PowerPoint'],
  ] as const)('should name the formats and the program of %s', async (toolId, formats, app) => {
    showTool(toolId, '<select id="sheet-layout"><option value="file"></option></select>');
    state.files = [new File([''], 'photo.png')];
    await setupOfficeToPdfTool(toolId);
    expect(ui.showAlert).toHaveBeenCalledWith('Unsupported File', `Please upload a ${formats} file.`);

    vi.mocked(convertDocument).mockRejectedValue(new ConversionError('document', 'details'));
    state.files = [office(OLD_OFFICE, `locked.${{ Word: 'doc', Excel: 'xls', PowerPoint: 'ppt' }[app]}`)];
    await setupOfficeToPdfTool(toolId);
    expect(ui.showAlert).toHaveBeenLastCalledWith('Could Not Open Document', expect.stringContaining(`in ${app} and`));
  });

  describe('PowerPoint', () => {
    beforeEach(() => showTool('powerpoint-to-pdf'));

    async function convert(file: File) {
      state.files = [file];
      await setupOfficeToPdfTool('powerpoint-to-pdf');
    }

    it.each([
      ['deck.pptx', ZIP],
      ['deck.odp', ZIP],
      ['locked.pptx', OLD_OFFICE],
      ['deck.ppt', OLD_OFFICE],
    ])('should convert %s', async (name, start) => {
      const file = office(start, name);
      await convert(file);
      expect(vi.mocked(convertDocument).mock.calls).toEqual([[file, ui.showLoader]]);
      expect(byId('pdf-preview-text').textContent).toBe('2 pages, 2 KB');
    });

    it('should not print the raw contents of a file that is something else', async () => {
      await convert(office('<html>', 'deck.pptx'));
      expect(convertDocument).not.toHaveBeenCalled();
      expect(ui.showAlert).toHaveBeenCalledWith('Could Not Open Document', expect.any(String));
    });
  });

  describe('Excel', () => {
    const fitted = new Blob(['fitted']);
    const layout = () => byId('sheet-layout') as HTMLSelectElement;
    const conversions = () => vi.mocked(convertDocument).mock.calls.map(([file, , options]) => [file.name, options]);
    const toPdf = { language: 'id-ID' };
    const toXlsx = { format: 'xlsx', language: 'id-ID' };

    beforeEach(() => {
      vi.spyOn(navigator, 'language', 'get').mockReturnValue('id-ID');
      vi.mocked(spreadsheet.fitColumns).mockResolvedValue(fitted);
      vi.mocked(spreadsheet.fitOdsColumns).mockResolvedValue(fitted);
      showTool('excel-to-pdf', `
        <select id="sheet-layout">
          <option value="fit" selected></option><option value="landscape"></option><option value="file"></option>
        </select>`);
    });

    async function convert(file: File) {
      state.files = [file];
      await setupOfficeToPdfTool('excel-to-pdf');
    }

    async function chooseLayout(value: string) {
      layout().value = value;
      layout().focus();
      await layout().onchange(new Event('change'));
    }

    it.each(['book.xlsx', 'book.XLSM'])('should fit the columns of %s', async (name) => {
      const file = office(ZIP, name);
      await convert(file);
      expect(spreadsheet.fitColumns).toHaveBeenCalledWith(file, false);
      expect(conversions()).toEqual([['workbook.xlsx', toPdf]]);
    });

    it('should fit the columns of ODS files without making them XLSX files', async () => {
      const file = office(ZIP, 'book.ods');
      await convert(file);
      expect(spreadsheet.fitOdsColumns).toHaveBeenCalledWith(file, false);
      expect(conversions()).toEqual([['workbook.ods', toPdf]]);

      await chooseLayout('landscape');
      expect(spreadsheet.fitOdsColumns).toHaveBeenLastCalledWith(file, true);
    });

    it('should make an ODS file without page settings an XLSX file first', async () => {
      vi.mocked(spreadsheet.fitOdsColumns).mockResolvedValue(null);
      await convert(office(ZIP, 'book.ods'));
      expect(conversions()).toEqual([['book.ods', toXlsx], ['workbook.xlsx', toPdf]]);
    });

    it.each([
      ['book.xls', OLD_OFFICE],
      ['renamed.xlsx', OLD_OFFICE],
      ['renamed.ods', OLD_OFFICE],
      ['web-page.xls', '<html>'],
    ])('should make %s an XLSX file first', async (name, start) => {
      await convert(office(start, name));
      expect(conversions()).toEqual([[name, toXlsx], ['workbook.xlsx', toPdf]]);
    });

    it('should convert CSV files itself', async () => {
      vi.mocked(spreadsheet.csvToXlsx).mockResolvedValue(office(ZIP, 'made.xlsx'));
      const NativeFile = File;
      vi.stubGlobal('File', vi.fn(([data], name) => (data === fitted ? new NativeFile([data], name) : data)));
      const file = new NativeFile(['a;b'], 'data.csv');
      await convert(file);
      vi.unstubAllGlobals();

      expect(spreadsheet.csvToXlsx).toHaveBeenCalledWith(file);
      expect(conversions()).toEqual([['workbook.xlsx', toPdf]]);
      downloadPreviewedPdf();
      expect(vi.mocked(helpers.downloadFile).mock.calls[0][1]).toBe('data.pdf');
    });

    it('should not print the raw contents of a file that is something else', async () => {
      await convert(office('plain text', 'book.xlsx'));
      expect(convertDocument).not.toHaveBeenCalled();
      expect(ui.showAlert).toHaveBeenCalledWith('Could Not Open Document', expect.stringContaining('Excel'));
    });

    it('should convert the same file again when the layout changes', async () => {
      const file = office(ZIP, 'book.xlsx');
      await convert(file);
      expect(isFocused('file-input')).toBe(true);

      await chooseLayout('landscape');
      expect(spreadsheet.fitColumns).toHaveBeenLastCalledWith(file, true);
      expect(pageHolders()).toHaveLength(2); // Not added to the pages of the first result.
      expect(isFocused('sheet-layout')).toBe(true);

      vi.mocked(spreadsheet.fitColumns).mockClear();
      await chooseLayout('file');
      expect(spreadsheet.fitColumns).not.toHaveBeenCalled();
      expect(conversions().at(-1)).toEqual(['book.xlsx', toPdf]);

      await convert(office(ZIP, 'next.xlsx')); // Keeps the chosen layout.
      expect(conversions().at(-1)).toEqual(['next.xlsx', toPdf]);
    });

    it('should let the user pick another file when a layout cannot be converted', async () => {
      await convert(office(ZIP, 'book.xlsx'));
      vi.mocked(convertDocument).mockRejectedValueOnce(new ConversionError('engine', 'details'));
      await chooseLayout('landscape');

      expect(byId('excel-to-pdf-options').classList.contains('hidden')).toBe(true);
      expect(isFocused('file-input')).toBe(true);
    });
  });
});
