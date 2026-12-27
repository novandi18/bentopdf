import { init } from '@embedpdf/pdfium';
import { EditError, type PageInfo, type Picture, type TextLine } from './edit-engine.js';
import { EditSession, type Edit, type EditOutcome } from './edit-session.js';

/**
 * Runs the engine that changes text away from the page, which stays usable while a
 * large page is drawn or written. One worker holds one PDF.
 */

export type WorkerRequest =
    | { type: 'open'; id: number; wasm: ArrayBuffer; bytes: ArrayBuffer; password?: string }
    | { type: 'info'; id: number; page: number }
    | { type: 'render'; id: number; page: number; scale: number }
    | { type: 'lines'; id: number; page: number }
    | { type: 'font'; id: number; key: string; bytes: ArrayBuffer }
    | { type: 'apply'; id: number; edit: Edit }
    | { type: 'preview'; id: number; edit: Edit; scale: number }
    | { type: 'undo'; id: number }
    | { type: 'save'; id: number };

export interface WorkerReplies {
    open: { sizes: { width: number; height: number }[] };
    info: { info: PageInfo };
    render: { picture: Picture };
    lines: { lines: TextLine[] };
    font: { isLoaded: true };
    apply: { outcome: EditOutcome };
    preview: ReturnType<EditSession['preview']>;
    undo: { page: number | null };
    save: { bytes: ArrayBuffer };
}

export type WorkerReply = { id: number } & (WorkerReplies[keyof WorkerReplies] | { error: string; reason?: string });

let session: EditSession | null = null;

async function answer(request: WorkerRequest): Promise<{ reply: WorkerReplies[keyof WorkerReplies]; transfer?: Transferable[] }> {
    if (request.type === 'open') {
        const module = await init({ wasmBinary: request.wasm });
        module.PDFiumExt_Init();
        session = new EditSession(module, new Uint8Array(request.bytes), request.password);
        return { reply: { sizes: session.sizes() } };
    }
    if (!session) throw new Error('No PDF is open.');
    switch (request.type) {
        case 'info': return { reply: { info: session.pageInfo(request.page) } };
        case 'render': {
            const picture = session.render(request.page, request.scale);
            return { reply: { picture }, transfer: [picture.data.buffer] };
        }
        case 'lines': return { reply: { lines: session.lines(request.page) } };
        case 'font':
            session.addFont(request.key, new Uint8Array(request.bytes));
            return { reply: { isLoaded: true } };
        case 'apply': return { reply: { outcome: session.apply(request.edit) } };
        case 'preview': {
            const reply = session.preview(request.edit, request.scale);
            return { reply, transfer: reply.picture ? [reply.picture.data.buffer] : [] };
        }
        case 'undo': return { reply: { page: session.undo() } };
        case 'save': {
            const saved = session.save();
            const bytes = saved.buffer.slice(saved.byteOffset, saved.byteOffset + saved.byteLength) as ArrayBuffer;
            return { reply: { bytes }, transfer: [bytes] };
        }
    }
}

// The types of a worker are not loaded: they would change those of the whole app.
const scope = self as unknown as {
    onmessage: (event: MessageEvent<WorkerRequest>) => void;
    postMessage(reply: WorkerReply, transfer?: Transferable[]): void;
};

scope.onmessage = async ({ data }) => {
    try {
        const { reply, transfer } = await answer(data);
        scope.postMessage({ id: data.id, ...reply }, transfer);
    } catch (e) {
        scope.postMessage({ id: data.id, error: String(e instanceof Error ? e.message : e), reason: e instanceof EditError ? e.reason : undefined });
    }
};
