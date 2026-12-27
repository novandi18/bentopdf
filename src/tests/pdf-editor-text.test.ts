import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { EditorSession } from '@/js/logic/pdf-editor';
import { setupTextEditing, type TextEditHost } from '@/js/logic/pdf-editor-text';
import { openEditClient, type EditClient } from '@/js/edit/edit-client';
import { EditError, type TextLine } from '@/js/edit/edit-engine';
import type { Edit, EditOutcome } from '@/js/edit/edit-session';
import { pickFont } from '@/js/config/editor-fonts';
import { applyTextLayer, inspectPdf, readStoredResult, removeTextLayers } from '@/js/ocr/pipeline';
import type { OcrLine, OcrPage, OcrResult, PageInfo } from '@/js/ocr/types';
import { toolTemplates } from '@/js/ui';
import { fetchFile } from '@/js/utils/helpers';

// -------------------- MOCKS --------------------
// The real one starts a worker with PDFium, which has tests of its own.
vi.mock('@/js/edit/edit-client', () => ({ openEditClient: vi.fn() }));
vi.mock('@/js/config/editor-fonts', () => ({ pickFont: vi.fn() }));
vi.mock('@/js/utils/helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/js/utils/helpers')>()),
  fetchFile: vi.fn(),
}));
vi.mock('@/js/ocr/pipeline', () => ({
  applyTextLayer: vi.fn(),
  removeTextLayers: vi.fn(),
  readStoredResult: vi.fn(),
  inspectPdf: vi.fn(),
}));

// -------------------- HELPERS --------------------
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const isShown = (id: string) => !byId(id).classList.contains('hidden');
const status = () => byId('editor-text-status').textContent;
const tick = () => new Promise(resolve => setTimeout(resolve));
const lineButtons = () => [...document.querySelectorAll<HTMLButtonElement>('.editor-text-line')];
const lineButton = (text: string) => lineButtons().find(button => button.title.includes(text));
const box = () => document.querySelector<HTMLInputElement>('.editor-text-box');
const press = (element: HTMLElement, key: string, more: KeyboardEventInit = {}) =>
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more }));

const IN_EDITOR = new Uint8Array([1]);
const WITHOUT_LAYER = new Uint8Array([2]);
const SAVED = new Uint8Array([3]);
const WITH_TEXT = new Uint8Array([4]);
const DONE = { status: 'done', font: 'own', squeezed: 1, isTooLong: false } as const;

const textLine = (index: number, text: string, y: number, more: Partial<TextLine> = {}): TextLine => ({
  index, text, box: { x: 72, y, width: text.length * 7, height: 14 }, baseline: y + 11, size: 14, color: [0, 0, 0], font: 'Helvetica',
  isBold: false, isItalic: false, isSerif: false, isMonospace: false, isHidden: false, ...more,
});

/** A line of a scan of 1200 by 1600 pixels, which is shown as a page of 600 by 800 points. */
const ocrLine = (text: string, top: number, confidence = 95): OcrLine => {
  const words = text.split(' ').map((word, index) => ({ text: word, confidence, box: { x0: 100 + index * 120, y0: top, x1: 200 + index * 120, y1: top + 40 } }));
  const right = words[words.length - 1].box.x1;
  return { words, box: { x0: 100, y0: top, x1: right, y1: top + 40 }, baseline: { x0: 100, y0: top + 32, x1: right, y1: top + 32 }, ascent: 28, paragraph: 0 };
};
const ocrPage = (pageIndex: number, lines: OcrLine[]): OcrPage =>
  ({ pageIndex, width: 1200, height: 1600, imageToPdf: [0.5, 0, 0, -0.5, 0, 800], lines, orientation: 0, skew: 0 });
const recognized = (...pages: OcrPage[]): OcrResult => ({ engine: 'tesseract', languages: ['eng'], pages, failed: [] });

/** An engine that keeps the lines of the pages as a list, and changes them as the real one would. */
function makeClient(pages: TextLine[][]) {
  let lines = structuredClone(pages);
  const history: TextLine[][][] = [];
  const renumber = () => lines.forEach(page => page.forEach((line, index) => { line.index = index; }));
  const client = {
    sizes: pages.map(() => ({ width: 600, height: 800 })),
    info: vi.fn(async () => ({ width: 600, height: 800, toView: [1, 0, 0, -1, 0, 800] as [number, number, number, number, number, number] })),
    render: vi.fn(async (_page: number, scale: number) => {
      const width = Math.round(600 * scale);
      const height = Math.round(800 * scale);
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    }),
    lines: vi.fn(async (page: number) => lines[page]),
    preview: vi.fn(async () => ({ outcome: { ...DONE, line: 0 } })),
    // The real one hands the bytes to its worker: they are gone from the page then.
    addFont: vi.fn(async (_key: string, bytes: ArrayBuffer) => { structuredClone(bytes, { transfer: [bytes] }); }),
    apply: vi.fn(async (edit: Edit): Promise<EditOutcome> => {
      history.push(structuredClone(lines));
      const page = lines[edit.page];
      let line = -1;
      if (edit.kind === 'line') {
        const { text, size, color } = edit.change;
        if (text) {
          page[edit.line] = { ...page[edit.line], text, ...(size && { size }), ...(color && { color }) };
          line = edit.line;
        } else {
          page.splice(edit.line, 1);
        }
      } else if (edit.kind === 'cover' && edit.cover.text) {
        line = page.push(textLine(0, edit.cover.text, edit.cover.from.y - 11, { font: 'NotoSerif', isSerif: true })) - 1;
      } else if (edit.kind === 'copy') {
        line = page.push({ ...lines[edit.from.page][edit.from.line] }) - 1;
      }
      renumber();
      return { ...DONE, font: edit.kind === 'cover' ? 'site' : 'own', line };
    }),
    undo: vi.fn(async () => {
      lines = history.pop() ?? lines;
      return 0;
    }),
    save: vi.fn(async () => SAVED),
    close: vi.fn(),
  };
  return client satisfies EditClient;
}

