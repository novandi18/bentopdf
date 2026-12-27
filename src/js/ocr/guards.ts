/**
 * What has to be known about a PDF before it is changed: whether it is signed, and
 * whether it is protected. Both are read from the bytes of the file, which is fast
 * and also works when the file cannot be opened without a password.
 */

/** Size of the pieces in which a file is searched, so that a large file is never one large string. */
const PIECE = 1 << 22;
/** Longer than the longest text that is looked for, so that it is also found where two pieces meet. */
const OVERLAP = 64;

function contains(bytes: Uint8Array, pattern: RegExp) {
    const decoder = new TextDecoder('latin1');
    for (let start = 0; start < bytes.length; start += PIECE) {
        if (pattern.test(decoder.decode(bytes.subarray(start, start + PIECE + OVERLAP)))) return true;
    }
    return false;
}

export interface PdfGuards {
    /** Has a digital signature, which any change of the file makes invalid. */
    isSigned: boolean;
    /** Has a password, or restricts what may be done with it. */
    isEncrypted: boolean;
}

/**
 * A signature names the bytes of the file that it covers, and how it was made. Both
 * are written plainly, also in a protected file.
 */
export function inspectPdf(bytes: Uint8Array): PdfGuards {
    return {
        isSigned: contains(bytes, /\/ByteRange\s*\[/) && contains(bytes, /\/SubFilter\s*\/|\/Type\s*\/(Sig|DocTimeStamp)\b/),
        isEncrypted: contains(bytes, /\/Encrypt\s*(\d+\s+\d+\s+R|<<)/),
    };
}

export const SIGNED_WARNING = 'This PDF is digitally signed. Changing it makes the signature invalid.';
