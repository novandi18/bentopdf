import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { openPdfEditor } from '@/js/logic/pdf-editor';
import type { EditorSession } from '@/js/logic/pdf-editor';
import { setupEditorOcr } from '@/js/logic/pdf-editor-ocr';
import { isOutdated } from '@/js/pwa';
import { showAlert } from '@/js/ui';

// -------------------- MOCKS --------------------
const init = vi.hoisted(() => vi.fn());
vi.mock('@embedpdf/snippet', () => ({ default: { init } }));
vi.mock('@embedpdf/snippet/dist/pdfium.wasm?url', () => ({ default: '/assets/pdfium.wasm' }));
vi.mock('@/js/ui', () => ({ showAlert: vi.fn() }));
vi.mock('@/js/pwa', () => ({ isOutdated: vi.fn() }));
vi.mock('@/js/logic/pdf-editor-ocr', () => ({ setupEditorOcr: vi.fn() }));

const byId = (id: string) => document.getElementById(id);
const isShown = () => !byId('embed-pdf-wrapper').classList.contains('hidden');
const file = new File(['%PDF'], 'report.pdf');

// Vite sends this event when a script that is loaded later is missing.
const reportMissingScript = () =>
  window.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload: new Error('worker-engine.js') }));

// -------------------- TESTS --------------------
describe('PDF Editor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('\0asm')));
    vi.mocked(isOutdated).mockReturnValue(false);
    let count = 0;
    URL.createObjectURL = vi.fn(() => `blob:${++count}`);
    URL.revokeObjectURL = vi.fn();
    document.body.innerHTML = `
      <button id="back-to-grid"></button>
      <div id="embed-pdf-wrapper" class="hidden"><div id="embed-pdf-container">old editor</div></div>
    `;
  });

  afterEach(() => {
    byId('back-to-grid').click(); // Closes the editor.
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should open the file in the dark theme, without asking other servers for anything', async () => {
    await openPdfEditor(file);

    const options = init.mock.calls[0][0];
    expect(options).toMatchObject({
      target: byId('embed-pdf-container'),
      src: 'blob:1',
      wasmUrl: 'blob:2',
      theme: { preference: 'dark' },
    });
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe('/assets/pdfium.wasm');
    expect(options.fonts.ui.stylesheetUrl).toBeNull();
    expect(options.fonts.signature.stylesheetUrl).toBeNull();
    // Sharp enough to recognize the text in an area that is captured.
    expect(options.capture).toEqual({ scale: 3 });
    expect(byId('embed-pdf-container').textContent).toBe('');
    expect(isShown()).toBe(true);
  });

  it('should free the previous file, and the last one when the tool closes', async () => {
    const freed = () => vi.mocked(URL.revokeObjectURL).mock.calls.flat();
    await openPdfEditor(file);
    await openPdfEditor(file);
    expect(freed()).toEqual(['blob:1', 'blob:2']);

    byId('back-to-grid').click();
    expect(freed()).toEqual(['blob:1', 'blob:2', 'blob:3', 'blob:4']);
  });

  it('should not start when the tool was closed while the editor was loading', async () => {
    const opening = openPdfEditor(file);
    byId('back-to-grid').click();
    await opening;
    expect(init).not.toHaveBeenCalled();
    expect(showAlert).not.toHaveBeenCalled();
  });

  it.each([
    ['cannot be downloaded', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['is missing', async () => new Response('', { status: 404 })],
    ['is a web page', async () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } })],
  ])('should not show an endless spinner when its engine %s', async (_, response) => {
    vi.mocked(fetch).mockImplementation(response);
    await openPdfEditor(file);

    expect(init).not.toHaveBeenCalled();
    expect(showAlert).toHaveBeenCalledWith('Could Not Open the Editor', expect.stringContaining('check your connection'));
    expect(isShown()).toBe(false);
  });

  it('should not show an endless spinner when a script of the engine is missing', async () => {
    await openPdfEditor(file);
    reportMissingScript();
    reportMissingScript();

    expect(showAlert).toHaveBeenCalledTimes(1);
    expect(isShown()).toBe(false);
  });

  it('should ignore missing scripts of other tools', async () => {
    await openPdfEditor(file);
    byId('back-to-grid').click();
    reportMissingScript();
    expect(showAlert).not.toHaveBeenCalled();
  });

  it('should ask to reload when another tab replaced this version', async () => {
    vi.mocked(isOutdated).mockReturnValue(true);
    init.mockImplementationOnce(() => {
      throw new Error('Failed to fetch dynamically imported module');
    });
    await openPdfEditor(file);
    expect(showAlert).toHaveBeenCalledWith('Could Not Open the Editor', expect.stringContaining('reload the page'));
  });
});

