const LARGE_PART = 8 * 1024 * 1024;
const SMALL_PART = 64 * 1024;
const OVERLAP = 4096; // More than the text around an object that has to be read at once.
const OBJECT_HEADER = /(\d+)\s+\d+\s+obj\b/g;

// Every byte becomes one character, so positions in the text are positions in the file.
const toText = (data: BufferSource) => new TextDecoder('latin1').decode(data);

const readText = async (file: Blob, start: number, end: number) =>
    toText(await file.slice(Math.max(start, 0), end).arrayBuffer());

/** Finds text in a file of any size. Reads it in parts, so that the page stays responsive. */
export async function* findInFile(file: Blob, pattern: RegExp, from = 0, partSize = LARGE_PART) {
    for (let start = from; start < file.size; start += partSize) {
        const text = await readText(file, start, start + partSize + OVERLAP);
        for (const match of text.matchAll(pattern)) {
            if (match.index < partSize) yield { text: match[0], position: start + match.index };
        }
    }
}

/** Finds text that is probably close by. Returns the end of the file if there is none. */
async function findNext(file: Blob, pattern: RegExp, from: number) {
    for await (const { position } of findInFile(file, pattern, from, SMALL_PART)) return position;
    return file.size;
}

/** Decompresses as much as possible. A damaged stream still gives everything before the damage. */
async function inflate(data: Uint8Array<ArrayBuffer>) {
    const { readable, writable } = new DecompressionStream('deflate');
    const chunks: Uint8Array[] = [];
    const reader = readable.getReader();
    const reading = (async () => {
        for (let part = await reader.read(); !part.done; part = await reader.read()) chunks.push(part.value);
    })().catch(() => {});

    const writer = writable.getWriter();
    try {
        // An error discards the output that was not read yet. Every write waits until the
        // output of the previous one was read, so small parts keep the loss small.
        for (let i = 0; i < data.length; i += 1024) await writer.write(data.subarray(i, i + 1024));
        await writer.write(new Uint8Array(0));
        await writer.close();
    } catch {
        // The chunks up to here are still good.
    }
    await reading;

    const result = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
}

/** Reads the objects that are compressed together in the object stream around a position. */
async function readObjectStream(file: Blob, position: number) {
    const start = Math.max(position - OVERLAP, 0);
    const text = await readText(file, start, position + OVERLAP);
    const dictStart = text.lastIndexOf('obj', position - start);
    const dictEnd = text.indexOf('stream', position - start);
    const dict = text.slice(dictStart, dictEnd);
    const count = Number(/\/N\s+(\d+)/.exec(dict)?.[1]);
    const first = Number(/\/First\s+(\d+)/.exec(dict)?.[1]);
    if (dictStart < 0 || dictEnd < 0 || !count || !first) return null;

    const lineEnd = /^\r?\n?/.exec(text.slice(dictEnd + 'stream'.length))[0].length;
    const dataStart = start + dictEnd + 'stream'.length + lineEnd;
    const dataEnd = await findNext(file, /\r?\n?endstream/g, dataStart);
    const raw = new Uint8Array(await file.slice(dataStart, dataEnd).arrayBuffer());
    const data = /\/Filter\b/.test(dict) ? await inflate(raw) : raw;

    // It starts with the number and the position of every object.
    const header = (toText(data.subarray(0, first)).match(/\d+/g) || []).map(Number);
    const objects: { id: number; body: Uint8Array<ArrayBuffer> }[] = [];
    for (let i = 0; i < count; i++) {
        const [id, bodyStart, , nextStart] = header.slice(i * 2, i * 2 + 4);
        const bodyEnd = i === count - 1 ? data.length : first + nextStart;
        if (first + bodyStart >= data.length || !(bodyEnd <= data.length)) break; // The rest is cut off.
        objects.push({ id, body: data.slice(first + bodyStart, bodyEnd) });
    }
    return { objects, end: dataEnd };
}

/**
 * Compresses the attached PDF whose data starts at a position. Otherwise its
 * objects would be mixed up with the ones of the document it is attached to.
 */
async function hideAttachedPdf(file: Blob, position: number) {
    const start = Math.max(position - OVERLAP, 0);
    const text = await readText(file, start, position);
    const dictStart = text.lastIndexOf(' obj') + ' obj'.length;
    const dict = text.slice(dictStart, text.lastIndexOf('stream'));
    const length = /\/Length\s+(\d+)\b(?!\s+\d+\s+R)/.exec(dict);
    if (!length || /\/Filter\b/.test(dict)) return null;

    const end = position + Number(length[1]);
    const after = await readText(file, end, end + 20);
    if (after && !after.trimStart().startsWith('endstream')) return null;

    const stream = file.slice(position, end).stream().pipeThrough(new CompressionStream('deflate'));
    const data = await new Response(stream).arrayBuffer();
    const newDict = dict.replace(length[0], `/Filter /FlateDecode /Length ${data.byteLength}`);
    return { start: start + dictStart, end, content: [newDict, 'stream\n', data] };
}

/**
 * Makes a PDF readable whose table of contents is damaged or lost, for example
 * because the end is missing after an interrupted download. qpdf still finds the
 * objects by itself, but not all the compressed ones, or which object to start from.
 * Returns nothing if the start object is lost too. Does not work with encrypted files.
 */
export async function rebuildPdf(file: Blob) {
    const parts: BlobPart[] = [];
    let copiedUpTo = 0;
    let catalogId: number | undefined;
    let info = ''; // Points to the title, the author, and so on.

    for await (const { text, position } of findInFile(file, /\/Type\s*\/(?:ObjStm|Catalog)\b|\/Info\s+\d+\s+\d+\s+R\b|stream\r?\n%PDF-/g)) {
        if (position < copiedUpTo) continue; // Inside a stream that was already handled.
        if (text.startsWith('stream')) {
            const attached = await hideAttachedPdf(file, position + text.indexOf('%PDF-'));
            if (attached) {
                parts.push(file.slice(copiedUpTo, attached.start), ...attached.content);
                copiedUpTo = attached.end;
            }
            continue;
        }
        if (text.startsWith('/Info')) {
            info = ` ${text}`;
            continue;
        }
        if (text.endsWith('Catalog')) {
            const before = await readText(file, position - OVERLAP, position);
            const header = [...before.matchAll(OBJECT_HEADER)].pop();
            if (header) catalogId = Number(header[1]);
            continue;
        }

        const stream = await readObjectStream(file, position);
        if (!stream?.objects.length) continue;
        // If there are several versions of an object, the last one in the file counts.
        // So these have to stay at the place where they were.
        const objectEnd = await findNext(file, /endobj/g, stream.end);
        const end = Math.min(objectEnd + 'endobj'.length, file.size);
        parts.push(file.slice(copiedUpTo, end), '\n');
        copiedUpTo = end;
        for (const { id, body } of stream.objects) {
            parts.push(`${id} 0 obj\n`, body, '\nendobj\n');
            if (/\/Type\s*\/Catalog\b/.test(toText(body))) catalogId = id;
        }
    }

    if (catalogId === undefined) return null;
    parts.push(file.slice(copiedUpTo), `\ntrailer\n<< /Root ${catalogId} 0 R${info} /Size 1 >>\nstartxref\n0\n%%EOF\n`);
    return new Blob(parts, { type: 'application/pdf' });
}
