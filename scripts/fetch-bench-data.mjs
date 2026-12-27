// Downloads the scans with known text that the accuracy benchmark reads with
// "npm run bench:ocr -- --data". They are listed in bench/datasets.json, each with the
// SHA-256 that it has to have, and are put into bench/data, which is not part of the
// repository. Pictures that browsers cannot show (TIFF) are saved as PNG.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import upng from '@pdf-lib/upng';
import UTIF from 'utif2';

// Made for browsers: as a module of Node it is wrapped once more.
const UPNG = upng.default ?? upng;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(root, 'bench/data');
const { sets } = JSON.parse(readFileSync(resolve(root, 'bench/datasets.json'), 'utf8'));

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

/** The file as it was downloaded before, or from its address. Refuses bytes that are not the expected ones. */
async function fetchChecked(url, expected, cache) {
    if (existsSync(cache)) {
        const kept = readFileSync(cache);
        if (sha256(kept) === expected) return kept;
    }
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== expected) throw new Error(`${url} is not the file that bench/datasets.json expects: its SHA-256 is ${sha256(bytes)}.`);
    writeFileSync(cache, bytes);
    return bytes;
}

/** A TIFF as PNG, which every browser reads. */
function toPng(bytes) {
    const [first] = UTIF.decode(bytes);
    UTIF.decodeImage(bytes, first);
    const { width, height } = first;
    const pixels = UTIF.toRGBA8(first);
    return Buffer.from(UPNG.encode([pixels.buffer], width, height, 0));
}

const index = [];
for (const set of sets) {
    const folder = resolve(target, set.id);
    mkdirSync(resolve(folder, 'source'), { recursive: true });
    for (const page of set.pages) {
        const image = await fetchChecked(set.base + page.image, page.imageSha256, resolve(folder, 'source', page.image));
        const text = await fetchChecked(set.base + page.text, page.textSha256, resolve(folder, 'source', page.text));
        const isTiff = /\.tiff?$/i.test(page.image);
        const file = isTiff ? page.image.replace(/\.tiff?$/i, '.png') : page.image;
        if (!existsSync(resolve(folder, file))) writeFileSync(resolve(folder, file), isTiff ? toPng(image) : image);
        index.push({ set: set.id, name: page.name, file: `${set.id}/${file}`, text: text.toString('utf8'), languages: page.languages });
        console.log(`${set.id}: ${page.name}`);
    }
}
writeFileSync(resolve(target, 'index.json'), JSON.stringify(index, null, 1));
console.log(`\n${index.length} scans are in bench/data.`);
