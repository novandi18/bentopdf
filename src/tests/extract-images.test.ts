import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef } from 'pdf-lib';
import JSZip from 'jszip';
import {
  buildImagePdf,
  collectImages,
  extractImages,
  getExtractionMode,
  setupExtractImagesTool,
} from '@/js/logic/extract-images';
import * as ui from '@/js/ui';
import * as helpers from '@/js/utils/helpers';
import { state } from '@/js/state';

// -------------------- MOCKS --------------------
const { renderPage } = vi.hoisted(() => ({ renderPage: vi.fn() }));

vi.mock('pdfjs-dist', () => ({
  getDocument: vi.fn(() => ({
    promise: Promise.resolve({
      getPage: vi.fn(async () => ({
        getViewport: () => ({ width: 100, height: 100 }),
        render: renderPage,
        cleanup: vi.fn(),
      })),
      destroy: vi.fn(),
    }),
  })),
}));

vi.mock('@/js/ui', () => ({
  showLoader: vi.fn(),
  hideLoader: vi.fn(),
  showAlert: vi.fn(),
}));

vi.mock('@/js/utils/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/js/utils/helpers')>()),
  downloadFile: vi.fn(),
}));

let canvasAlpha = 255;
HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
  getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, canvasAlpha]) }),
})) as any;
HTMLCanvasElement.prototype.toBlob = function (callback: BlobCallback) {
  callback(new Blob(['png'], { type: 'image/png' }));
};
URL.createObjectURL = vi.fn(() => 'blob:mock');
URL.revokeObjectURL = vi.fn();

// -------------------- HELPERS --------------------
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

function addImage(doc: PDFDocument, overrides: Record<string, any> = {}) {
  const dict = doc.context.obj({
    Type: 'XObject',
    Subtype: 'Image',
    Width: 200,
    Height: 100,
    BitsPerComponent: 8,
    ColorSpace: 'DeviceRGB',
    Filter: 'DCTDecode',
    ...overrides,
  }) as PDFDict;
  return doc.context.register(PDFRawStream.of(dict, JPEG_BYTES));
}

function addForm(doc: PDFDocument, xObjects: Record<string, PDFRef>) {
  const dict = doc.context.obj({
    Type: 'XObject',
    Subtype: 'Form',
    Resources: { XObject: xObjects },
  }) as PDFDict;
  return doc.context.register(PDFRawStream.of(dict, new Uint8Array()));
}

function addPageWith(doc: PDFDocument, ...refs: PDFRef[]) {
  const page = doc.addPage();
  refs.forEach((ref) => page.node.newXObject('X', ref));
  return page;
}

function renderToolMarkup() {
  document.body.innerHTML = `
    <button id="back-to-grid"></button>
    <div id="extract-images-options">
      <input id="min-size-slider" type="range" min="0" max="500" step="10" value="50" />
      <span id="min-size-value"></span>
      <p id="extracted-images-text"></p>
      <input id="select-all-images" type="checkbox" />
      <div id="extracted-images-grid"></div>
      <p id="no-visible-images" hidden></p>
      <button id="process-btn"></button>
    </div>
  `;
}

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const cardCheckboxes = () =>
  Array.from(document.querySelectorAll<HTMLInputElement>('#extracted-images-grid input'));

async function openTool(doc: PDFDocument, fileName = 'report.pdf') {
  state.pdfDoc = doc;
  state.files = [new File([], fileName)];
  await setupExtractImagesTool();
}

