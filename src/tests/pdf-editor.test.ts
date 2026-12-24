import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { openPdfEditor } from '@/js/logic/pdf-editor';
import { isOutdated } from '@/js/pwa';
import { showAlert } from '@/js/ui';

// -------------------- MOCKS --------------------
const init = vi.hoisted(() => vi.fn());
vi.mock('@embedpdf/snippet', () => ({ default: { init } }));
vi.mock('@embedpdf/snippet/dist/pdfium.wasm?url', () => ({ default: '/assets/pdfium.wasm' }));
vi.mock('@/js/ui', () => ({ showAlert: vi.fn() }));
vi.mock('@/js/pwa', () => ({ isOutdated: vi.fn() }));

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
