import { describe, it, expect, vi, beforeEach } from 'vitest';
import { encryptionOptions, isProtected, runQpdf } from '@/js/utils/qpdf';
import type { Permissions } from '@/js/utils/qpdf';

// -------------------- MOCKS --------------------
const { createQpdf, qpdf, QpdfError } = vi.hoisted(() => {
  const qpdf = { run: vi.fn(), info: vi.fn(), terminate: vi.fn() };
  class QpdfError extends Error {
    constructor(public code: string, message: string) { super(message); }
  }
  return { qpdf, createQpdf: vi.fn(), QpdfError };
});
vi.mock('@mssio/qpdf-wasm', () => ({ createQpdf, QpdfError }));

const file = new File(['%PDF'], 'report.pdf');
const output = new Uint8Array([1, 2, 3]);
const finish = (exitCode: number, stderr = '', files = {}) => qpdf.run.mockResolvedValue({ exitCode, stderr, files });

// -------------------- TESTS --------------------
describe('qpdf', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    createQpdf.mockResolvedValue(qpdf);
  });

  describe('runQpdf', () => {
    it.each([0, 3])('should return the new file for exit code %i', async (exitCode) => {
      finish(exitCode, 'WARNING: repaired', { 'output.pdf': output });
      expect(await runQpdf(file, ['--decrypt'])).toBe(output);
      expect(qpdf.run).toHaveBeenCalledWith(['--decrypt', 'input.pdf', 'output.pdf'], { files: { 'input.pdf': file } });
      expect(qpdf.terminate).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['qpdf: input.pdf: invalid password', 'password'],
      ["qpdf: input.pdf: can't find PDF header", 'document'],
      ['WARNING: invalid password dictionary\nqpdf: input.pdf: unable to find trailer dictionary', 'document'],
    ])('should fail for "%s"', async (stderr, reason) => {
      finish(2, stderr);
      await expect(runQpdf(file, [])).rejects.toMatchObject({ reason });
      expect(qpdf.terminate).toHaveBeenCalledTimes(1);
    });

    it('should stop the worker when qpdf crashes', async () => {
      qpdf.run.mockRejectedValue(new QpdfError('FAILED', 'qpdf crashed: out of memory'));
      await expect(runQpdf(file, [])).rejects.toMatchObject({ reason: 'document' });
      expect(qpdf.terminate).toHaveBeenCalledTimes(1);
    });

    it('should tell when qpdf cannot be loaded', async () => {
      createQpdf.mockRejectedValue(new QpdfError('FAILED', 'failed to load qpdf.wasm'));
      await expect(runQpdf(file, [])).rejects.toMatchObject({ reason: 'load' });
      await expect(isProtected(file)).rejects.toMatchObject({ reason: 'load' });
    });
  });

  describe('isProtected', () => {
    it.each([true, false])('should return %s as reported by qpdf', async (encrypted) => {
      qpdf.info.mockResolvedValue({ encrypted });
      expect(await isProtected(file)).toBe(encrypted);
      expect(qpdf.terminate).toHaveBeenCalledTimes(1);
    });

    it('should recognize a file that needs a password', async () => {
      qpdf.info.mockRejectedValue(new QpdfError('INVALID_PASSWORD', 'invalid password'));
      expect(await isProtected(file)).toBe(true);
    });

    it('should fail for a damaged file', async () => {
      qpdf.info.mockRejectedValue(new QpdfError('INVALID_PDF', 'no header'));
      await expect(isProtected(file)).rejects.toMatchObject({ reason: 'document' });
    });
  });

  describe('encryptionOptions', () => {
    const everything: Permissions = { print: true, copy: true, modify: true, annotate: true, fillForms: true, assemble: true };

    it('should not restrict anything without permissions', () => {
      expect(encryptionOptions('@a', '--b')).toEqual(
        ['--encrypt', '--user-password=@a', '--owner-password=--b', '--bits=256', '--']);
    });

    it.each([
      ['print', '--print=full', '--print=none'],
      ['copy', '--extract=y', '--extract=n'],
      ['modify', '--modify-other=y', '--modify-other=n'],
      ['annotate', '--annotate=y', '--annotate=n'],
      ['fillForms', '--form=y', '--form=n'],
      ['assemble', '--assemble=y', '--assemble=n'],
    ])('should only change its own option for %s', (name, allowed, denied) => {
      const all = encryptionOptions('', 'b', everything);
      expect(all).toHaveLength(11);
      expect(all).toContain(allowed);
      expect(encryptionOptions('', 'b', { ...everything, [name]: false }))
        .toEqual(all.map((option) => (option === allowed ? denied : option)));
    });
  });
});
