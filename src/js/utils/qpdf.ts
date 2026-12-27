import { createQpdf, QpdfError } from '@mssio/qpdf-wasm';
import type { PdfInput, Qpdf } from '@mssio/qpdf-wasm';
import { findInFile, rebuildPdf } from './pdf-rebuild.js';

export class QpdfFailure extends Error {
    constructor(public reason: 'load' | 'password' | 'document', message: string) {
        super(message);
        this.name = 'QpdfFailure';
    }
}

export type Permissions = {
    print: boolean;
    copy: boolean;
    modify: boolean;
    annotate: boolean;
    fillForms: boolean;
    assemble: boolean;
};

const SUCCESS = 0;
const SUCCESS_WITH_WARNINGS = 3; // It repaired a damaged file.

/** Starts qpdf in a worker. Stopping it afterwards also frees its copies of the file and the passwords. */
async function withQpdf<T>(work: (qpdf: Qpdf) => Promise<T>) {
    const qpdf = await createQpdf().catch(e => {
        throw new QpdfFailure('load', `Could not load qpdf: ${e}`);
    });
    try {
        return await work(qpdf);
    } catch (e) {
        if (e instanceof QpdfFailure) throw e;
        const isPassword = e instanceof QpdfError && e.code === 'INVALID_PASSWORD';
        throw new QpdfFailure(isPassword ? 'password' : 'document', String(e));
    } finally {
        qpdf.terminate();
    }
}

/** Whether a PDF has a password, or restricts what readers may do with it. */
export async function isProtected(file: File) {
    try {
        return (await withQpdf(qpdf => qpdf.info(file))).encrypted;
    } catch (e) {
        if (e instanceof QpdfFailure && e.reason === 'password') return true;
        throw e;
    }
}

async function run(qpdf: Qpdf, file: PdfInput, options: string[]) {
    const { exitCode, stderr, files } = await qpdf.run(
        [...options, 'input.pdf', 'output.pdf'],
        { files: { 'input.pdf': file } },
    );
    if (exitCode !== SUCCESS && exitCode !== SUCCESS_WITH_WARNINGS) {
        throw new QpdfFailure(/: invalid password$/m.test(stderr) ? 'password' : 'document', stderr);
    }
    return { pdf: files['output.pdf'], wasDamaged: exitCode === SUCCESS_WITH_WARNINGS, stderr };
}

/**
 * Writes a new version of a PDF. The options are those of the qpdf command line.
 * A damaged PDF is repaired if possible, but some of its contents may be lost.
 */
export async function runQpdf(file: File, options: string[]) {
    return withQpdf(qpdf => run(qpdf, file, options));
}

async function hasMatch(file: Blob, pattern: RegExp) {
    for await (const _ of findInFile(file, pattern)) return true;
    return false;
}

/** Recovers as much of a damaged PDF as possible. An intact PDF keeps its contents. */
export async function repairPdf(file: File) {
    return withQpdf(async qpdf => {
        // Listing all pages again also repairs a damaged list of pages.
        const repair = (input: Blob) => run(qpdf, input, ['--pages', '.', '1-z', '--']);
        const first = await repair(file).catch((e: unknown) => {
            if (e instanceof QpdfFailure) return e;
            throw e;
        });
        const log = first instanceof QpdfFailure ? first.message : first.stderr;

        let result = first;
        if (log) {
            const wasEncrypted = await hasMatch(file, /\/Filter\s*\/Standard\b/g);
            if (!wasEncrypted && log.includes('Attempting to reconstruct cross-reference table')) {
                const rebuilt = await rebuildPdf(file);
                if (rebuilt) result = await repair(rebuilt).catch(() => first);
            }
            // Without the lost key, encrypted pages would only be blank or unreadable.
            if (wasEncrypted && !(result instanceof QpdfFailure) && !(await qpdf.info(new Blob([result.pdf]))).encrypted) {
                throw new QpdfFailure('document', 'The encryption key of the PDF is lost.');
            }
        }
        if (result instanceof QpdfFailure) throw result;

        const { pdf, wasDamaged, stderr } = result;
        const lostPages = stderr.match(/Pages tree includes non-dictionary object/g)?.length ?? 0;
        return { pdf, wasDamaged, lostPages };
    });
}

