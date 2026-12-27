import { EditError, type PageInfo, type Picture, type TextLine } from './edit-engine.js';
import type { Edit, EditOutcome } from './edit-session.js';
import type { WorkerReplies, WorkerReply, WorkerRequest } from './edit-worker.js';

/** The engine that changes text, as the page uses it: every call is answered later. */
export interface EditClient {
    /** Sizes of the pages as they are shown, in points. */
    sizes: { width: number; height: number }[];
    info(page: number): Promise<PageInfo>;
    render(page: number, scale: number): Promise<Picture>;
    lines(page: number): Promise<TextLine[]>;
    addFont(key: string, bytes: ArrayBuffer): Promise<void>;
    apply(edit: Edit): Promise<EditOutcome>;
    preview(edit: Edit, scale: number): Promise<WorkerReplies['preview']>;
    /** Takes the last change back. Resolves with the page that it was on. */
    undo(): Promise<number | null>;
    save(): Promise<Uint8Array>;
    /** Stops at once. Calls that are not answered yet never are. */
    close(): void;
}

type Sent = WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, 'id'> : never) : never;

const createWorker = () => new Worker(new URL('./edit-worker.ts', import.meta.url), { type: 'module' });

/**
 * Opens a PDF in an engine of its own. The engine is the same program that the PDF
 * editor shows pages with, so it is not downloaded again.
 */
export async function openEditClient(wasm: ArrayBuffer, bytes: Uint8Array, password?: string, makeWorker: () => Worker = createWorker): Promise<EditClient> {
    const worker = makeWorker();
    const calls = new Map<number, { resolve: (reply: WorkerReply) => void; reject: (error: Error) => void }>();
    let lastId = 0;
    let failure: Error | null = null;

    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        const call = calls.get(data.id);
        calls.delete(data.id);
        if ('error' in data) call?.reject(data.reason ? new EditError(data.reason as EditError['reason'], data.error) : new Error(data.error));
        else call?.resolve(data);
    };
    // Out of memory, for example. Nothing that was asked for will be answered.
    worker.onerror = (event) => {
        failure = new Error(event.message || 'The engine that changes text stopped.');
        calls.forEach(({ reject }) => reject(failure));
        calls.clear();
    };
    const call = <K extends keyof WorkerReplies>(request: Sent & { type: K }, transfer: Transferable[] = []) => new Promise<WorkerReplies[K]>((resolve, reject) => {
        if (failure) return reject(failure);
        const id = ++lastId;
        calls.set(id, { resolve: resolve as unknown as (reply: WorkerReply) => void, reject });
        return worker.postMessage({ ...request, id }, transfer);
    });

    // Copies: the editor goes on using its own.
    const file = bytes.slice().buffer;
    const program = wasm.slice(0);
    let sizes: EditClient['sizes'];
    try {
        ({ sizes } = await call({ type: 'open', wasm: program, bytes: file, password }, [program, file]));
    } catch (e) {
        worker.terminate();
        throw e;
    }

    return {
        sizes,
        info: async page => (await call({ type: 'info', page })).info,
        render: async (page, scale) => (await call({ type: 'render', page, scale })).picture,
        lines: async page => (await call({ type: 'lines', page })).lines,
        addFont: async (key, font) => { await call({ type: 'font', key, bytes: font }, [font]); },
        apply: async edit => (await call({ type: 'apply', edit })).outcome,
        preview: (edit, scale) => call({ type: 'preview', edit, scale }),
        undo: async () => (await call({ type: 'undo' })).page,
        save: async () => new Uint8Array((await call({ type: 'save' })).bytes),
        close: () => worker.terminate(),
    };
}
