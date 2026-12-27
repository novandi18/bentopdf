import { describe, it, expect } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { inspectPdf } from '@/js/ocr/guards';

// -------------------- HELPERS --------------------
const bytes = (text: string) => new TextEncoder().encode(text);

const SIGNATURE = '<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 840 9034 512] /Contents <00> >>';

// -------------------- TESTS --------------------
describe('What is known about a PDF before it is changed', () => {
  it('should find nothing in a plain PDF', async () => {
    const doc = await PDFDocument.create();
    doc.addPage();
    expect(inspectPdf(await doc.save())).toEqual({ isSigned: false, isEncrypted: false });
  });

  it('should find a digital signature', () => {
    expect(inspectPdf(bytes(`%PDF-1.7\n5 0 obj\n${SIGNATURE}\nendobj`)).isSigned).toBe(true);
  });

  it('should find a time stamp of the document, which is a signature too', () => {
    expect(inspectPdf(bytes('<< /Type/DocTimeStamp /ByteRange[0 10 20 30] >>')).isSigned).toBe(true);
  });

  it('should not take a form field that is not signed yet for a signature', () => {
    expect(inspectPdf(bytes('<< /FT /Sig /T (Signature1) /Rect [0 0 100 50] >>')).isSigned).toBe(false);
  });

  it('should not take the words in a text for a signature', () => {
    expect(inspectPdf(bytes('(The /ByteRange of a signature) Tj')).isSigned).toBe(false);
  });

  it('should find a signature in a large file, also where two pieces of it meet', () => {
    const piece = 1 << 22;
    for (const start of [piece - 30, piece + 5, 2 * piece - 8]) {
      const file = new Uint8Array(2 * piece + 4000).fill(0x20);
      file.set(bytes(SIGNATURE), start);
      expect(inspectPdf(file).isSigned).toBe(true);
    }
  });

  it('should find that a PDF is protected, however its key is written', () => {
    expect(inspectPdf(bytes('trailer\n<< /Root 1 0 R /Encrypt 12 0 R /ID [<00><00>] >>')).isEncrypted).toBe(true);
    expect(inspectPdf(bytes('<< /Type /XRef /Encrypt<</Filter /Standard /V 5>> >>')).isEncrypted).toBe(true);
    expect(inspectPdf(bytes('<< /Type /Catalog /EncryptMetadata false >>')).isEncrypted).toBe(false);
  });
});
