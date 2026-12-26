import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import * as pwa from '@/js/pwa';

// -------------------- MOCKS --------------------
vi.mock('@/js/logic/index', () => ({ toolLogic: {} })); // Loading every tool is slow, and not needed here.
vi.mock('pdfjs-dist', () => ({ GlobalWorkerOptions: {} })); // Does not run in jsdom.
vi.mock('@/js/pwa');

// -------------------- HELPERS --------------------
const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
const byId = (id: string) => document.getElementById(id);
const isToolOpen = () => !byId('tool-interface').classList.contains('hidden');

async function openTool(id: string) {
  document.querySelector<HTMLElement>(`[data-tool-id="${id}"]`).click();
  await vi.waitFor(() => expect(history.state).toEqual({ tool: id }));
}

async function protectedPdf() {
  const doc = await PDFDocument.create();
  doc.addPage();
  doc.context.trailerInfo.Encrypt = doc.context.obj({});
  return new File([(await doc.save({ useObjectStreams: false })) as BlobPart], 'protected.pdf', { type: 'application/pdf' });
}

// -------------------- TESTS --------------------
describe('Home page', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    window.scrollTo = vi.fn();
    document.body.innerHTML = page.body.innerHTML;
    history.pushState({ page: 'home' }, '');
    vi.resetModules();
    const listen = vi.spyOn(document, 'addEventListener');
    await import('@/js/main');
    const init = listen.mock.calls.find(([type]) => type === 'DOMContentLoaded')[1] as () => void;
    listen.mockRestore();
    init(); // Not through an event, which would also reach the pages of the earlier tests.
  });

  // A tool sets up some of its buttons 100 ms after it opens. This waits for that, so
  // that it does not happen when the page of the test is gone.
  afterEach(() => new Promise((resolve) => setTimeout(resolve, 120)));

  it('should set up offline support', () => {
    expect(pwa.setupPwa).toHaveBeenCalled();
    expect(document.querySelectorAll('.open-offline')).toHaveLength(2); // Desktop and mobile menu.
    document.querySelectorAll<HTMLElement>('.open-offline').forEach((button) => expect(button.onclick).toBeTruthy());
  });

  it('should return to the tools with the Back button of the browser', async () => {
    await openTool('merge');
    expect(isToolOpen()).toBe(true);

    history.back();
    await vi.waitFor(() => expect(isToolOpen()).toBe(false));
    expect(history.state).toEqual({ page: 'home' });
  });

  it('should close the tool and drop its history entry for a protected PDF', async () => {
    await openTool('split');
    const input = byId('file-input') as HTMLInputElement;
    Object.defineProperty(input, 'files', { value: [await protectedPdf()] });
    input.dispatchEvent(new Event('change'));

    await vi.waitFor(() => expect(byId('alert-title').textContent).toBe('Protected PDF'));
    await vi.waitFor(() => expect(history.state).toEqual({ page: 'home' }));
    expect(isToolOpen()).toBe(false);
  });
});
