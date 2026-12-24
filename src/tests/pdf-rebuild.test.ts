import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { deflateSync, inflateSync } from 'node:zlib';
import { findInFile, rebuildPdf } from '@/js/utils/pdf-rebuild';

// The blobs of jsdom cannot be read.
beforeAll(() => { vi.stubGlobal('Blob', NodeBlob); });
afterAll(() => { vi.unstubAllGlobals(); });

const latin1 = (text: string) => Buffer.from(text, 'latin1');
const read = async (blob: Blob) => Buffer.from(await blob.arrayBuffer()).toString('latin1');

type Options = { compress?: boolean; keep?: number };

/** Makes an object stream. With `keep`, only that part of its data is left and the file ends there. */
function objectStream(id: number, objects: Record<number, string>, { compress = true, keep }: Options = {}) {
  const bodies = Object.values(objects);
  const header = Object.keys(objects)
    .map((objectId, i) => `${objectId} ${bodies.slice(0, i).join(' ').length + (i ? 1 : 0)}`)
    .join(' ') + ' ';
  const plain = latin1(header + bodies.join(' '));
  const data = compress ? deflateSync(plain) : plain;
  const dict = `<< /Type /ObjStm /N ${bodies.length} /First ${header.length}${compress ? ' /Filter /FlateDecode' : ''} >>`;
  const start = latin1(`${id} 0 obj\n${dict}\nstream\n`);
  return keep === undefined
    ? Buffer.concat([start, data, latin1('\nendstream\nendobj\n')])
    : Buffer.concat([start, data.subarray(0, Math.floor(data.length * keep))]);
}

const file = (...parts: (string | Buffer)[]) =>
  new Blob(parts.map((part) => new Uint8Array(typeof part === 'string' ? latin1(part) : part)));

const CATALOG = '<< /Type /Catalog /Pages 2 0 R >>';
const trailer = (root: number) => `\ntrailer\n<< /Root ${root} 0 R /Size 1 >>\nstartxref\n0\n%%EOF\n`;

// -------------------- TESTS --------------------
describe('rebuildPdf', () => {
  it.each([true, false])('should list the objects of every object stream (compressed: %s)', async (compress) => {
    const first = objectStream(10, { 2: '<< /Type /Pages >>', 3: '<< /Type /Page >>' }, { compress });
    const second = objectStream(11, { 1: CATALOG }, { compress });
    const result = await read(await rebuildPdf(file('%PDF-1.7\n', first, second)));

    expect(result).toBe([
      '%PDF-1.7\n',
      first.toString('latin1').trimEnd(),
      '\n2 0 obj\n<< /Type /Pages >> \nendobj\n3 0 obj\n<< /Type /Page >>\nendobj\n',
      '\n', second.toString('latin1').trimEnd(),
      `\n1 0 obj\n${CATALOG}\nendobj\n`,
      '\n', trailer(1),
    ].join(''));
  });

  it('should keep a newer version of an object after the older one', async () => {
    const old = objectStream(10, { 1: CATALOG, 5: '(old)' });
    const result = await read(await rebuildPdf(file(old, '5 0 obj\n(new)\nendobj\n')));
    expect(result.indexOf('5 0 obj\n(old)')).toBeGreaterThan(-1);
    expect(result.indexOf('5 0 obj\n(new)')).toBeGreaterThan(result.indexOf('5 0 obj\n(old)'));
  });

  it('should start from the last catalog', async () => {
    const result = await read(await rebuildPdf(file(
      `1 0 obj\n${CATALOG}\nendobj\n`, objectStream(10, { 7: CATALOG }), '9 0 obj\n<</Pages 2 0 R/Type/Catalog>>\nendobj\n')));
    expect(result.endsWith(trailer(9))).toBe(true);
  });

  it('should keep the document information', async () => {
    const result = await read(await rebuildPdf(file(objectStream(10, { 1: CATALOG }), 'trailer\n<</Info 8 0 R/Root 1 0 R>>')));
    expect(result).toContain('<< /Root 1 0 R /Info 8 0 R /Size 1 >>');
  });

  it('should not mix up the document with an attached PDF', async () => {
    const attached = `%PDF-1.4\n1 0 obj\n${CATALOG}\nendobj\ntrailer\n<< /Info 2 0 R /Root 1 0 R >>`;
    const start = `5 0 obj\n${CATALOG}\nendobj\n6 0 obj\n<< /Type /EmbeddedFile /Length ${attached.length} >>\nstream\n`;
    const result = await read(await rebuildPdf(file(start, attached, '\nendstream\nendobj\n')));

    expect(result.endsWith('\nendstream\nendobj\n' + trailer(5))).toBe(true);
    expect(result).not.toContain('%PDF-1.4');
    const [, length] = /EmbeddedFile \/Filter \/FlateDecode \/Length (\d+) >>\nstream\n/.exec(result);
    const data = latin1(result.slice(result.indexOf('stream\n') + 7)).subarray(0, Number(length));
    expect(inflateSync(data).toString()).toBe(attached);
  });

  it('should use what is left of a stream that was cut off', async () => {
    // Text that hardly compresses, so that half of the data holds about half of the objects.
    const page = (id: number) => `<< /Type /Page /Id (${Array.from({ length: 300 }, (_, i) => ((i * id * 7919) % 9973).toString(36)).join('')}) >>`;
    const pages = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i + 2, page(i + 2)]));
    const result = await read(await rebuildPdf(file(objectStream(30, { 1: CATALOG, ...pages }, { keep: 0.5 }))));

    const recovered = [...result.matchAll(/^(\d+) 0 obj\n(<< \/Type \/Page .*>>) ?\nendobj/gm)];
    expect(recovered.length).toBeGreaterThan(5);
    expect(recovered.length).toBeLessThan(15);
    recovered.forEach(([, id, body]) => expect(body).toBe(page(Number(id))));
    expect(result.endsWith(trailer(1))).toBe(true);
  });

  it('should skip a stream that cannot be read', async () => {
    const damaged = objectStream(10, { 5: '(lost)' });
    damaged.fill(0xff, damaged.indexOf('stream\n') + 7, damaged.indexOf('\nendstream'));
    const result = await read(await rebuildPdf(file(damaged, objectStream(11, { 1: CATALOG }))));
    expect(result).not.toContain('5 0 obj');
    expect(result).toContain(`1 0 obj\n${CATALOG}`);
  });

  it.each(['', 'not a PDF', '%PDF-1.7\n5 0 obj\n(text)\nendobj'])('should give up without a catalog: "%s"', async (content) => {
    expect(await rebuildPdf(file(content))).toBeNull();
  });
});

describe('findInFile', () => {
  it('should find text once when it is split over two parts', async () => {
    const positions: number[] = [];
    for await (const { position } of findInFile(file('ab needle needle'), /needle/g, 0, 5)) positions.push(position);
    expect(positions).toEqual([3, 10]);
  });
});