describe('PDF Editor, for the code that works on its PDF', () => {
  const task = <T>(value: T) => ({ toPromise: async () => value });
  const stopWaiting = vi.fn();
  const stopListening = vi.fn();
  const scrollToPage = vi.fn();
  let onLayoutReady: (event: { documentId: string }) => void;
  let onCaptureArea: (event: { blob: Blob }) => void;
  let viewer: HTMLElement & { registry?: Promise<unknown>; registerIcon?: ReturnType<typeof vi.fn> };
  let onPageChange: (event: { pageNumber: number }) => void;
  const stopPages = vi.fn();
  /** The toolbar of the editor, as far as this code looks at it. */
  const toolbar = () => ({
    id: 'main-toolbar',
    position: { placement: 'top' },
    items: [
      { type: 'group', id: 'left-group', items: [{ type: 'command-button', id: 'sidebar-button', commandId: 'panel:toggle-sidebar' }] },
      { type: 'spacer', id: 'spacer-2' },
      { type: 'group', id: 'right-group', gap: 2, items: [{ type: 'command-button', id: 'search-button', commandId: 'panel:toggle-search' }] },
    ],
  });
  let schema: { toolbars: Record<string, { id: string; items: unknown[]; position?: unknown }> };
  const plugins = {
    commands: { registerCommand: vi.fn((_: { id: string; label: string; icon: string; action: () => void }) => {}) },
    ui: {
      getSchema: vi.fn(() => schema),
      mergeSchema: vi.fn((partial: typeof schema) => {
        schema = { ...schema, toolbars: { ...schema.toolbars, ...partial.toolbars } };
      }),
    },
    export: { saveAsCopy: vi.fn(() => task(new Uint8Array([1, 2, 3]).buffer)) },
    'document-manager': {
      getActiveDocumentId: vi.fn(() => 'old'),
      openDocumentBuffer: vi.fn((_: { buffer: ArrayBuffer; name: string; autoActivate: boolean; password?: string }) => task({ documentId: 'new', task: task(undefined) })),
      closeDocument: vi.fn((_: string) => task(undefined)),
    },
    scroll: {
      getCurrentPage: vi.fn(() => 5),
      onLayoutReady: vi.fn((listener: typeof onLayoutReady) => {
        onLayoutReady = listener;
        return stopWaiting;
      }),
      forDocument: vi.fn((_: string) => ({ scrollToPage })),
      onPageChange: vi.fn((listener: typeof onPageChange) => {
        onPageChange = listener;
        return stopPages;
      }),
    },
    capture: {
      enableMarqueeCapture: vi.fn(),
      disableMarqueeCapture: vi.fn(),
      onCaptureArea: vi.fn((listener: typeof onCaptureArea) => {
        onCaptureArea = listener;
        return stopListening;
      }),
    },
  };

  /** Opens the editor, and gives what it hands to the text recognition. */
  async function openSession(): Promise<EditorSession> {
    await openPdfEditor(file);
    await vi.waitFor(() => expect(setupEditorOcr).toHaveBeenCalled());
    return vi.mocked(setupEditorOcr).mock.calls.at(-1)[0];
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('\0asm')));
    URL.createObjectURL = vi.fn(() => 'blob:1');
    URL.revokeObjectURL = vi.fn();
    document.body.innerHTML = `
      <button id="back-to-grid"></button>
      <div id="embed-pdf-wrapper" class="hidden"><div id="embed-pdf-container"></div></div>
    `;
    viewer = document.createElement('div');
    viewer.attachShadow({ mode: 'open' });
    viewer.registerIcon = vi.fn();
    schema = { toolbars: { 'main-toolbar': toolbar(), 'annotation-toolbar': { id: 'annotation-toolbar', items: [] } } };
    viewer.registry = Promise.resolve({ getPlugin: (id: keyof typeof plugins) => ({ provides: () => plugins[id] }) });
    init.mockImplementation(({ target }: { target: HTMLElement }) => {
      target.append(viewer);
      return viewer;
    });
  });

  afterEach(() => {
    byId('back-to-grid').click();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('should hand the open editor to the text recognition, until it is closed', async () => {
    const session = await openSession();
    expect(session.file).toBe(file);
    expect(session.signal.aborted).toBe(false);
    byId('back-to-grid').click();
    expect(session.signal.aborted).toBe(true);
  });

  it('should not set up the text recognition of an editor that was closed meanwhile', async () => {
    await openPdfEditor(file);
    byId('back-to-grid').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(setupEditorOcr).not.toHaveBeenCalled();
  });

  it('should give the PDF as it is in the editor now', async () => {
    const session = await openSession();
    expect(await session.getBytes()).toEqual(new Uint8Array([1, 2, 3]));
    expect(plugins.export.saveAsCopy).toHaveBeenCalledTimes(1);
  });

  it('should show another PDF in place of the open one, at the same page', async () => {
    const session = await openSession();
    // A part of a larger buffer, as PDF libraries give it.
    await session.replaceDocument(new Uint8Array([9, 4, 5, 6, 9]).subarray(1, 4));

    const [opened] = plugins['document-manager'].openDocumentBuffer.mock.calls[0];
    expect(opened).toMatchObject({ name: 'report.pdf', autoActivate: true });
    expect(opened.password).toBeUndefined();
    expect(new Uint8Array(opened.buffer)).toEqual(new Uint8Array([4, 5, 6]));
    expect(plugins['document-manager'].closeDocument).toHaveBeenCalledWith('old');

    // The page can only be shown once the editor has laid the new pages out.
    expect(scrollToPage).not.toHaveBeenCalled();
    onLayoutReady({ documentId: 'other' });
    expect(scrollToPage).not.toHaveBeenCalled();
    onLayoutReady({ documentId: 'new' });
    expect(plugins.scroll.forDocument).toHaveBeenCalledWith('new');
    expect(scrollToPage).toHaveBeenCalledWith({ pageNumber: 5, behavior: 'instant' });
    expect(stopWaiting).toHaveBeenCalledTimes(1);
  });

  it('should open a protected PDF with its password, so that the editor does not ask for it', async () => {
    const session = await openSession();
    await session.replaceDocument(new Uint8Array([4, 5, 6]), 2, 'open sesame');

    const [opened] = plugins['document-manager'].openDocumentBuffer.mock.calls[0];
    expect(opened).toMatchObject({ name: 'report.pdf', password: 'open sesame' });
    onLayoutReady({ documentId: 'new' });
    expect(scrollToPage).toHaveBeenCalledWith({ pageNumber: 3, behavior: 'instant' });
  });

  it('should open the editor anew when the PDF cannot be replaced in it', async () => {
    const session = await openSession();
    plugins['document-manager'].openDocumentBuffer.mockImplementationOnce(() => {
      throw new Error('no such function');
    });
    await session.replaceDocument(new Uint8Array([4, 5, 6]));

    expect(init).toHaveBeenCalledTimes(2);
    const reopened = vi.mocked(URL.createObjectURL).mock.calls.map(([blob]) => blob).find((blob) => blob instanceof File && blob !== file) as File;
    expect(reopened).toMatchObject({ name: 'report.pdf', type: 'application/pdf', size: 3 });
    // The editor that was open is closed.
    expect(session.signal.aborted).toBe(true);
  });

  describe('with buttons of this app in its toolbar', () => {
    const BUTTONS = [
      { id: 'recognize-text', label: 'Recognize Text', icon: 'M7 8h8', onClick: vi.fn() },
      { id: 'edit-text', label: 'Edit Text', icon: 'M9 6v12', onClick: vi.fn() },
    ];
    const rightGroup = () => (schema.toolbars['main-toolbar'].items.at(-1) as { items: { id: string }[] }).items;

    it('should put them before the search button, and leave the rest of the toolbar as it is', async () => {
      const session = await openSession();
      await session.addButtons(BUTTONS);

      expect(rightGroup()).toEqual([
        { type: 'command-button', id: 'bentopdf-recognize-text', commandId: 'bentopdf:recognize-text', variant: 'icon' },
        { type: 'command-button', id: 'bentopdf-edit-text', commandId: 'bentopdf:edit-text', variant: 'icon' },
        { type: 'divider', id: 'bentopdf-divider', orientation: 'vertical' },
        { type: 'command-button', id: 'search-button', commandId: 'panel:toggle-search' },
      ]);
      const changed = schema.toolbars['main-toolbar'];
      expect(changed.items.slice(0, 2)).toEqual(toolbar().items.slice(0, 2));
      expect(changed.items[2]).toMatchObject({ type: 'group', id: 'right-group', gap: 2 });
      expect(changed.position).toEqual({ placement: 'top' });
      expect(schema.toolbars['annotation-toolbar']).toEqual({ id: 'annotation-toolbar', items: [] });
    });

    it('should give each a picture, a name, and what it does', async () => {
      const session = await openSession();
      await session.addButtons(BUTTONS);

      expect(viewer.registerIcon).toHaveBeenCalledWith('bentopdf-recognize-text', { path: 'M7 8h8' });
      expect(viewer.registerIcon).toHaveBeenCalledWith('bentopdf-edit-text', { path: 'M9 6v12' });
      const [command] = plugins.commands.registerCommand.mock.calls[1];
      expect(command).toMatchObject({ id: 'bentopdf:edit-text', label: 'Edit Text', icon: 'bentopdf-edit-text' });
      command.action();
      expect(BUTTONS[1].onClick).toHaveBeenCalledTimes(1);
      expect(BUTTONS[0].onClick).not.toHaveBeenCalled();
    });

    it('should not add a button a second time', async () => {
      const session = await openSession();
      await session.addButtons(BUTTONS);
      await session.addButtons(BUTTONS);
      expect(rightGroup()).toHaveLength(4);
      expect(plugins.commands.registerCommand).toHaveBeenCalledTimes(2);
      expect(plugins.ui.mergeSchema).toHaveBeenCalledTimes(1);

      // A button that comes later joins the others, with the one line between them and the search button.
      await session.addButtons([{ id: 'read-area', label: 'Read an Area', icon: 'M3 12h18', onClick: vi.fn() }]);
      expect(rightGroup().map(item => item.id)).toEqual([
        'bentopdf-read-area', 'bentopdf-recognize-text', 'bentopdf-edit-text', 'bentopdf-divider', 'search-button',
      ]);
    });

    it('should let a button of an editor that was closed do nothing', async () => {
      const session = await openSession();
      await session.addButtons(BUTTONS);
      const [command] = plugins.commands.registerCommand.mock.calls[0];
      byId('back-to-grid').click();
      command.action();
      expect(BUTTONS[0].onClick).not.toHaveBeenCalled();
    });

    it.each([
      ['has no such toolbar', () => ({ toolbars: {} })],
      ['has no group for them', () => ({ toolbars: { 'main-toolbar': { id: 'main-toolbar', items: [{ type: 'spacer', id: 'spacer-2' }] } } })],
      ['is built in another way', () => ({ toolbars: { 'main-toolbar': { id: 'main-toolbar', items: [{ type: 'command-button', id: 'right-group' }] } } })],
    ])('should say so when the editor %s, and change nothing', async (_, other) => {
      const session = await openSession();
      schema = other();
      await expect(session.addButtons(BUTTONS)).rejects.toThrow('no place for buttons');
      expect(plugins.commands.registerCommand).not.toHaveBeenCalled();
      expect(plugins.ui.mergeSchema).not.toHaveBeenCalled();
    });
  });

  describe('for the page that is shown', () => {
    it('should tell whenever it is another one, counted from 0', async () => {
      const session = await openSession();
      const listener = vi.fn();
      session.onPage(listener);
      await vi.waitFor(() => expect(plugins.scroll.onPageChange).toHaveBeenCalledTimes(1));

      onPageChange({ pageNumber: 4 });
      expect(listener).toHaveBeenLastCalledWith(3);
    });

    it('should stop telling when asked to, and when the editor is closed', async () => {
      const session = await openSession();
      const end = session.onPage(vi.fn());
      await vi.waitFor(() => expect(plugins.scroll.onPageChange).toHaveBeenCalledTimes(1));
      end();
      expect(stopPages).toHaveBeenCalledTimes(1);

      session.onPage(vi.fn());
      await vi.waitFor(() => expect(plugins.scroll.onPageChange).toHaveBeenCalledTimes(2));
      byId('back-to-grid').click();
      expect(stopPages).toHaveBeenCalledTimes(2);
    });

    it('should not start to listen when it was ended at once', async () => {
      const session = await openSession();
      session.onPage(vi.fn())();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(plugins.scroll.onPageChange).not.toHaveBeenCalled();
    });
  });

  it('should let the user draw a box on a page, and give a picture of what is in it', async () => {
    const session = await openSession();
    const picture = new Blob(['png']);
    const capturing = session.captureArea(new AbortController().signal);
    await vi.waitFor(() => expect(plugins.capture.enableMarqueeCapture).toHaveBeenCalledTimes(1));
    expect(plugins.capture.disableMarqueeCapture).not.toHaveBeenCalled();

    onCaptureArea({ blob: picture });
    expect(await capturing).toBe(picture);
    expect(plugins.capture.disableMarqueeCapture).toHaveBeenCalledTimes(1);
    expect(stopListening).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the work is cancelled', (stop: AbortController) => stop.abort()],
    ['the editor is closed', () => byId('back-to-grid').click()],
  ])('should stop waiting for the box when %s', async (_, cancel) => {
    const session = await openSession();
    const stop = new AbortController();
    const capturing = session.captureArea(stop.signal);
    await vi.waitFor(() => expect(plugins.capture.enableMarqueeCapture).toHaveBeenCalled());
    cancel(stop);

    await expect(capturing).rejects.toMatchObject({ name: 'AbortError' });
    expect(plugins.capture.disableMarqueeCapture).toHaveBeenCalledTimes(1);
    expect(stopListening).toHaveBeenCalledTimes(1);
    // Nothing of the editor stays hidden.
    expect(viewer.shadowRoot.querySelector('style')).toBeNull();
  });

  it('should keep the box out of sight in which the editor shows a captured area, and close it', async () => {
    const session = await openSession();
    const capturing = session.captureArea(new AbortController().signal);
    await vi.waitFor(() => expect(plugins.capture.enableMarqueeCapture).toHaveBeenCalled());
    const style = viewer.shadowRoot.querySelector('style');
    expect(style.textContent).toContain('display: none');

    vi.useFakeTimers();
    const pressed: string[] = [];
    const listen = (event: KeyboardEvent) => pressed.push(event.key);
    document.addEventListener('keydown', listen);
    onCaptureArea({ blob: new Blob(['png']) });
    await capturing;

    // The editor shows its box a moment later.
    vi.advanceTimersByTime(100);
    expect(pressed).toEqual([]);
    const box = document.createElement('div');
    box.className = 'fixed inset-0';
    box.innerHTML = '<div><img alt="Captured PDF area"></div>';
    viewer.shadowRoot.append(box);
    vi.advanceTimersByTime(50);
    // It is closed in the way the Escape key closes it.
    expect(pressed).toEqual(['Escape']);
    expect(box.hasAttribute('data-bentopdf-hidden')).toBe(true);
    expect(style.isConnected).toBe(true);

    // It loses its picture, fades away, and is gone. Only then may such boxes be seen again.
    box.querySelector('img').remove();
    vi.advanceTimersByTime(100);
    expect(pressed).toEqual(['Escape']);
    expect(style.isConnected).toBe(true);
    box.remove();
    vi.advanceTimersByTime(50);
    expect(style.isConnected).toBe(false);
    document.removeEventListener('keydown', listen);
  });

  it('should not keep such boxes hidden forever when the editor never shows one', async () => {
    const session = await openSession();
    const capturing = session.captureArea(new AbortController().signal);
    await vi.waitFor(() => expect(plugins.capture.enableMarqueeCapture).toHaveBeenCalled());
    vi.useFakeTimers();
    onCaptureArea({ blob: new Blob(['png']) });
    await capturing;

    vi.advanceTimersByTime(2900);
    expect(viewer.shadowRoot.querySelector('style')).not.toBeNull();
    vi.advanceTimersByTime(200);
    expect(viewer.shadowRoot.querySelector('style')).toBeNull();
  });
});
