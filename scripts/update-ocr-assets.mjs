// Rewrites the lists of OCR files in scripts/ocr-assets.json, with the size and the
// SHA-256 of each. scripts/prepare-engines.mjs downloads the files of these lists and
// compares them with it. Run this by hand:
//
//   node scripts/update-ocr-assets.mjs languages   after changing src/js/config/tesseract-languages.ts
//   node scripts/update-ocr-assets.mjs models      after changing src/js/ocr/engines/paddle-models.ts
//
// For the languages, jsDelivr reports the size and the SHA-256. The models have to be
// downloaded to know them (about 120 MB).
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = join(root, 'scripts', 'ocr-assets.json');

const PACKAGE_VERSION = '1.0.0';
// The smaller of the two kinds of data. Enough for the LSTM engine, which is the one used.
const DATA_VERSION = '4.0.0_best_int';
const ORIENTATION = 'osd'; // Not a language. Finds out which way up a page is.

const megabytes = files => (files.reduce((sum, [, { size }]) => sum + size, 0) / 1024 / 1024).toFixed(0);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8').catch(() => '{}'));
const save = () => writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

async function describe(code) {
    const url = `https://data.jsdelivr.com/v1/packages/npm/@tesseract.js-data/${code}@${PACKAGE_VERSION}?structure=flat`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${code}: jsDelivr responded with ${response.status}`);
    const { files } = await response.json();
    const file = files.find(({ name }) => name === `/${DATA_VERSION}/${code}.traineddata.gz`);
    if (!file) throw new Error(`${code}: there is no ${DATA_VERSION} file in the package.`);
    return [code, { size: file.size, sha256: file.hash }];
}

async function updateLanguages() {
    const languages = await readFile(join(root, 'src/js/config/tesseract-languages.ts'), 'utf8');
    const codes = [...languages.matchAll(/"(\w+)":\s*"/g)].map(match => match[1]);
    if (codes.length < 50) throw new Error('Could not read the language codes.');

    const files = [];
    for (const code of [...codes, ORIENTATION].sort()) {
        files.push(await describe(code));
        process.stdout.write('.');
    }
    manifest.tessdata = {
        version: DATA_VERSION,
        source: `https://cdn.jsdelivr.net/npm/@tesseract.js-data/{code}@${PACKAGE_VERSION}/${DATA_VERSION}/{code}.traineddata.gz`,
        files: Object.fromEntries(files),
    };
    await save();
    console.log(`\n${files.length} language files, ${megabytes(files)} MB in total.`);
}

// The models of PP-OCRv5 as PaddleOCR publishes them, for ONNX Runtime.
const MODEL_SOURCE = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/{code}_onnx_infer.tar';

async function updateModels() {
    const source = await readFile(join(root, 'src/js/ocr/engines/paddle-models.ts'), 'utf8');
    const constant = name => source.match(new RegExp(`${name} = '([^']+)'`))?.[1];
    const packs = [...source.matchAll(/id: '(\w+)',[^}]*?model: '([\w-]+)'/g)].map(([, id, name]) => [id, name]);
    const models = [[constant('DETECTION_ID'), constant('DETECTION_MODEL')], ...packs];
    if (packs.length < 5 || models.flat().some(value => !value)) throw new Error('Could not read the models.');

    const files = [];
    for (const [id, name] of models) {
        const response = await fetch(MODEL_SOURCE.replaceAll('{code}', name));
        if (!response.ok) throw new Error(`${name}: the server responded with ${response.status}`);
        const data = Buffer.from(await response.arrayBuffer());
        files.push([id, { name, size: data.length, sha256: createHash('sha256').update(data).digest('base64') }]);
        process.stdout.write('.');
    }
    manifest.models = { version: constant('MODEL_VERSION'), source: MODEL_SOURCE, files: Object.fromEntries(files) };
    await save();
    console.log(`\n${files.length} model files, ${megabytes(files)} MB in total.`);
}

const [part] = process.argv.slice(2);
if (part !== 'models') await updateLanguages();
if (part !== 'languages') await updateModels();
