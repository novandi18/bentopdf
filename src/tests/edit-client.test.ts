import { describe, it, expect, vi } from 'vitest';
import { openEditClient } from '@/js/edit/edit-client';
import { EditError } from '@/js/edit/edit-engine';
import type { WorkerRequest } from '@/js/edit/edit-worker';

/** The worker of the engine, as the page sees it. */
class FakeWorker {
  posted: { request: WorkerRequest; transfer: Transferable[] }[] = [];
  replies = new Map<string, (request: WorkerRequest) => object | null>([
    ['open', () => ({ sizes: [{ width: 600, height: 800 }] })],
    ['info', () => ({ info: { width: 600, height: 800, toView: [1, 0, 0, -1, 0, 800] } })],
    ['render', () => ({ picture: { width: 2, height: 1, data: new Uint8ClampedArray(8) } })],
    ['lines', () => ({ lines: [{ index: 0, text: 'Hello' }] })],
    ['font', () => ({ isLoaded: true })],
    ['apply', () => ({ outcome: { status: 'done', font: 'own', squeezed: 1, isTooLong: false, line: 0 } })],
    ['undo', () => ({ page: 3 })],
    ['save', () => ({ bytes: new Uint8Array([37, 80, 68, 70]).buffer })],
  ]);
  onmessage: (event: { data: object }) => void;
  onerror: (event: { message: string }) => void;
  terminate = vi.fn();

  postMessage(request: WorkerRequest, transfer: Transferable[]) {
    this.posted.push({ request, transfer });
    const reply = this.replies.get(request.type)?.(request);
    if (reply) setTimeout(() => this.onmessage({ data: { id: request.id, ...reply } }));
  }
}

const open = async (worker = new FakeWorker()) => ({
  worker,
  client: await openEditClient(new ArrayBuffer(16), new Uint8Array([1, 2, 3]), undefined, () => worker as unknown as Worker),
});

describe('the engine that changes text, from the page', () => {
  it('should hand copies of the program and of the PDF to the worker', async () => {
    const wasm = new ArrayBuffer(16);
    const bytes = new Uint8Array([1, 2, 3]);
    const worker = new FakeWorker();
    const client = await openEditClient(wasm, bytes, 'secret', () => worker as unknown as Worker);

    const { request, transfer } = worker.posted[0];
    expect(request).toMatchObject({ type: 'open', password: 'secret' });
    expect(new Uint8Array((request as { bytes: ArrayBuffer }).bytes)).toEqual(bytes);
    expect((request as { wasm: ArrayBuffer }).wasm).not.toBe(wasm);
    expect(transfer).toHaveLength(2);
    // The editor goes on using its own.
    expect(wasm.byteLength).toBe(16);
    expect(bytes).toHaveLength(3);
    expect(client.sizes).toEqual([{ width: 600, height: 800 }]);
  });

  it('should ask the worker, and give its answers', async () => {
    const { client, worker } = await open();
    expect(await client.info(0)).toMatchObject({ width: 600 });
    expect(await client.render(0, 2)).toMatchObject({ width: 2, height: 1 });
    expect(await client.lines(0)).toEqual([{ index: 0, text: 'Hello' }]);
    const font = new ArrayBuffer(4);
    await client.addFont('latin-regular', font);
    expect(await client.apply({ kind: 'line', page: 0, line: 0, change: { text: 'Hi' } })).toMatchObject({ status: 'done' });
    expect(await client.undo()).toBe(3);
    expect([...await client.save()]).toEqual([37, 80, 68, 70]);

    expect(worker.posted.map(({ request }) => request.type)).toEqual(['open', 'info', 'render', 'lines', 'font', 'apply', 'undo', 'save']);
    expect(worker.posted[2].request).toMatchObject({ page: 0, scale: 2 });
    expect(worker.posted[4]).toMatchObject({ request: { key: 'latin-regular' }, transfer: [font] });
    expect(worker.posted[5].request).toMatchObject({ edit: { page: 0, line: 0, change: { text: 'Hi' } } });
  });

  it('should fail a call that the worker cannot answer, with its reason', async () => {
    const { client, worker } = await open();
    worker.replies.set('lines', () => ({ error: 'no such page', reason: 'page' }));
    const failed = await client.lines(9).catch(e => e);
    expect(failed).toBeInstanceOf(EditError);
    expect(failed).toMatchObject({ reason: 'page', message: 'no such page' });

    worker.replies.set('save', () => ({ error: 'broken' }));
    await expect(client.save()).rejects.toThrow('broken');
  });

  it('should stop the worker when the PDF cannot be opened', async () => {
    const worker = new FakeWorker();
    worker.replies.set('open', () => ({ error: 'wrong password', reason: 'password' }));
    await expect(openEditClient(new ArrayBuffer(1), new Uint8Array(1), undefined, () => worker as unknown as Worker)).rejects.toMatchObject({ reason: 'password' });
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('should fail everything that waits when the worker breaks down', async () => {
    const { client, worker } = await open();
    worker.replies.set('render', () => null);
    const waiting = client.render(0, 1);
    worker.onerror({ message: 'out of memory' });
    await expect(waiting).rejects.toThrow('out of memory');
    await expect(client.lines(0)).rejects.toThrow('out of memory');

    const second = await open();
    second.worker.replies.set('render', () => null);
    const other = second.client.render(0, 1);
    second.worker.onerror({ message: '' });
    await expect(other).rejects.toThrow('stopped');
  });

  it('should stop the worker when it is closed', async () => {
    const { client, worker } = await open();
    client.close();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });
});
