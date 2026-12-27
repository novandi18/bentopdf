import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { WorkerReply, WorkerRequest } from '@/js/edit/edit-worker';

/**
 * The worker is run here as a part of the page: what it is sent is given to its
 * handler, and what it answers is caught.
 */
type Sent = WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, 'id'> : never) : never;
const replies: { reply: WorkerReply; transfer?: Transferable[] }[] = [];
let lastId = 0;

async function ask<T = Record<string, unknown>>(request: Sent) {
  const id = ++lastId;
  (self as unknown as { onmessage(event: { data: WorkerRequest }): void }).onmessage({ data: { ...request, id } as WorkerRequest });
  const found = await vi.waitFor(() => {
    const answer = replies.find(({ reply }) => reply.id === id);
    if (!answer) throw new Error('No answer yet.');
    return answer;
  }, { timeout: 20_000 });
  return found as unknown as { reply: T & { error?: string; reason?: string }; transfer?: Transferable[] };
}

const wasm = () => {
  const file = readFileSync('node_modules/@embedpdf/pdfium/dist/pdfium.wasm');
  return file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
};

async function makeLetter() {
  const doc = await PDFDocument.create();
  doc.addPage([400, 300]).drawText('Hello there', { x: 40, y: 250, size: 12, font: await doc.embedFont(StandardFonts.Helvetica) });
  const saved = await doc.save();
  return saved.buffer.slice(saved.byteOffset, saved.byteOffset + saved.byteLength) as ArrayBuffer;
}

describe('the worker that changes text', () => {
  beforeAll(async () => {
    vi.spyOn(self, 'postMessage').mockImplementation(((reply: WorkerReply, transfer?: Transferable[]) => {
      replies.push({ reply, transfer });
    }) as typeof self.postMessage);
    await import('@/js/edit/edit-worker');
  });
  afterAll(() => vi.restoreAllMocks());

  it('should refuse work before a PDF is open', async () => {
    const { reply } = await ask({ type: 'lines', page: 0 });
    expect(reply.error).toBe('No PDF is open.');
    expect(reply.reason).toBeUndefined();
  });

  it('should tell why a PDF could not be opened', async () => {
    const { reply } = await ask({ type: 'open', wasm: wasm(), bytes: new TextEncoder().encode('This is no PDF.').buffer as ArrayBuffer });
    expect(reply.reason).toBe('open');
    expect(reply.error).toMatch(/could not be changed/);
  });

  it('should open a PDF, and read, draw, change and save it', async () => {
    const opened = await ask<{ sizes: { width: number; height: number }[] }>({ type: 'open', wasm: wasm(), bytes: await makeLetter() });
    expect(opened.reply.sizes).toEqual([{ width: 400, height: 300 }]);

    const { reply: { info } } = await ask<{ info: { width: number; toView: number[] } }>({ type: 'info', page: 0 });
    expect(info.width).toBe(400);
    expect(info.toView).toHaveLength(6);

    const drawn = await ask<{ picture: { width: number; height: number; data: Uint8ClampedArray } }>({ type: 'render', page: 0, scale: 0.5 });
    expect(drawn.reply.picture).toMatchObject({ width: 200, height: 150 });
    // The pixels are handed over, not copied.
    expect(drawn.transfer).toEqual([drawn.reply.picture.data.buffer]);

    const { reply: { lines } } = await ask<{ lines: { text: string }[] }>({ type: 'lines', page: 0 });
    expect(lines.map(line => line.text)).toEqual(['Hello there']);

    const font = readFileSync('node_modules/@embedpdf/fonts-latin/fonts/NotoSans-Regular.ttf');
    const loaded = await ask({ type: 'font', key: 'latin-regular', bytes: font.buffer.slice(font.byteOffset, font.byteOffset + font.byteLength) as ArrayBuffer });
    expect(loaded.reply).toMatchObject({ isLoaded: true });

    const changed = await ask<{ outcome: { status: string } }>({ type: 'apply', edit: { kind: 'line', page: 0, line: 0, change: { text: 'Hello world' } } });
    expect(changed.reply.outcome).toMatchObject({ status: 'done', font: 'own' });
    expect((await ask<{ lines: { text: string }[] }>({ type: 'lines', page: 0 })).reply.lines[0].text).toBe('Hello world');

    const saved = await ask<{ bytes: ArrayBuffer }>({ type: 'save' });
    expect(saved.transfer).toEqual([saved.reply.bytes]);
    expect(new TextDecoder().decode(new Uint8Array(saved.reply.bytes).slice(0, 5))).toBe('%PDF-');

    expect((await ask<{ page: number | null }>({ type: 'undo' })).reply.page).toBe(0);
    expect((await ask<{ page: number | null }>({ type: 'undo' })).reply.page).toBeNull();
    expect((await ask<{ lines: { text: string }[] }>({ type: 'lines', page: 0 })).reply.lines[0].text).toBe('Hello there');
  });

  it('should answer a failure with its reason, and go on', async () => {
    const failed = await ask({ type: 'lines', page: 7 });
    expect(failed.reply.reason).toBe('page');
    const { reply } = await ask<{ lines: unknown[] }>({ type: 'lines', page: 0 });
    expect(reply.lines).toHaveLength(1);
  });
});
