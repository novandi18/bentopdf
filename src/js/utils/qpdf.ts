import { createQpdf, QpdfError } from '@mssio/qpdf-wasm';
import type { Qpdf } from '@mssio/qpdf-wasm';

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
const SUCCESS_WITH_WARNINGS = 3; // For example after repairing a damaged file.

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

/** Writes a new version of a PDF. The options are those of the qpdf command line. */
export async function runQpdf(file: File, options: string[]) {
    return withQpdf(async qpdf => {
        const { exitCode, stderr, files } = await qpdf.run(
            [...options, 'input.pdf', 'output.pdf'],
            { files: { 'input.pdf': file } },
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
