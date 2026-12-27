import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createQpdf } from '@mssio/qpdf-wasm';
import { encryptionOptions, protectLike, QpdfFailure, unlockPdf } from '@/js/utils/qpdf';

// The real qpdf, which runs in Node as it does in the browser.
const TEXT = 'Kept under lock';
let plain: Uint8Array;
/** Opens only with a password, and does not allow changes without the one of the owner. */
let locked: Uint8Array;
/** Opens for everyone, but does not allow changes without the password of the owner. */
let restricted: Uint8Array;
/** Opens only with a password, which allows everything. */
let open: Uint8Array;

async function encrypt(bytes: Uint8Array, user: string, owner: string, modify: boolean) {
  const qpdf = await createQpdf();
  const permissions = { print: true, copy: true, modify, annotate: true, fillForms: true, assemble: true };
  const { files } = await qpdf.run([...encryptionOptions(user, owner, permissions), 'input.pdf', 'output.pdf'], { files: { 'input.pdf': new Uint8Array(bytes) } });
  qpdf.terminate();
  return files['output.pdf'];
}

/** What qpdf tells about the protection of a PDF, opened with this password. */
async function protectionOf(bytes: Uint8Array, password: string) {
  const qpdf = await createQpdf();
  const { stdout } = await qpdf.run([`--password=${password}`, '--show-encryption', 'input.pdf'], { files: { 'input.pdf': new Uint8Array(bytes) } });
  qpdf.terminate();
  return stdout;
}

const textOf = async (bytes: Uint8Array) => {
  const doc = await PDFDocument.load(bytes);
  return doc.getPage(0).node.Contents() ? doc.getPageCount() : 0;
};

beforeAll(async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 200]).drawText(TEXT, { x: 20, y: 100, size: 16, font: await doc.embedFont(StandardFonts.Helvetica) });
  plain = await doc.save();
  locked = await encrypt(plain, 'reader', 'owner', false);
  restricted = await encrypt(plain, '', 'owner', false);
  open = await encrypt(plain, 'reader', 'owner', true);
}, 60_000);

describe('A protected PDF', () => {
  it('should lose its protection with the password of a reader, who may not change it', async () => {
    const unlocked = await unlockPdf(locked, 'reader');
    expect(unlocked).toMatchObject({ isOwner: false, mayModify: false });
    // pdf-lib refuses protected files.
    expect(await textOf(unlocked.pdf)).toBe(1);
    await expect(PDFDocument.load(locked)).rejects.toThrow(/encrypted/i);
  });

  it('should allow everything with the password of its owner', async () => {
    expect(await unlockPdf(locked, 'owner')).toMatchObject({ isOwner: true, mayModify: true });
  });

  it('should allow a reader to change it when the PDF does', async () => {
    expect(await unlockPdf(open, 'reader')).toMatchObject({ isOwner: false, mayModify: true });
  });

  it('should open without a password when it only restricts what may be done', async () => {
    expect(await unlockPdf(restricted, '')).toMatchObject({ isOwner: false, mayModify: false });
    expect(await unlockPdf(restricted, 'owner')).toMatchObject({ isOwner: true, mayModify: true });
  });

  it.each([['wrong'], ['']])('should refuse the password "%s", and say that this is the reason', async (password) => {
    const failure = await unlockPdf(locked, password).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(QpdfFailure);
    expect((failure as QpdfFailure).reason).toBe('password');
  });

  it('should leave the bytes that it was given', async () => {
    const before = locked.slice();
    await unlockPdf(locked, 'reader');
    expect(locked).toEqual(before);
  });

  it('should give back a PDF that is not protected', async () => {
    const unlocked = await unlockPdf(plain, '');
    expect(unlocked).toMatchObject({ isOwner: true, mayModify: true });
    expect(unlocked.pdf).toEqual(plain);
  });

  it('should say that a file is damaged when it is no PDF', async () => {
    const failure = await unlockPdf(new TextEncoder().encode('not a PDF'), '').catch((e: unknown) => e);
    expect((failure as QpdfFailure).reason).toBe('document');
  });
});

describe('A PDF that is protected as another one is', () => {
  it('should open with both passwords of the other one, and allow what it allows', async () => {
    const { pdf } = await unlockPdf(locked, 'reader');
    // Only the password of a reader is known. The one of the owner is kept all the same.
    const again = await protectLike(pdf, locked, 'reader');

    await expect(PDFDocument.load(again)).rejects.toThrow(/encrypted/i);
    expect(await unlockPdf(again, 'reader')).toMatchObject({ isOwner: false, mayModify: false });
    expect(await unlockPdf(again, 'owner')).toMatchObject({ isOwner: true, mayModify: true });
    await expect(unlockPdf(again, 'wrong')).rejects.toMatchObject({ reason: 'password' });
    const lines = (text: string) => text.split('\n').filter(line => /^(R|P) = |: (not )?allowed$|method:/.test(line));
    expect(lines(await protectionOf(again, 'owner'))).toEqual(lines(await protectionOf(locked, 'owner')));
  });

  it('should keep what was changed in it meanwhile', async () => {
    const { pdf } = await unlockPdf(locked, 'owner');
    const doc = await PDFDocument.load(pdf);
    doc.addPage([300, 200]);
    const again = await protectLike(await doc.save(), locked, 'owner');
    const reopened = await PDFDocument.load((await unlockPdf(again, 'reader')).pdf);
    expect(reopened.getPageCount()).toBe(2);
  });

  it('should fail when the password does not open the other one', async () => {
    const { pdf } = await unlockPdf(locked, 'reader');
    const failure = await protectLike(pdf, locked, 'wrong').catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(QpdfFailure);
  });
});
