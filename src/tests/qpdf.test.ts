import { describe, it, expect, vi, beforeEach } from 'vitest';
import { encryptionOptions, isProtected, repairPdf, runQpdf } from '@/js/utils/qpdf';
import { findInFile, rebuildPdf } from '@/js/utils/pdf-rebuild';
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
vi.mock('@/js/utils/pdf-rebuild', () => ({ findInFile: vi.fn(), rebuildPdf: vi.fn() }));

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
    it.each([[0, false], [3, true]])('should return the new file for exit code %i', async (exitCode, wasDamaged) => {
      finish(exitCode, 'WARNING: repaired', { 'output.pdf': output });
      expect(await runQpdf(file, ['--decrypt'])).toEqual({ pdf: output, wasDamaged, stderr: 'WARNING: repaired' });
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

  describe('repairPdf', () => {
    const INDEX_DAMAGED = 'WARNING: input.pdf: Attempting to reconstruct cross-reference table\n';
    const PAGE_LOST = 'WARNING: object 5 0: Pages tree includes non-dictionary object; ignoring\n';
    const rebuilt = new Blob(['rebuilt']);
    const rebuiltOutput = new Uint8Array([4]);
    const inputs = () => qpdf.run.mock.calls.map(([, { files }]) => files['input.pdf']);
    const setEncrypted = (isEncrypted: boolean) => vi.mocked(findInFile).mockImplementation(async function* () {
      if (isEncrypted) yield { text: '/Filter /Standard', position: 0 };
    });

    beforeEach(() => {
      setEncrypted(false);
      vi.mocked(rebuildPdf).mockResolvedValue(rebuilt);
    });

    it('should tell that an intact file is not damaged', async () => {
      finish(0, '', { 'output.pdf': output });
      expect(await repairPdf(file)).toEqual({ pdf: output, wasDamaged: false, lostPages: 0 });
      expect(qpdf.run.mock.calls[0][0]).toEqual(['--pages', '.', '1-z', '--', 'input.pdf', 'output.pdf']);
      expect(findInFile).not.toHaveBeenCalled();
      expect(rebuildPdf).not.toHaveBeenCalled();
    });

    it('should count the lost pages', async () => {
      finish(3, PAGE_LOST + PAGE_LOST, { 'output.pdf': output });
      expect(await repairPdf(file)).toEqual({ pdf: output, wasDamaged: true, lostPages: 2 });
    });

    it.each([2, 3])('should rebuild a file with a damaged index (exit code %i)', async (exitCode) => {
      qpdf.run
        .mockResolvedValueOnce({ exitCode, stderr: PAGE_LOST + INDEX_DAMAGED, files: { 'output.pdf': output } })
        .mockResolvedValueOnce({ exitCode: 3, stderr: '', files: { 'output.pdf': rebuiltOutput } });
      expect(await repairPdf(file)).toEqual({ pdf: rebuiltOutput, wasDamaged: true, lostPages: 0 });
      expect(inputs()).toEqual([file, rebuilt]);
      expect(createQpdf).toHaveBeenCalledTimes(1);
      expect(qpdf.terminate).toHaveBeenCalledTimes(1);
    });

    it('should keep the first result when rebuilding does not help', async () => {
      vi.mocked(rebuildPdf).mockResolvedValue(null);
      finish(3, INDEX_DAMAGED, { 'output.pdf': output });
      expect((await repairPdf(file)).pdf).toBe(output);
    });

    it.each([
      ['there is nothing to start from', INDEX_DAMAGED, null],
      ['the rebuilt file is not readable either', INDEX_DAMAGED, rebuilt],
      ['something else is wrong', 'qpdf: input.pdf: unable to find any pages', rebuilt],
    ])('should fail when %s', async (_, stderr, result) => {
      vi.mocked(rebuildPdf).mockResolvedValue(result);
      finish(2, stderr);
      await expect(repairPdf(file)).rejects.toMatchObject({ reason: 'document' });
      expect(qpdf.terminate).toHaveBeenCalledTimes(1);
    });

    it('should tell when a password is needed', async () => {
      finish(2, `${INDEX_DAMAGED}qpdf: input.pdf: invalid password`);
      vi.mocked(rebuildPdf).mockResolvedValue(rebuilt);
      await expect(repairPdf(file)).rejects.toMatchObject({ reason: 'password' });
    });

    it('should refuse encrypted pages that lost their key', async () => {
      setEncrypted(true);
      finish(3, INDEX_DAMAGED, { 'output.pdf': output });
      qpdf.info.mockResolvedValue({ encrypted: false });
      await expect(repairPdf(file)).rejects.toMatchObject({ reason: 'document' });

      qpdf.info.mockResolvedValue({ encrypted: true });
      expect((await repairPdf(file)).pdf).toBe(output);
      expect(rebuildPdf).not.toHaveBeenCalled(); // It would lose the key.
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