// -------------------- TESTS --------------------
describe('Extract Images Tool', () => {
  let doc: PDFDocument;

  beforeEach(async () => {
    vi.clearAllMocks();
    canvasAlpha = 255;
    renderPage.mockReturnValue({ promise: Promise.resolve() });
    renderToolMarkup();
    doc = await PDFDocument.create();
  });

  describe('collectImages', () => {
    it('should list images with their page and dimensions', () => {
      addPageWith(doc);
      const ref = addImage(doc);
      addPageWith(doc, ref);

      expect(collectImages(doc)).toEqual([
        expect.objectContaining({ ref, pageNum: 2, width: 200, height: 100 }),
      ]);
    });

    it('should list an image shared by several pages once', () => {
      const logo = addImage(doc);
      addPageWith(doc, logo);
      addPageWith(doc, logo, addImage(doc));

      expect(collectImages(doc).map((image) => image.pageNum)).toEqual([1, 2]);
    });

    it('should find images nested in form XObjects', () => {
      const ref = addImage(doc);
      addPageWith(doc, addForm(doc, { Inner: addForm(doc, { Img: ref }) }));

      expect(collectImages(doc).map((image) => image.ref)).toEqual([ref]);
    });

    it('should find images used by tiling patterns', () => {
      const ref = addImage(doc);
      const pattern = doc.context.register(
        PDFRawStream.of(
          doc.context.obj({ PatternType: 1, Resources: { XObject: { Img: ref } } }) as PDFDict,
          new Uint8Array()
        )
      );
      const page = doc.addPage();
      page.node.Resources().set(PDFName.of('Pattern'), doc.context.obj({ P1: pattern }));

      expect(collectImages(doc).map((image) => image.ref)).toEqual([ref]);
    });

    it('should not loop on forms that reference each other', () => {
      const image = addImage(doc);
      const secondRef = doc.context.nextRef();
      const first = addForm(doc, { Next: secondRef });
      const second = addForm(doc, { Back: first, Img: image });
      doc.context.assign(secondRef, doc.context.lookup(second));
      addPageWith(doc, first);

      expect(collectImages(doc)).toHaveLength(1);
    });

    it('should return nothing for a document without images', () => {
      addPageWith(doc);
      expect(collectImages(doc)).toEqual([]);
    });
  });

  describe('getExtractionMode', () => {
    const modeOf = (overrides: Record<string, any>) =>
      getExtractionMode((doc.context.lookup(addImage(doc, overrides)) as PDFRawStream).dict);
    const iccProfile = (components: number) => [
      'ICCBased',
      doc.context.register(doc.context.stream('', { N: components })),
    ];

    it.each([
      ['RGB', { ColorSpace: 'DeviceRGB' }],
      ['gray', { ColorSpace: 'DeviceGray' }],
      ['calibrated RGB', { ColorSpace: ['CalRGB', {}] }],
      ['single-entry filter array', { Filter: ['DCTDecode'] }],
      ['default Decode array', { Decode: [0, 1, 0, 1, 0, 1] }],
    ])('should keep the original JPEG: %s', (_, overrides) => {
      expect(modeOf(overrides)).toBe('jpg');
    });

    it('should keep the original JPEG only for gray and RGB ICC profiles', () => {
      expect(modeOf({ ColorSpace: iccProfile(1) })).toBe('jpg');
      expect(modeOf({ ColorSpace: iccProfile(3) })).toBe('jpg');
      expect(modeOf({ ColorSpace: iccProfile(4) })).toBe('png');
    });

    it.each([
      ['CMYK', { ColorSpace: 'DeviceCMYK' }],
      ['soft mask', { SMask: PDFRef.of(999) }],
      ['color key mask', { Mask: [0, 10, 0, 10, 0, 10] }],
      ['inverted Decode array', { Decode: [1, 0, 1, 0, 1, 0] }],
      ['untransformed RGB samples', { DecodeParms: { ColorTransform: 0 } }],
      ['chained filters', { Filter: ['FlateDecode', 'DCTDecode'] }],
      ['Flate', { Filter: 'FlateDecode' }],
      ['CCITT fax', { Filter: 'CCITTFaxDecode' }],
    ])('should render to PNG: %s', (_, overrides) => {
      expect(modeOf(overrides)).toBe('png');
    });

    it('should keep the original JPEG 2000 data', () => {
      expect(modeOf({ Filter: 'JPXDecode' })).toBe('jp2');
    });
  });

  describe('buildImagePdf', () => {
    it('should create one page per image at the native image size', async () => {
      addPageWith(doc, addImage(doc), addImage(doc, { Width: 30, Height: 40 }));
      const result = await PDFDocument.load(await buildImagePdf(doc, collectImages(doc)));

      expect(result.getPages().map((page) => page.getSize())).toEqual([
        { width: 200, height: 100 },
        { width: 30, height: 40 },
      ]);
      expect(collectImages(result)).toHaveLength(2);
    });
  });

  describe('setupExtractImagesTool', () => {
    it('should show every image selected and hide the small ones', async () => {
      addPageWith(doc, addImage(doc), addImage(doc, { Filter: 'FlateDecode' }), addImage(doc, { Height: 20 }));
      await openTool(doc);

      expect(byId('extracted-images-text').textContent).toBe('Found 3 images. 2 selected, 1 hidden by size.');
      expect(cardCheckboxes().map((box) => box.closest('label').hidden)).toEqual([false, false, true]);
      expect(byId<HTMLInputElement>('select-all-images').checked).toBe(true);
      expect(byId('extract-images-options').classList.contains('hidden')).toBe(false);
      expect(ui.hideLoader).toHaveBeenCalled();
    });

    it('should tell the user when there are no images', async () => {
      addPageWith(doc);
      await openTool(doc);

      expect(ui.showAlert).toHaveBeenCalledWith('No Images Found', expect.any(String));
      expect(byId('extract-images-options').classList.contains('hidden')).toBe(true);
    });

    it('should skip unreadable images and report how many', async () => {
      canvasAlpha = 0;
      addPageWith(doc, addImage(doc), addImage(doc, { Filter: 'FlateDecode' }));
      await openTool(doc);

      expect(byId('extracted-images-text').textContent).toBe(
        'Found 1 image. 1 selected. 1 could not be read and was skipped.'
      );
    });

    it('should continue when rendering one image fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      renderPage.mockReturnValueOnce({ promise: Promise.reject(new Error('broken')) });
      addPageWith(doc, addImage(doc, { Filter: 'FlateDecode' }), addImage(doc, { Filter: 'FlateDecode' }));
      await openTool(doc);

      expect(cardCheckboxes()).toHaveLength(1);
      warn.mockRestore();
    });

    it('should replace the results of the previous file', async () => {
      addPageWith(doc, addImage(doc), addImage(doc));
      await openTool(doc);
      vi.mocked(URL.revokeObjectURL).mockClear();

      const other = await PDFDocument.create();
      addPageWith(other, addImage(other));
      await openTool(other);

      expect(cardCheckboxes()).toHaveLength(1);
      expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    });

    it('should update the selection from the slider and select-all', async () => {
      addPageWith(doc, addImage(doc), addImage(doc, { Width: 400, Height: 400 }));
      await openTool(doc);
      const slider = byId<HTMLInputElement>('min-size-slider');
      const selectAll = byId<HTMLInputElement>('select-all-images');
      const button = byId<HTMLButtonElement>('process-btn');

      cardCheckboxes()[0].click();
      expect(selectAll.indeterminate).toBe(true);

      selectAll.checked = false;
      selectAll.dispatchEvent(new Event('change'));
      expect(cardCheckboxes().some((box) => box.checked)).toBe(false);
      expect(button.disabled).toBe(true);

      slider.value = '500';
      slider.dispatchEvent(new Event('input'));
      expect(byId('no-visible-images').hidden).toBe(false);
      expect(selectAll.disabled).toBe(true);
    });
  });

  describe('extractImages', () => {
    it('should download a single image with its original bytes', async () => {
      addPageWith(doc, addImage(doc));
      await openTool(doc, 'My Report.PDF');
      await extractImages();

      const [blob, fileName] = vi.mocked(helpers.downloadFile).mock.calls[0];
      expect(fileName).toBe('My Report_p1_1.jpg');
      expect(blob.type).toBe('image/jpeg');
      expect(blob.size).toBe(JPEG_BYTES.length);
    });

    it('should zip only the images that are selected and visible', async () => {
      const file = vi.spyOn(JSZip.prototype, 'file').mockReturnThis();
      vi.spyOn(JSZip.prototype, 'generateAsync').mockResolvedValue(new Blob() as any);
      addPageWith(doc, addImage(doc), addImage(doc), addImage(doc, { Height: 20 }));
      addPageWith(doc, addImage(doc, { Filter: 'FlateDecode' }));
      await openTool(doc);
      cardCheckboxes()[1].click();
      await extractImages();

      expect(file.mock.calls.map(([name]) => name)).toEqual(['report_p1_1.jpg', 'report_p2_1.png']);
      expect(helpers.downloadFile).toHaveBeenCalledWith(expect.any(Blob), 'report-images.zip');
    });

    it('should ask for a selection when nothing is selected', async () => {
      addPageWith(doc, addImage(doc));
      await openTool(doc);
      cardCheckboxes()[0].click();
      await extractImages();

      expect(ui.showAlert).toHaveBeenCalledWith('No Images Selected', expect.any(String));
      expect(helpers.downloadFile).not.toHaveBeenCalled();
    });
  });
});
