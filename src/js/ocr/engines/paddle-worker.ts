import * as ort from 'onnxruntime-web';
import { PaddleOCR } from '@paddleocr/paddleocr-js';

/**
 * Runs PP-OCRv5 away from the page, which stays usable meanwhile. PaddleOCR.js has a
 * worker of its own, but that one downloads the models itself. Here they are handed
 * over by the page, which keeps them on the device (src/js/utils/ocr-models.ts).
 */

/** A model as PaddleOCR publishes it: a .tar file with the network and its settings. */
export interface ModelFile {
    name: string;
    data: ArrayBuffer;
}

export type WorkerRequest =
    | {
        type: 'start';
        id: number;
        detection: ModelFile;
        recognition: ModelFile;
        /** The WebAssembly program of ONNX Runtime, and the folder with its script. */
        runtime: ArrayBuffer;
        runtimeUrl: string;
        /** Longest side of the picture in which the lines are looked for, in pixels. */
        detectionSize: number;
    }
    | { type: 'recognize'; id: number; image: ImageBitmap };

/** A line of text: its corners from the top left, clockwise, and how sure the engine is, 0 to 1. */
export interface RecognizedLine {
    poly: [number, number][];
    text: string;
    score: number;
}

export type WorkerReply =
    | { id: number; error: string }
    | { id: number; backend: string }
    | { id: number; lines: RecognizedLine[] };

type Engine = Awaited<ReturnType<typeof PaddleOCR.create>>;

let engine: Engine | null = null;

/**
 * PaddleOCR.js turns a picture into pixels with a canvas of the page, which a worker
 * does not have. This does the same with the canvas that workers have.
 */
function toPixels(cv: { matFromImageData(data: ImageData): { delete(): void } }, image: ImageBitmap) {
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    const mat = cv.matFromImageData(context.getImageData(0, 0, image.width, image.height));
    return { width: image.width, height: image.height, mat, dispose: () => mat.delete() };
}

/**
 * ONNX Runtime warns about each part of a model that is not used, which is dozens of
 * lines for every model, and nothing that can be changed here. PaddleOCR.js has no
 * setting for it, so the sessions that it starts are told to report errors only.
 */
function quietSessions() {
    const sessions = ort.InferenceSession as unknown as { create(model: unknown, options?: object): Promise<unknown>; isQuiet?: boolean };
    if (sessions.isQuiet) return;
    const create = sessions.create.bind(sessions);
    sessions.create = (model, options) => create(model, { ...options, logSeverityLevel: 3 });
    sessions.isQuiet = true;
}

async function start(request: Extract<WorkerRequest, { type: 'start' }>) {
    const files = new Map([request.detection, request.recognition].map(({ name, data }) => [name, data]));
    // The program is given, and so not downloaded. Its script is loaded from this site.
    ort.env.wasm.wasmBinary = request.runtime;
    quietSessions();
    engine = await PaddleOCR.create({
        worker: false,
        fetch: async name => new Response(files.get(String(name))),
        textDetectionModelName: request.detection.name,
        textDetectionModelAsset: { url: request.detection.name },
        textRecognitionModelName: request.recognition.name,
        textRecognitionModelAsset: { url: request.recognition.name },
        // The default is for photos. The small letters of a page need a larger picture.
        textDetLimitSideLen: request.detectionSize,
        textDetLimitType: 'max',
        ortOptions: { backend: 'auto', wasmPaths: request.runtimeUrl },
    });
    (engine as unknown as { sourceToMat: typeof toPixels }).sourceToMat = toPixels;
    return { backend: engine.getInitializationSummary()?.recProvider ?? '' };
}

async function recognize({ image }: Extract<WorkerRequest, { type: 'recognize' }>) {
    try {
        const [result] = await engine.predict(image);
        return { lines: result.items.map(({ poly, text, score }) => ({ poly, text, score })) };
    } finally {
        image.close();
    }
}

// The types of a worker are not loaded: they would change those of the whole app.
const scope = self as unknown as {
    onmessage: (event: MessageEvent<WorkerRequest>) => void;
    postMessage(reply: WorkerReply): void;
};

scope.onmessage = async ({ data }) => {
    try {
        const reply = data.type === 'start' ? await start(data) : await recognize(data);
        scope.postMessage({ id: data.id, ...reply });
    } catch (e) {
        scope.postMessage({ id: data.id, error: String(e instanceof Error ? e.message : e) });
    }
};