/** Tells the pages that they are in sight at once, as they are in a window that is large enough. */
const observers: { callback: IntersectionObserverCallback; seen: Element[] }[] = [];
class FakeObserver {
  private readonly record: (typeof observers)[number];
  constructor(callback: IntersectionObserverCallback) {
    this.record = { callback, seen: [] };
    observers.push(this.record);
  }
  observe(element: Element) {
    this.record.seen.push(element);
    queueMicrotask(() => this.record.callback([{ target: element, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver));
  }
  disconnect() {}
}

let controller: AbortController;
let client: ReturnType<typeof makeClient>;
let session: EditorSession & { [name in 'getBytes' | 'replaceDocument' | 'currentPage' | 'showPage']: ReturnType<typeof vi.fn> };
let host: TextEditHost & { [name in 'getResult' | 'setResult' | 'getPages' | 'mayChange' | 'confirm' | 'onEditing' | 'recognize']: ReturnType<typeof vi.fn> };
let failures: unknown[];

const LETTER = [[textLine(0, 'The meeting was opened at nine.', 90), textLine(1, 'Twenty members were present.', 114)], [textLine(0, 'Second page.', 90)]];

/** Opens the text editing on a PDF with these lines, and waits until its pages are drawn. */
async function open(pages: TextLine[][] = LETTER, expected = pages.flat().length) {
  client = makeClient(pages);
  vi.mocked(openEditClient).mockResolvedValue(client);
  setupTextEditing(host);
  byId('editor-text-start').click();
  await vi.waitFor(() => expect(lineButtons().length + document.querySelectorAll('.editor-text-hint').length).toBeGreaterThanOrEqual(expected || 1));
}

/** Types other text over a line, and saves it with the Enter key. */
async function retype(old: string, text: string) {
  lineButton(old).click();
  box().value = text;
  press(box(), 'Enter');
  await vi.waitFor(() => expect(byId('editor-text').getAttribute('aria-busy')).toBe('false'));
  await tick();
}

// -------------------- TESTS --------------------
describe('Changing text in the PDF editor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    observers.length = 0;
    failures = [];
    document.body.innerHTML = toolTemplates.edit();
    vi.stubGlobal('IntersectionObserver', FakeObserver);
    vi.stubGlobal('ImageData', class {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    });
    // The paper is white, and nothing is written on it.
    HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
      putImageData: vi.fn(),
      getImageData: (_x: number, _y: number, width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4).fill(255) }),
    })) as unknown as HTMLCanvasElement['getContext'];
    Element.prototype.scrollIntoView = vi.fn();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);

    controller = new AbortController();
    session = {
      file: new File(['%PDF'], 'Letter.pdf'),
      signal: controller.signal,
      getBytes: vi.fn(async () => IN_EDITOR),
      replaceDocument: vi.fn(async () => {}),
      captureArea: vi.fn(),
      currentPage: vi.fn(async () => 0),
      showPage: vi.fn(async () => {}),
      addButtons: vi.fn(async () => {}),
      onPage: vi.fn(() => () => {}),
      engine: new ArrayBuffer(8),
    };
    host = {
      session,
      getResult: vi.fn(() => null),
      setResult: vi.fn(),
      getPages: vi.fn(() => null),
      mayChange: vi.fn(async () => true),
      confirm: vi.fn(async () => true),
      work: async (task) => {
        try {
          await task(controller.signal);
        } catch (e) {
          failures.push(e);
        }
      },
      onEditing: vi.fn(),
      recognize: vi.fn(),
    };
    vi.mocked(inspectPdf).mockReturnValue({ isSigned: false, isEncrypted: false });
    vi.mocked(readStoredResult).mockResolvedValue(null);
    vi.mocked(removeTextLayers).mockResolvedValue(WITHOUT_LAYER);
    vi.mocked(applyTextLayer).mockImplementation(async (_, result) => ({ bytes: WITH_TEXT, written: [0], skipped: [], pages: result.pages }));
    vi.mocked(pickFont).mockReturnValue({ url: '/pdf-fonts/1/NotoSans-Regular.ttf' } as ReturnType<typeof pickFont>);
    vi.mocked(fetchFile).mockResolvedValue({ arrayBuffer: async () => new ArrayBuffer(600_000) } as Response);
  });

  afterEach(() => {
    controller.abort();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('opening and leaving', () => {
    it('should offer to change text once the editor is ready', () => {
      expect(isShown('editor-text-start')).toBe(false);
      setupTextEditing(host);
      expect(isShown('editor-text-start')).toBe(true);
      expect(isShown('editor-text')).toBe(false);
    });

    it('should show the pages with their lines in the place of the editor', async () => {
      session.currentPage.mockResolvedValue(1);
      await open();
      expect(openEditClient).toHaveBeenCalledWith(session.engine, IN_EDITOR);
      expect(host.onEditing).toHaveBeenCalledWith(true);
      expect(isShown('editor-text')).toBe(true);
      expect(document.querySelectorAll('.editor-text-page')).toHaveLength(2);
      expect(lineButtons().map(button => button.title)).toEqual(['The meeting was opened at nine.', 'Twenty members were present.', 'Second page.']);
      expect(lineButtons()[0].dataset.kind).toBe('pdf');
      expect(status()).toBe('Click a line of text to change it.');
      // Nothing was recognized on a scan, so there is nothing to choose about scans.
      expect(isShown('editor-text-scan')).toBe(false);
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(true);
      // It opens on the page that the editor showed.
      expect(document.querySelectorAll('.editor-text-page')[1].scrollIntoView).toHaveBeenCalled();
      // A second click does not open it twice.
      byId('editor-text-start').click();
      await tick();
      expect(openEditClient).toHaveBeenCalledTimes(1);
    });

    it('should not open a protected PDF', async () => {
      vi.mocked(inspectPdf).mockReturnValue({ isSigned: false, isEncrypted: true });
      setupTextEditing(host);
      byId('editor-text-start').click();
      await vi.waitFor(() => expect(failures).toHaveLength(1));
      expect((failures[0] as EditError).message).toMatch(/protected/);
      expect(openEditClient).not.toHaveBeenCalled();
      expect(isShown('editor-text')).toBe(false);
    });

    it('should leave at once when nothing was changed', async () => {
      await open();
      const view = document.querySelectorAll<HTMLElement>('.editor-text-page')[1];
      Object.defineProperty(view, 'offsetTop', { value: 500 });
      Object.defineProperty(view, 'offsetHeight', { value: 400 });
      byId('editor-text-pages').scrollTop = 450;
      byId('editor-text-done').click();
      await vi.waitFor(() => expect(isShown('editor-text')).toBe(false));
      expect(host.confirm).not.toHaveBeenCalled();
      expect(client.close).toHaveBeenCalled();
      expect(client.save).not.toHaveBeenCalled();
      expect(session.replaceDocument).not.toHaveBeenCalled();
      // The editor goes to the page that was looked at here.
      expect(session.showPage).toHaveBeenCalledWith(1);
      expect(host.onEditing).toHaveBeenLastCalledWith(false);
    });

    it('should ask before changes are lost', async () => {
      await open();
      await retype('opened at nine', 'The meeting was closed.');
      await retype('Twenty members', 'Nobody was present.');
      host.confirm.mockResolvedValueOnce(false);
      byId('editor-text-cancel').click();
      await vi.waitFor(() => expect(host.confirm).toHaveBeenCalledWith(expect.stringContaining('2 lines'), 'Discard the Changes?', 'Discard'));
      expect(isShown('editor-text')).toBe(true);

      byId('editor-text-cancel').click();
      await vi.waitFor(() => expect(isShown('editor-text')).toBe(false));
      expect(client.close).toHaveBeenCalled();
      expect(session.replaceDocument).not.toHaveBeenCalled();
    });

    it('should name one change as one', async () => {
      await open();
      await retype('opened at nine', 'The meeting was closed.');
      byId('editor-text-cancel').click();
      await vi.waitFor(() => expect(host.confirm).toHaveBeenCalledWith('You changed one line. Leaving now loses that change.', 'Discard the Changes?', 'Discard'));
    });

    it('should close the engine when the editor is closed', async () => {
      await open();
      controller.abort();
      expect(client.close).toHaveBeenCalled();
      expect(isShown('editor-text')).toBe(false);
    });

    it('should stop when the editor is closed while the PDF is opened', async () => {
      client = makeClient(LETTER);
      vi.mocked(openEditClient).mockImplementation(async () => {
        controller.abort();
        return client;
      });
      setupTextEditing(host);
      byId('editor-text-start').click();
      await vi.waitFor(() => expect(client.close).toHaveBeenCalled());
      expect(isShown('editor-text')).toBe(false);
    });
  });

  describe('changing a line of the PDF', () => {
    it('should write what was typed in the place of the line', async () => {
      await open();
      lineButton('opened at nine').click();
      expect(box().value).toBe('The meeting was opened at nine.');
      expect(status()).toMatch(/Enter saves/);
      box().value = '  The meeting   was closed at noon. ';
      box().dispatchEvent(new Event('input'));
      press(box(), 'Enter');
      await vi.waitFor(() => expect(status()).toBe('Changed.'));
      expect(client.apply).toHaveBeenCalledWith({ kind: 'line', page: 0, line: 0, change: { text: 'The meeting was closed at noon.' } });
      expect(box()).toBeNull();
      expect(lineButton('closed at noon')).toBeTruthy();
      expect(document.activeElement).toBe(lineButton('closed at noon'));
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(false);
    });

    it('should leave the line as it was with Escape, and when nothing was typed', async () => {
      await open();
      lineButton('opened at nine').click();
      box().value = 'Something else';
      press(box(), 'Escape');
      expect(box()).toBeNull();
      await retype('opened at nine', 'The meeting was opened at nine.');
      expect(client.apply).not.toHaveBeenCalled();
    });

    it('should save and go to the next line with Tab, and back with Shift and Tab', async () => {
      await open();
      lineButton('opened at nine').click();
      box().value = 'First.';
      press(box(), 'Tab');
      await vi.waitFor(() => expect(box()?.value).toBe('Twenty members were present.'));
      expect(client.apply).toHaveBeenCalledTimes(1);
      press(box(), 'Tab', { shiftKey: true });
      await vi.waitFor(() => expect(box()?.value).toBe('First.'));
      // There is no line before the first.
      press(box(), 'Tab', { shiftKey: true });
      await tick();
      expect(box()).toBeNull();
    });

    it('should keep what was typed when another part of the page is clicked', async () => {
      await open();
      lineButton('opened at nine').click();
      box().value = 'Kept.';
      box().blur();
      await vi.waitFor(() => expect(status()).toBe('Changed.'));
      expect(lineButton('Kept.')).toBeTruthy();
    });

    it('should save the line that is typed in when another line is clicked, and open that one', async () => {
      await open();
      lineButton('opened at nine').click();
      box().value = 'Kept.';
      const other = lineButton('Twenty members');
      const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
      other.dispatchEvent(down);
      // The click does not take the focus away: the line is saved by the click itself.
      expect(down.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(box()?.value).toBe('Twenty members were present.'));
      expect(client.apply).toHaveBeenCalledWith({ kind: 'line', page: 0, line: 0, change: { text: 'Kept.' } });
      expect(lineButton('Kept.')).toBeTruthy();

      // The click that a mouse makes after that opens nothing twice, and the other buttons of a mouse open nothing.
      other.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      press(box(), 'Escape');
      lineButton('Kept.').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 }));
      byId('editor-text-pages').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      expect(box()).toBeNull();
    });

    it('should not open the line that was clicked when saving took it away', async () => {
      await open();
      lineButton('Twenty members').click();
      box().value = '';
      // Removing the second line takes it from the list, and with it the place that was clicked.
      lineButton('opened at nine').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      await vi.waitFor(() => expect(box()?.value).toBe('The meeting was opened at nine.'));
      box().value = '';
      const gone = lineButton('opened at nine');
      client.lines.mockImplementationOnce(async () => []);
      gone.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
      await vi.waitFor(() => expect(byId('editor-text').getAttribute('aria-busy')).toBe('false'));
      await tick();
      expect(box()).toBeNull();
    });

    it('should save the line that is typed in before the PDF is handed over', async () => {
      await open();
      lineButton('opened at nine').click();
      box().value = 'Typed last.';
      byId('editor-text-done').click();
      await vi.waitFor(() => expect(session.replaceDocument).toHaveBeenCalledWith(SAVED, 0));
      expect(client.apply).toHaveBeenCalledWith({ kind: 'line', page: 0, line: 0, change: { text: 'Typed last.' } });
    });

    it('should drop what is typed with Cancel, and with Undo before anything else is taken back', async () => {
      await open();
      await retype('opened at nine', 'First change.');
      lineButton('Twenty members').click();
      box().value = 'Not kept.';
      byId('editor-text-undo').click();
      await tick();
      expect(status()).toBe('What was typed was not kept.');
      expect(box()).toBeNull();
      expect(client.undo).not.toHaveBeenCalled();
      // A line that was only opened is no change: the change before it is taken back.
      lineButton('Twenty members').click();
      byId('editor-text-undo').click();
      await vi.waitFor(() => expect(status()).toBe('The change was taken back.'));

      lineButton('Twenty members').click();
      box().value = 'Not kept either.';
      byId('editor-text-cancel').click();
      await vi.waitFor(() => expect(isShown('editor-text')).toBe(false));
      expect(client.apply).toHaveBeenCalledTimes(1);
      expect(host.confirm).not.toHaveBeenCalled();
    });

    it('should not save a line while the window is not in front', async () => {
      await open();
      lineButton('opened at nine').click();
      box().value = 'Not yet.';
      vi.mocked(document.hasFocus).mockReturnValue(false);
      box().blur();
      await tick();
      expect(client.apply).not.toHaveBeenCalled();
      expect(box()).not.toBeNull();
    });

    it('should remove a line that is left empty', async () => {
      await open();
      await retype('opened at nine', '  ');
      expect(status()).toBe('Removed.');
      expect(lineButtons()).toHaveLength(2);
    });

    it('should tell what was done to make the text fit', async () => {
      await open();
      client.apply.mockResolvedValueOnce({ ...DONE, squeezed: 0.9, line: 0 });
      await retype('opened at nine', 'Longer.');
      expect(status()).toBe('The letters were made a little narrower to fit the line.');
      client.apply.mockResolvedValueOnce({ ...DONE, squeezed: 0.85, isTooLong: true, line: 0 });
      await retype('opened at nine', 'Much longer.');
      expect(status()).toBe('The line is longer than its room, and may run over other text.');
    });

    it('should load a font of this site when the font of the line lacks a letter', async () => {
      await open();
      client.apply
        .mockResolvedValueOnce({ status: 'font', need: { group: 'latin', isBold: true, isItalic: false } })
        .mockResolvedValueOnce({ ...DONE, font: 'site', line: 0 });
      await retype('opened at nine', 'Zebra.');
      expect(pickFont).toHaveBeenCalledWith('latin', true, false);
      expect(fetchFile).toHaveBeenCalledWith('/pdf-fonts/1/NotoSans-Regular.ttf');
      expect(client.addFont).toHaveBeenCalledWith('latin-bold', expect.any(ArrayBuffer));
      expect(client.apply).toHaveBeenCalledTimes(2);
      expect(status()).toBe('The font of this line does not have all the letters, so the line is written with another font.');
    });

    it('should tell when a font makes the PDF much larger', async () => {
      await open();
      vi.mocked(fetchFile).mockResolvedValue({ arrayBuffer: async () => new ArrayBuffer(4_600_000) } as Response);
      client.apply
        .mockResolvedValueOnce({ status: 'font', need: { group: 'jp', isBold: false, isItalic: false } })
        .mockResolvedValueOnce({ ...DONE, font: 'site', line: 0 });
      await retype('opened at nine', '\u3053\u3093\u306b\u3061\u306f');
      expect(status()).toMatch(/written with another font\. The font makes the PDF about 5 MB larger\.$/);
    });

    it('should write with the plain font when a build has no serif font, and tell when it has no font at all', async () => {
      await open();
      vi.mocked(pickFont).mockReturnValueOnce(null);
      client.apply
        .mockResolvedValueOnce({ status: 'font', need: { group: 'serif', isBold: false, isItalic: true } })
        .mockResolvedValueOnce({ ...DONE, font: 'site', line: 0 });
      await retype('opened at nine', 'Zebra.');
      expect(pickFont).toHaveBeenLastCalledWith('latin', false, true);
      expect(client.addFont).toHaveBeenCalledWith('serif-regular-italic', expect.any(ArrayBuffer));

      vi.mocked(pickFont).mockReturnValue(null);
      client.apply.mockResolvedValueOnce({ status: 'font', need: { group: 'jp', isBold: false, isItalic: false } });
      await retype('Twenty members', '\u3053\u3093\u306b\u3061\u306f');
      expect(status()).toBe('The font of this line does not have all of these letters, and this app has no font that does.');
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(false);
      expect(lineButton('Twenty members')).toBeTruthy();
    });

    it('should tell why a change was not made', async () => {
      await open();
      client.apply.mockResolvedValueOnce({ status: 'refused', reason: 'letters', letters: '\u{1F600}\u{1F600}' });
      await retype('opened at nine', 'Smile \u{1F600}\u{1F600}');
      expect(status()).toBe('No font of this app has all of these letters: \u{1F600}');
      client.apply.mockResolvedValueOnce({ status: 'refused', reason: 'page' });
      await retype('opened at nine', 'Other.');
      expect(status()).toBe('This change would damage other parts of the page, so it was not made.');
      client.apply.mockResolvedValueOnce({ status: 'refused', reason: 'script' });
      await retype('opened at nine', '\u0645\u0631\u062d\u0628\u0627');
      expect(status()).toMatch(/letters join/);
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(true);
    });

    it('should tell when the engine fails, and go on', async () => {
      await open();
      client.apply.mockRejectedValueOnce(new EditError('line'));
      await retype('opened at nine', 'Other.');
      expect(status()).toBe('This line could not be changed.');
      client.apply.mockRejectedValueOnce(new Error('Out of memory'));
      await retype('opened at nine', 'Other.');
      expect(status()).toBe('The change could not be made.');
      await retype('opened at nine', 'Other.');
      expect(status()).toBe('Changed.');
    });

    it('should not offer to change text that it cannot write', async () => {
      await open([[textLine(0, 'Turned text', 90, { obstacle: 'direction' }), textLine(1, '\u0645\u0631\u062d\u0628\u0627', 120, { obstacle: 'script', isHidden: true })]]);
      expect(lineButton('turned').dataset.obstacle).toBe('direction');
      lineButtons()[0].click();
      expect(box()).toBeNull();
      expect(status()).toMatch(/turned, or not written from left to right/);
      // Text that is not drawn has no letters to shape: it can be typed over.
      lineButtons()[1].click();
      expect(box()).not.toBeNull();
      expect(status()).toMatch(/not drawn on the page/);
      expect(byId<HTMLSelectElement>('editor-text-font').disabled).toBe(true);
    });

    it('should take changes back and make them again, also with the keyboard', async () => {
      await open();
      await retype('opened at nine', 'First change.');
      await retype('Twenty members', 'Second change.');
      byId('editor-text-undo').click();
      await vi.waitFor(() => expect(status()).toBe('The change was taken back.'));
      expect(lineButton('Twenty members')).toBeTruthy();
      expect(client.undo).toHaveBeenCalledTimes(1);

      press(byId('editor-text'), 'z', { ctrlKey: true });
      await vi.waitFor(() => expect(lineButton('opened at nine')).toBeTruthy());
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(true);
      press(byId('editor-text'), 'y', { ctrlKey: true });
      await vi.waitFor(() => expect(status()).toBe('The change was made again.'));
      press(byId('editor-text'), 'Z', { ctrlKey: true, shiftKey: true });
      await vi.waitFor(() => expect(lineButton('Second change.')).toBeTruthy());
      expect(byId<HTMLButtonElement>('editor-text-redo').disabled).toBe(true);

      // Other keys do nothing, and nor do these while a line is typed in.
      press(byId('editor-text'), 'a', { ctrlKey: true });
      lineButton('First change.').click();
      press(box(), 'z', { ctrlKey: true });
      await tick();
      expect(client.undo).toHaveBeenCalledTimes(2);
    });

    it('should tell when a change cannot be made again', async () => {
      await open();
      await retype('opened at nine', 'First change.');
      byId('editor-text-undo').click();
      await vi.waitFor(() => expect(status()).toBe('The change was taken back.'));
      client.apply.mockResolvedValueOnce({ status: 'refused', reason: 'page' });
      byId('editor-text-redo').click();
      await vi.waitFor(() => expect(status()).toBe('The change could not be made again.'));
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(true);
    });

    it('should hand the changed PDF to the editor', async () => {
      await open();
      await retype('opened at nine', 'The meeting was closed.');
      byId('editor-text-done').click();
      await vi.waitFor(() => expect(session.replaceDocument).toHaveBeenCalledWith(SAVED, 0));
      expect(host.mayChange).toHaveBeenCalledWith(IN_EDITOR);
      // Nothing was recognized, so no recognized text is written.
      expect(applyTextLayer).not.toHaveBeenCalled();
      expect(client.close).toHaveBeenCalled();
      expect(isShown('editor-text')).toBe(false);
    });

    it('should stay open when a signed PDF is not to be changed', async () => {
      await open();
      await retype('opened at nine', 'The meeting was closed.');
      host.mayChange.mockResolvedValue(false);
      byId('editor-text-done').click();
      await tick();
      await tick();
      expect(client.save).not.toHaveBeenCalled();
      expect(isShown('editor-text')).toBe(true);
    });
  });

  describe('the font, the size and the color of a line', () => {
    const font = () => byId<HTMLSelectElement>('editor-text-font');
    const size = () => byId<HTMLInputElement>('editor-text-size');
    const color = () => byId<HTMLInputElement>('editor-text-color');

    it('should show the look of the line that is typed in', async () => {
      await open([[textLine(0, 'A heading', 90, { size: 20.04, color: [200, 30, 30], isSerif: true, isBold: true, isItalic: true })]]);
      expect(font().disabled).toBe(true);
      lineButton('A heading').click();
      expect([font().disabled, size().disabled, color().disabled]).toEqual([false, false, false]);
      expect(font().value).toBe('own');
      expect(size().value).toBe('20');
      expect(color().value).toBe('#c81e1e');
      expect(box().style.fontFamily).toMatch(/Times/);
      expect(box().style.fontWeight).toBe('700');
      expect(box().style.fontStyle).toBe('italic');
      press(box(), 'Escape');
      expect(font().disabled).toBe(true);
    });

    it('should change the look with the text, and only what was chosen', async () => {
      await open();
      lineButton('opened at nine').click();
      font().value = 'mono';
      font().dispatchEvent(new Event('change'));
      expect(box().style.fontFamily).toMatch(/monospace/);
      expect(document.activeElement).toBe(box());
      size().value = '18.5';
      size().dispatchEvent(new Event('input'));
      expect(size().value).toBe('18.5');
      // What is no size is not taken.
      size().value = '900';
      size().dispatchEvent(new Event('input'));
      size().value = '';
      size().dispatchEvent(new Event('input'));
      color().value = '#0000ff';
      color().dispatchEvent(new Event('input'));
      color().dispatchEvent(new Event('change'));
      expect(box().style.color).toBe('rgb(0, 0, 255)');
      box().value = 'Other text.';
      press(box(), 'Enter');
      await vi.waitFor(() => expect(status()).toBe('Changed.'));
      expect(client.apply).toHaveBeenCalledWith({
        kind: 'line', page: 0, line: 0, change: { text: 'Other text.', size: 18.5, color: [0, 0, 255], font: 'mono' },
      });
    });

    it('should change the look of a line whose text stays', async () => {
      await open();
      lineButton('opened at nine').click();
      size().value = '11';
      size().dispatchEvent(new Event('input'));
      press(size(), 'Enter');
      await vi.waitFor(() => expect(status()).toBe('Changed.'));
      expect(client.apply).toHaveBeenCalledWith({ kind: 'line', page: 0, line: 0, change: { text: 'The meeting was opened at nine.', size: 11 } });
    });

    it('should not tell of another font when that was chosen', async () => {
      await open();
      client.apply.mockResolvedValueOnce({ ...DONE, font: 'site', line: 0 });
      lineButton('opened at nine').click();
      font().value = 'serif';
      font().dispatchEvent(new Event('change'));
      press(box(), 'Enter');
      await vi.waitFor(() => expect(status()).toBe('Changed.'));
    });

    it('should be reached and left with the keyboard', async () => {
      await open();
      lineButton('opened at nine').click();
      press(box(), 'F6');
      expect(document.activeElement).toBe(font());
      // Enter chooses in the list of fonts, as in any list.
      press(font(), 'Enter');
      expect(box()).not.toBeNull();
      press(font(), 'Escape');
      expect(document.activeElement).toBe(box());
      expect(box()).not.toBeNull();
    });

    it('should keep the line open while its look is chosen, and save it when another part of the page is clicked', async () => {
      await open();
      lineButton('opened at nine').click();
      box().value = 'Kept.';
      size().focus();
      await tick();
      expect(box()).not.toBeNull();
      color().focus();
      await tick();
      box().focus();
      await tick();
      expect(client.apply).not.toHaveBeenCalled();
      color().focus();
      color().blur();
      await vi.waitFor(() => expect(status()).toBe('Changed.'));
      expect(lineButton('Kept.')).toBeTruthy();
      // With no line open, the bar does nothing.
      press(size(), 'Enter');
      size().dispatchEvent(new Event('input'));
      color().dispatchEvent(new Event('input'));
      font().dispatchEvent(new Event('change'));
      color().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await tick();
      expect(client.apply).toHaveBeenCalledTimes(1);
    });

    it('should show light letters on dark paper, and dark letters that could not be read as light', async () => {
      await open([[textLine(0, 'White on black', 90, { color: [255, 255, 255] }), textLine(1, 'Black on black', 120)]]);
      HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
        putImageData: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray([10, 10, 10, 255]) }),
      })) as unknown as HTMLCanvasElement['getContext'];
      lineButton('White on black').click();
      expect(box().style.background).toBe('rgb(10, 10, 10)');
      expect(box().style.color).toBe('rgb(255, 255, 255)');
      press(box(), 'Escape');
      lineButton('Black on black').click();
      expect(box().style.color).toBe('rgb(255, 255, 255)');
    });

    it('should type on white when the picture of the page cannot be read', async () => {
      await open();
      HTMLCanvasElement.prototype.getContext = vi.fn(() => { throw new Error('No picture'); }) as unknown as HTMLCanvasElement['getContext'];
      lineButton('opened at nine').click();
      expect(box().style.background).toBe('rgb(255, 255, 255)');
    });
  });

  describe('text that several pages share', () => {
    const SHARED = [[textLine(0, 'Harbor Trading', 60, { isInGroup: true })], [textLine(0, 'Harbor Trading', 60, { isInGroup: true })], [textLine(0, 'Harbor Trading', 60, { isInGroup: true })]];
    const copies: Edit[] = [1, 2].map(page => ({ kind: 'copy', page, from: { page: 0, line: 0 }, shift: { x: 0, y: 0 } }));
    const shared = { pages: [1, 2], edits: copies };

    it('should ask, and write the new text on the other pages too', async () => {
      await open(SHARED);
      client.apply.mockResolvedValueOnce({ ...DONE, line: 0, shared });
      await retype('Harbor Trading', 'Harbor Shipping');
      expect(host.confirm).toHaveBeenCalledWith(expect.stringContaining('2 other pages show'), 'Change It on All Pages?', 'Change on All');
      expect(client.apply).toHaveBeenCalledTimes(3);
      expect(client.apply).toHaveBeenLastCalledWith(copies[1]);
      expect(status()).toBe('Changed. On 3 pages.');

      // Taking it back takes back what was done to each page.
      byId('editor-text-undo').click();
      await vi.waitFor(() => expect(status()).toBe('The change was taken back.'));
      expect(client.undo).toHaveBeenCalledTimes(3);
      client.apply.mockClear();
      byId('editor-text-redo').click();
      await vi.waitFor(() => expect(status()).toBe('The change was made again.'));
      expect(client.apply).toHaveBeenCalledTimes(3);
    });

    it('should take the change back when it is not wanted on all pages', async () => {
      await open(SHARED);
      client.apply.mockResolvedValueOnce({ ...DONE, line: 0, shared: { pages: [1], edits: [copies[0]] } });
      host.confirm.mockResolvedValueOnce(false);
      await retype('Harbor Trading', 'Harbor Shipping');
      expect(host.confirm).toHaveBeenCalledWith(expect.stringContaining('one other page shows'), 'Change It on All Pages?', 'Change on All');
      expect(client.apply).toHaveBeenCalledTimes(1);
      expect(client.undo).toHaveBeenCalledTimes(1);
      expect(status()).toBe('Nothing was changed.');
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(true);
    });

    it('should take the change back when the text cannot be written on all pages', async () => {
      await open(SHARED);
      client.apply
        .mockResolvedValueOnce({ ...DONE, line: 0, shared })
        .mockResolvedValueOnce({ ...DONE, line: 0 })
        .mockResolvedValueOnce({ status: 'refused', reason: 'page' });
      await retype('Harbor Trading', 'Harbor Shipping');
      expect(client.undo).toHaveBeenCalledTimes(2);
      expect(status()).toBe('The text could not be written on all of the pages, so nothing was changed.');
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(true);
    });
  });

  describe('the recognized text of a scan', () => {
    const SCAN = () => recognized(ocrPage(0, [ocrLine('Five wizards signed', 200), ocrLine('Invoice 2O48 due', 300, 40)]));

    async function openScan(result = SCAN()) {
      host.getResult.mockReturnValue(result);
      await open([[]], 2);
      return result;
    }

    it('should show the recognized lines over the scan, without its hidden text', async () => {
      const result = await openScan();
      expect(removeTextLayers).toHaveBeenCalledWith(IN_EDITOR, [0]);
      expect(openEditClient).toHaveBeenCalledWith(session.engine, WITHOUT_LAYER);
      expect(readStoredResult).not.toHaveBeenCalled();
      expect(isShown('editor-text-scan')).toBe(true);
      expect(lineButtons().map(button => [button.dataset.kind, button.title])).toEqual([['ocr', 'Five wizards signed'], ['ocr', 'Invoice 2O48 due']]);
      // A scan of 1200 pixels on a page of 600 points, at half its size: a quarter of a pixel, and two pixels around it.
      expect(lineButtons()[0].style.left).toBe('23px');
      expect(lineButtons()[0].style.top).toBe('48px');
      // The words that the engine was not sure of are marked.
      expect(document.querySelectorAll('.editor-text-unsure')).toHaveLength(3);
      // What is changed here is a copy, until it is done.
      expect(result.pages[0].lines[0].words).toHaveLength(3);
    });

    it('should read the recognized words from the PDF when the editor does not know them', async () => {
      vi.mocked(readStoredResult).mockResolvedValue(SCAN());
      await open([[]], 2);
      expect(readStoredResult).toHaveBeenCalledWith(IN_EDITOR);
      expect(lineButtons()).toHaveLength(2);
    });

    it('should open the PDF as it is when no hidden text could be taken out', async () => {
      vi.mocked(removeTextLayers).mockResolvedValue(null);
      await openScan();
      expect(openEditClient).toHaveBeenCalledWith(session.engine, IN_EDITOR);
    });

    it('should paint over a line and write the new text on the page', async () => {
      await openScan();
      lineButton('Five wizards').click();
      expect(status()).toMatch(/painted over/);
      // As it will be written: on the paper, with the font for scans, at the size of the letters.
      expect(box().style.background).toBe('rgb(255, 255, 255)');
      expect(box().style.fontFamily).toMatch(/Times/);
      expect(byId<HTMLSelectElement>('editor-text-font').value).toBe('serif');
      expect(byId<HTMLSelectElement>('editor-text-font').querySelector<HTMLOptionElement>('[value="own"]').disabled).toBe(true);
      expect(Number(byId<HTMLInputElement>('editor-text-size').value)).toBeCloseTo(14 / 0.72, 1);
      box().value = 'Nine lawyers signed';
      press(box(), 'Enter');
      await vi.waitFor(() => expect(status()).toBe('Changed on the page.'));

      const [edit] = client.apply.mock.calls[0];
      expect(edit).toMatchObject({ kind: 'cover', page: 0, cover: { text: 'Nine lawyers signed', oldText: 'Five wizards signed', font: 'serif', from: { x: 50, y: 116 }, to: { x: 220, y: 116 } } });
      expect(edit).not.toHaveProperty('cover.color');
      // It is text of the PDF now, and no recognized line.
      expect(lineButtons().map(button => [button.dataset.kind, button.title])).toEqual([['pdf', 'Nine lawyers signed'], ['ocr', 'Invoice 2O48 due']]);

      byId('editor-text-undo').click();
      await vi.waitFor(() => expect(status()).toBe('The change was taken back.'));
      expect(lineButtons().map(button => button.title)).toEqual(['Five wizards signed', 'Invoice 2O48 due']);
      byId('editor-text-redo').click();
      await vi.waitFor(() => expect(status()).toBe('The change was made again.'));
      expect(lineButtons().map(button => button.dataset.kind)).toEqual(['pdf', 'ocr']);

      // At the end, the PDF is saved and the words of the other line are written into it.
      byId('editor-text-done').click();
      await vi.waitFor(() => expect(session.replaceDocument).toHaveBeenCalledWith(WITH_TEXT, 0));
      const [bytes, written, options] = vi.mocked(applyTextLayer).mock.calls[0];
      expect(bytes).toBe(SAVED);
      expect(written.pages[0].lines.map(line => line.words.map(word => word.text).join(' '))).toEqual(['Invoice 2O48 due']);
      expect(options).toEqual({ fixOrientation: false });
      expect(host.setResult).toHaveBeenCalledWith(expect.objectContaining({ engine: 'tesseract', pages: written.pages }));
    });

    it('should write with the look that was chosen, and keep the font for the next line', async () => {
      await openScan();
      lineButton('Five wizards').click();
      const font = byId<HTMLSelectElement>('editor-text-font');
      font.value = 'sans';
      font.dispatchEvent(new Event('change'));
      byId<HTMLInputElement>('editor-text-size').value = '16';
      byId<HTMLInputElement>('editor-text-size').dispatchEvent(new Event('input'));
      byId<HTMLInputElement>('editor-text-color').value = '#102030';
      byId<HTMLInputElement>('editor-text-color').dispatchEvent(new Event('input'));
      press(box(), 'Enter');
      await vi.waitFor(() => expect(status()).toBe('Changed on the page.'));
      expect(client.apply.mock.calls[0][0]).toMatchObject({ kind: 'cover', cover: { text: 'Five wizards signed', font: 'sans', size: 16, color: [16, 32, 48] } });

      lineButton('Invoice').click();
      expect(font.value).toBe('sans');
      expect(box().style.fontFamily).toMatch(/Arial/);
    });

    it('should tell what was done to make the text fit on the scan, and when a line was removed', async () => {
      await openScan();
      client.apply.mockResolvedValueOnce({ ...DONE, font: 'site', squeezed: 0.9, line: 0 });
      await retype('Five wizards', 'Five wizards signed it');
      expect(status()).toBe('Changed on the page. The letters were made a little narrower to fit the line.');
      client.apply.mockResolvedValueOnce({ ...DONE, font: 'site', squeezed: 0.85, isTooLong: true, line: 0 });
      await retype('Invoice', 'Invoice 2048 is due within thirty days');
      expect(status()).toBe('Changed on the page. The line is longer than its room, and may run over other text.');
    });

    it('should paint over a line that is left empty', async () => {
      await openScan();
      await retype('Five wizards', '');
      expect(status()).toBe('Removed from the page.');
      expect(lineButtons().map(button => button.title)).toEqual(['Invoice 2O48 due']);
    });

    it('should change only the hidden text when the new text cannot be written on the page', async () => {
      await openScan();
      client.apply.mockResolvedValueOnce({ status: 'refused', reason: 'script' });
      await retype('Five wizards', '\u0645\u0631\u062d\u0628\u0627');
      expect(status()).toBe('Text in this script cannot be written on the page here. Only the text that a search finds was changed.');
      expect(lineButtons()[0].dataset.kind).toBe('ocr');
      expect(lineButtons()[0].title).toBe('\u0645\u0631\u062d\u0628\u0627');

      client.apply.mockResolvedValueOnce({ status: 'refused', reason: 'letters', letters: '\u{1F600}' });
      await retype('Invoice', 'Invoice \u{1F600}');
      expect(status()).toMatch(/^No font of this app has all of these letters\. Only/);
      vi.mocked(pickFont).mockReturnValue(null);
      client.apply.mockResolvedValueOnce({ status: 'font', need: { group: 'serif', isBold: false, isItalic: false } });
      await retype('Invoice', 'Invoice 2048');
      expect(status()).toMatch(/^This app has no font to write this text on the page\. Only/);
    });

    it('should not change a scan when that would damage the page', async () => {
      await openScan();
      client.apply.mockResolvedValueOnce({ status: 'refused', reason: 'page' });
      await retype('Five wizards', 'Nine lawyers signed');
      expect(status()).toBe('This change would damage other parts of the page, so it was not made.');
      expect(lineButtons()[0].title).toBe('Five wizards signed');
      expect(byId<HTMLButtonElement>('editor-text-undo').disabled).toBe(true);
    });

    it('should change only what a search finds when that is chosen', async () => {
      await openScan();
      const mode = byId<HTMLSelectElement>('editor-text-scan-mode');
      mode.value = 'hidden';
      mode.dispatchEvent(new Event('change'));
      expect(status()).toMatch(/looks as before/);
      lineButton('Invoice').click();
      expect(status()).toMatch(/not drawn on the page/);
      // A note on the scan: this text has no look of its own.
      expect(box().style.background).toBe('rgb(254, 249, 195)');
      expect(byId<HTMLSelectElement>('editor-text-font').disabled).toBe(true);
      press(box(), 'F6');
      expect(document.activeElement).toBe(box());
      box().value = 'Invoice 2048 due';
      press(box(), 'Enter');
      await vi.waitFor(() => expect(status()).toBe('Changed. This text is not drawn: it is what a search finds.'));
      expect(client.apply).not.toHaveBeenCalled();
      expect(lineButton('Invoice 2048 due').dataset.kind).toBe('ocr');
      // The corrected word is not asked about again.
      expect(document.querySelectorAll('.editor-text-unsure')).toHaveLength(2);

      byId('editor-text-undo').click();
      await vi.waitFor(() => expect(lineButton('Invoice 2O48 due')).toBeTruthy());
      expect(client.undo).not.toHaveBeenCalled();
      byId('editor-text-redo').click();
      await vi.waitFor(() => expect(lineButton('Invoice 2048 due')).toBeTruthy());
      await retype('Five wizards', '');
      expect(status()).toBe('Removed.');
      expect(lineButtons()).toHaveLength(1);

      // The PDF itself was not changed: only the words are written into it anew.
      byId('editor-text-done').click();
      await vi.waitFor(() => expect(session.replaceDocument).toHaveBeenCalledWith(WITH_TEXT, 0));
      expect(client.save).not.toHaveBeenCalled();
      const [bytes, written] = vi.mocked(applyTextLayer).mock.calls[0];
      expect(bytes).toBe(WITHOUT_LAYER);
      expect(written.pages[0].lines).toHaveLength(1);
      expect(written.pages[0].lines[0].words[1]).toMatchObject({ text: '2048', corrected: true });

      mode.value = 'page';
      mode.dispatchEvent(new Event('change'));
      expect(status()).toMatch(/painted over/);
    });

    it('should offer to recognize a scan whose text is not known', async () => {
      host.getPages.mockReturnValue([{ pageIndex: 0, kind: 'scanned' }, { pageIndex: 1, kind: 'text' }, { pageIndex: 2, kind: 'mixed' }] as PageInfo[]);
      await open([[], [], []], 2);
      const hints = [...document.querySelectorAll<HTMLElement>('.editor-text-hint')];
      expect(hints).toHaveLength(2);
      expect(hints[0].textContent).toMatch(/This page is a scan/);
      hints[0].querySelector('button').click();
      await vi.waitFor(() => expect(host.recognize).toHaveBeenCalled());
      expect(isShown('editor-text')).toBe(false);
    });

    it('should stop before the PDF is handed over when the editor was closed meanwhile', async () => {
      await openScan();
      await retype('Five wizards', 'Nine lawyers signed');
      vi.mocked(applyTextLayer).mockImplementation(async (_, result) => {
        controller.abort();
        return { bytes: WITH_TEXT, written: [0], skipped: [], pages: result.pages };
      });
      byId('editor-text-done').click();
      await vi.waitFor(() => expect(applyTextLayer).toHaveBeenCalled());
      await tick();
      expect(session.replaceDocument).not.toHaveBeenCalled();
    });
  });

  describe('the pages', () => {
    it('should make the pages larger and smaller', async () => {
      await open();
      const zoom = () => byId('editor-text-zoom').textContent;
      // The smallest size, for a window that has no width here.
      expect(zoom()).toBe('50%');
      expect(byId<HTMLButtonElement>('editor-text-zoom-out').disabled).toBe(true);
      expect(document.querySelector<HTMLElement>('.editor-text-page').style.width).toBe('300px');
      client.render.mockClear();
      // The line that is typed in is saved first.
      lineButton('opened at nine').click();
      box().value = 'Typed before the zoom.';
      byId('editor-text-zoom-in').click();
      await vi.waitFor(() => expect(zoom()).toBe('67%'));
      expect(box()).toBeNull();
      expect(lineButton('Typed before the zoom.')).toBeTruthy();
      expect(document.querySelector<HTMLElement>('.editor-text-page').style.width).toBe('402px');
      // Both pages are drawn anew at the new size.
      await vi.waitFor(() => expect(client.render.mock.calls.filter(([, scale]) => scale === 0.67)).toHaveLength(2));
      byId('editor-text-zoom-out').click();
      byId('editor-text-zoom-out').click();
      expect(zoom()).toBe('50%');
      for (let step = 0; step < 9; step++) byId('editor-text-zoom-in').click();
      expect(zoom()).toBe('300%');
      expect(byId<HTMLButtonElement>('editor-text-zoom-in').disabled).toBe(true);
    });

    it('should free the picture of a page that is out of sight, and draw it again when it comes back', async () => {
      await open();
      const [observer] = observers;
      const [first] = observer.seen;
      const canvas = first.querySelector('canvas');
      expect(canvas.width).toBe(300);
      observer.callback([{ target: first, isIntersecting: false } as unknown as IntersectionObserverEntry], null);
      expect(canvas.width).toBe(0);
      expect(first.querySelectorAll('.editor-text-line')).toHaveLength(0);
      // Told twice, it is done once.
      observer.callback([{ target: first, isIntersecting: false } as unknown as IntersectionObserverEntry], null);
      observer.callback([{ target: first, isIntersecting: true } as unknown as IntersectionObserverEntry], null);
      await vi.waitFor(() => expect(first.querySelectorAll('.editor-text-line')).toHaveLength(2));
    });

    it('should go on when a page cannot be drawn', async () => {
      client = makeClient(LETTER);
      client.render.mockRejectedValueOnce(new Error('No memory'));
      vi.mocked(openEditClient).mockResolvedValue(client);
      setupTextEditing(host);
      byId('editor-text-start').click();
      await vi.waitFor(() => expect(lineButtons()).toHaveLength(1));
      expect(console.error).toHaveBeenCalledWith('Page 1 could not be drawn.', expect.any(Error));
    });

    it('should wait with Done for a change that is being made', async () => {
      await open();
      let finish: (outcome: EditOutcome) => void;
      client.apply.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      lineButton('opened at nine').click();
      box().value = 'Slow change.';
      press(box(), 'Enter');
      await tick();
      expect(byId('editor-text').getAttribute('aria-busy')).toBe('true');
      // A click on Done is not lost: a button that is turned off swallows it.
      expect(byId<HTMLButtonElement>('editor-text-done').disabled).toBe(false);
      byId('editor-text-done').click();
      // The buttons that are clicked after it do nothing: Done waits for the change, and then it is done.
      byId('editor-text-cancel').click();
      byId('editor-text-undo').click();
      await tick();
      expect(isShown('editor-text')).toBe(true);
      expect(client.save).not.toHaveBeenCalled();
      finish({ ...DONE, line: 0 });
      await vi.waitFor(() => expect(session.replaceDocument).toHaveBeenCalledWith(SAVED, 0));
      expect(host.confirm).not.toHaveBeenCalled();
      expect(client.undo).not.toHaveBeenCalled();
    });

    it('should open the line that was clicked while a change is made, after it', async () => {
      await open();
      let finish: (outcome: EditOutcome) => void;
      client.apply.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      lineButton('opened at nine').click();
      box().value = 'Slow change.';
      press(box(), 'Enter');
      await tick();
      lineButton('Twenty members').click();
      expect(box()).toBeNull();
      finish({ ...DONE, line: 0 });
      await vi.waitFor(() => expect(box()?.value).toBe('Twenty members were present.'));
    });

    it('should leave the focus in the line when a button of the bar is clicked', async () => {
      await open();
      const down = (element: Element) => {
        const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
        element.dispatchEvent(event);
        return event.defaultPrevented;
      };
      expect(down(byId('editor-text-done'))).toBe(true);
      expect(down(byId('editor-text-undo').firstElementChild ?? byId('editor-text-undo'))).toBe(true);
      // The lists and the fields of the bar need the focus themselves.
      expect(down(byId('editor-text-font'))).toBe(false);
      expect(down(byId('editor-text-size'))).toBe(false);
      expect(down(byId('editor-text-status'))).toBe(false);
    });
  });
});
