import { inspectPdf } from '../ocr/guards.js';
import { protectLike, QpdfFailure, unlockPdf } from '../utils/qpdf.js';
import type { EditorSession } from './pdf-editor.js';

/**
 * Asks for the password of the PDF, with a sentence that says why. Resolves with what
 * was typed, or with nothing when no password is given.
 */
export type AskPassword = (message: string) => Promise<string | null>;

export const PASSWORD_MESSAGES = {
    first: 'This PDF is protected. To recognize or change its text, enter its password.',
    wrong: 'That is not a password of this PDF. Please try again.',
    /** The PDF opens for everyone, and only restricts what may be done with it. */
    restricted: 'This PDF does not allow changes. To recognize or change its text, enter the password of its owner.',
    /** The password that was typed opens the PDF, and no more. */
    reader: 'This password opens the PDF, but it does not allow changes. Enter the password of its owner.',
};

/**
 * The editor for code that works on the PDF itself, which cannot read a protected one.
 * It gets the PDF without its protection, and what it writes is protected again as the
 * PDF was: with the same passwords and the same permissions.
 *
 * The password is asked for once, when the PDF is first needed, and kept until the
 * editor is closed. A password that does not allow changes is not enough: everything
 * this code does with the PDF changes it.
 */
export function unlockSession(session: EditorSession, ask: AskPassword): EditorSession {
    /** The password that took the protection off. */
    let password: string | null = null;
    /** The PDF as it was protected when it was last read. Nothing when it was not. */
    let protectedPdf: Uint8Array | null = null;

    async function unlock(bytes: Uint8Array) {
        // First without a password, or with the one that worked before.
        let candidate = password ?? '';
        let wasAsked = false;
        for (;;) {
            let message: string;
            try {
                const unlocked = await unlockPdf(bytes, candidate);
                if (unlocked.mayModify) {
                    password = candidate;
                    return unlocked.pdf;
                }
                message = wasAsked ? PASSWORD_MESSAGES.reader : PASSWORD_MESSAGES.restricted;
            } catch (e) {
                if (!(e instanceof QpdfFailure) || e.reason !== 'password') throw e;
                message = wasAsked ? PASSWORD_MESSAGES.wrong : PASSWORD_MESSAGES.first;
            }
            const answer = await ask(message);
            if (answer === null || session.signal.aborted) throw new DOMException('No password was given.', 'AbortError');
            candidate = answer;
            wasAsked = true;
        }
    }

    return {
        ...session,
        async getBytes() {
            const bytes = await session.getBytes();
            if (!inspectPdf(bytes).isEncrypted) {
                protectedPdf = null;
                return bytes;
            }
            const unlocked = await unlock(bytes);
            protectedPdf = bytes;
            return unlocked;
        },
        async replaceDocument(bytes, ...where) {
            if (!protectedPdf || password === null) return session.replaceDocument(bytes, ...where);
            // The editor opens it with the password, and does not ask for it again.
            return session.replaceDocument(await protectLike(bytes, protectedPdf, password), where[0], password);
        },
    };
}