/** A PDF without its protection, and what the password allows that took it off. */
export interface Unlocked {
    pdf: Uint8Array<ArrayBuffer>;
    /** The password is the one of the owner of the PDF, who may do anything with it. */
    isOwner: boolean;
    /** With this password, the pages may be changed. */
    mayModify: boolean;
}

// A copy for qpdf: it takes the memory of bytes that it is given, and leaves an empty array behind.
const copyOf = (bytes: Uint8Array) => bytes.slice();

/**
 * Takes the protection off a PDF. Rejects with the reason "password" when this is not a
 * password of the PDF. A PDF without protection is given back as it is.
 */
export async function unlockPdf(bytes: Uint8Array, password: string): Promise<Unlocked> {
    return withQpdf(async (qpdf) => {
        // Tells about the protection without reading the pages, so also with a wrong password.
        const { exitCode, stdout, stderr } = await qpdf.run([`--password=${password}`, '--show-encryption', 'input.pdf'], { files: { 'input.pdf': copyOf(bytes) } });
        if (exitCode !== SUCCESS && exitCode !== SUCCESS_WITH_WARNINGS) {
            throw new QpdfFailure(/: invalid password$/m.test(stderr) ? 'password' : 'document', stderr);
        }
        if (/^File is not encrypted$/m.test(stdout)) return { pdf: new Uint8Array(bytes), isOwner: true, mayModify: true };
        if (/^Incorrect password supplied$/m.test(stdout)) throw new QpdfFailure('password', 'This is not a password of the PDF.');
        const isOwner = /^Supplied password is owner password$/m.test(stdout);
        const { pdf } = await run(qpdf, copyOf(bytes), [`--password=${password}`, '--decrypt']);
        return { pdf, isOwner, mayModify: isOwner || /^modify other: allowed$/m.test(stdout) };
    });
}

/**
 * Protects a PDF as another one is protected: with the same passwords, which do not
 * have to be known both, and with the same permissions. The password is one that opens
 * the other PDF.
 */
export async function protectLike(bytes: Uint8Array, protectedPdf: Uint8Array, password: string) {
    return withQpdf(async (qpdf) => {
        const { exitCode, stderr, files } = await qpdf.run(
            ['--copy-encryption=protected.pdf', `--encryption-file-password=${password}`, 'input.pdf', 'output.pdf'],
            { files: { 'input.pdf': copyOf(bytes), 'protected.pdf': copyOf(protectedPdf) } },
        );
        if (exitCode !== SUCCESS && exitCode !== SUCCESS_WITH_WARNINGS) {
            throw new QpdfFailure(/: invalid password$/m.test(stderr) ? 'password' : 'document', stderr);
        }
        return files['output.pdf'];
    });
}

/** Encrypts with AES-256. Without permissions, everyone who can open the file may do anything with it. */
export function encryptionOptions(userPassword: string, ownerPassword: string, permissions?: Permissions) {
    const allow = (isAllowed: boolean) => (isAllowed ? 'y' : 'n');
    return [
        '--encrypt',
        // Written this way, a password may also start with a dash or an at sign.
        `--user-password=${userPassword}`,
        `--owner-password=${ownerPassword}`,
        '--bits=256',
        ...(permissions ? [
            `--print=${permissions.print ? 'full' : 'none'}`,
            `--extract=${allow(permissions.copy)}`,
            `--modify-other=${allow(permissions.modify)}`,
            `--annotate=${allow(permissions.annotate)}`,
            `--form=${allow(permissions.fillForms)}`,
            `--assemble=${allow(permissions.assemble)}`,
        ] : []),
        '--',
    ];
}
