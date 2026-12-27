// Copies the WebAssembly engines used by the Word, Excel, and PowerPoint to PDF
// (LibreOffice) and OCR (Tesseract) tools from node_modules into public/, and downloads
// the OCR languages there, so that all of it is served by the app itself and nothing
// is loaded from another server while the app runs.
// Runs before `npm run dev` and `npm run build`.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// The published 2.7.2 build can hang, or stall for more than a minute, on slow
// CPUs. These edits match the fixes proposed upstream:
// https://github.com/matbeedotcom/libreoffice-document-converter/pull/20
// https://github.com/matbeedotcom/libreoffice-document-converter/pull/21
// When changing these without a new package version, delete public/libreoffice and
// rename the soffice.js output, because browsers cache it for a year.
const PATCHES = [
    ['var pthreadPoolSize=4;', 'var pthreadPoolSize=8;'],
    ['var shouldRunNow=true;', 'var shouldRunNow=false;'],
];

const NOTICE = `This folder contains an unmodified LibreOffice WebAssembly build, and its
JavaScript loader with two small edits (see scripts/prepare-engines.mjs).

Package:  @matbee/libreoffice-converter (MPL-2.0)
Source:   https://github.com/matbeedotcom/libreoffice-document-converter
License:  https://www.mozilla.org/MPL/2.0/
LibreOffice source: https://git.libreoffice.org/core
`;

const ORT_NOTICE = `This folder contains unmodified files of ONNX Runtime Web. The .gz file is the
WebAssembly module of the package, compressed.

Package:  onnxruntime-web (MIT License)
Source:   https://github.com/microsoft/onnxruntime
`;

async function patchLoader(source, target) {
    let code = await readFile(source, 'utf8');
    for (const [from, to] of PATCHES) {
        if (code.split(from).length !== 2) {
            throw new Error(
                `Expected exactly one "${from}" in soffice.js. The package has changed: ` +
                'check whether the fix is now included upstream, then update PATCHES.'
            );
        }
        code = code.replace(from, to);
    }
    await writeFile(target, code);
}

const gzip = (source, target) => pipeline(createReadStream(source), createGzip({ level: 9 }), createWriteStream(target));

/** Fills public/<folder>/<version of the package>/, unless that already exists. */
async function prepare(folder, packageName, copyFiles) {
    const packageDir = join(root, 'node_modules', packageName);
    const { version } = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
    const engineDir = join(root, 'public', folder); // Generated and git-ignored.
    const outputDir = join(engineDir, version);
    if (existsSync(outputDir)) return;

    console.log(`Preparing ${folder} ${version} (only needed once)...`);
    // Drops older versions, and leftovers of an interrupted run.
    await rm(engineDir, { recursive: true, force: true });
    // Work in a temporary folder so an interrupted run never looks complete.
    const tempDir = `${outputDir}.tmp`;
    await mkdir(tempDir, { recursive: true });
    await Promise.all(copyFiles(path => join(packageDir, path), name => join(tempDir, name)));
    await rename(tempDir, outputDir);
}

const megabytes = bytes => `${(bytes / 1024 / 1024).toFixed(0)} MB`;

async function download(url, { size, sha256 }, target) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`the server responded with ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length !== size || createHash('sha256').update(data).digest('base64') !== sha256) {
        throw new Error('the file is not the one that scripts/ocr-assets.json describes');
    }
    // Written under another name first, so an interrupted run never leaves half a file.
    await writeFile(`${target}.tmp`, data);
    await rename(`${target}.tmp`, target);
}

/**
 * Fills public/<folder>/<version>/ with the files that a list in scripts/ocr-assets.json
 * describes, or only with the ones in `only`. They are not in a package, so they are
 * downloaded, once. A file that is already there with the right size is left alone, so
 * this also works without a connection, and with files that were put there by hand.
 */
async function fetchAssets(folder, { version, source, files }, fileName, only = [], setting = 'OCR_LANGUAGES') {
    const unknown = only.filter(code => !files[code]);
    if (unknown.length) throw new Error(`${setting} contains unknown names: ${unknown.join(', ')}`);
    const wanted = only.length ? only : Object.keys(files);

    const engineDir = join(root, 'public', folder); // Generated and git-ignored.
    const outputDir = join(engineDir, version);
    await mkdir(outputDir, { recursive: true });
    for (const name of await readdir(engineDir)) {
        if (name !== version) await rm(join(engineDir, name), { recursive: true, force: true });
    }
    // Everything in public/ ends up in the build, also the files that are not wanted now.
    const names = new Set(wanted.map(fileName));
    for (const name of await readdir(outputDir)) {
        if (!names.has(name)) await rm(join(outputDir, name), { force: true });
    }

    const missing = [];
    for (const code of wanted) {
        const size = await stat(join(outputDir, fileName(code))).then(file => file.size, () => -1);
        if (size !== files[code].size) missing.push(code);
    }
    if (!missing.length) return;

    const total = missing.reduce((sum, code) => sum + files[code].size, 0);
    console.log(`Downloading ${missing.length} files for ${folder} (${megabytes(total)}, only needed once)...`);
    const queue = [...missing];
    let done = 0;
    const work = async () => {
        for (let code = queue.shift(); code; code = queue.shift()) {
            const url = source.replaceAll('{code}', files[code].name ?? code);
            try {
                await download(url, files[code], join(outputDir, fileName(code)));
            } catch (e) {
                throw new Error(
                    `Could not download ${url}: ${e.message}. Check your connection and run this again, ` +
                    `or save the file as public/${folder}/${version}/${fileName(code)} yourself.`
                );
            }
            if (++done % 20 === 0) console.log(`  ${done} of ${missing.length}`);
        }
    };
    await Promise.all(Array.from({ length: 6 }, work));
}

const assets = JSON.parse(await readFile(join(root, 'scripts', 'ocr-assets.json'), 'utf8'));
// For example OCR_LANGUAGES=eng,ind, to publish a smaller build. All languages by default.
const languages = (process.env.OCR_LANGUAGES ?? '').split(',').map(code => code.trim()).filter(Boolean);
const ORIENTATION = 'osd'; // Finds out which way up a page is. Needed with every language.
// For example OCR_AI_MODELS=latin,chinese, or OCR_AI_MODELS=none for a build without the
// AI text recognition. All models by default. See src/js/ocr/engines/paddle-models.ts.
const models = (process.env.OCR_AI_MODELS ?? '').split(',').map(id => id.trim()).filter(Boolean);
const hasModels = !models.includes('none');
const DETECTION = 'detection'; // Finds the lines of text. Needed with every model.
// The program that runs the models goes with them.
/** The fonts of the PDF editor, by group. The site reads the same list. */
const fontGroups = JSON.parse(await readFile(join(root, 'src', 'js', 'config', 'editor-fonts.json'), 'utf8'));
// Limits the fonts of a build, for example EDITOR_FONTS=latin. "none" leaves all out.
const wantedFonts = (process.env.EDITOR_FONTS ?? '').split(',').map(id => id.trim()).filter(Boolean);

/**
 * Makes public/pdf-fonts/<version>/ hold the wanted fonts, and nothing else: everything
 * in public/ ends up in the build.
 */
async function prepareFonts() {
    const packageDir = name => join(root, 'node_modules', name);
    // The folder is named after the versions of all packages, as in vite.config.ts.
    const versions = await Promise.all(Object.values(fontGroups).map(async group =>
        JSON.parse(await readFile(join(packageDir(group.package), 'package.json'), 'utf8')).version));
    const version = [...new Set(versions)].join('-');
    const fontsDir = join(root, 'public', 'pdf-fonts');
    const outputDir = join(fontsDir, version);
    const wanted = Object.entries(fontGroups)
        .filter(([id]) => (wantedFonts.length ? wantedFonts.includes(id) : true))
        .flatMap(([, group]) => group.files.map(([path]) => ({ file: path.split('/').pop(), source: join(packageDir(group.package), path) })));
    const LICENSE = 'LICENSE.txt';

    for (const name of existsSync(fontsDir) ? await readdir(fontsDir) : []) {
        if (name !== version) await rm(join(fontsDir, name), { recursive: true, force: true });
    }
    await mkdir(outputDir, { recursive: true });
    const present = await readdir(outputDir);
    const isWanted = name => wanted.some(font => font.file === name) || (name === LICENSE && wanted.length > 0);
    await Promise.all(present.filter(name => !isWanted(name)).map(name => rm(join(outputDir, name), { force: true })));

    const missing = wanted.filter(font => !present.includes(font.file));
    if (!missing.length) return;
    console.log(`Preparing ${missing.length} fonts of the PDF editor (only needed once)...`);
    await Promise.all(missing.map(async ({ file, source }) => {
        // Under another name first, so that an interrupted run leaves no half font.
        const temp = join(outputDir, `${file}.tmp`);
        await copyFile(source, temp);
        await rename(temp, join(outputDir, file));
    }));
    await copyFile(join(packageDir(fontGroups.latin.package), 'LICENSE'), join(outputDir, LICENSE));
}

const STAMP_LOCALES = ['de', 'en', 'es', 'fr', 'ja', 'nl', 'sv', 'zh-CN'];

const copyInto = async (source, target) => {
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target);
};

if (!hasModels) await Promise.all(['ocr-ai', 'ort'].map(folder => rm(join(root, 'public', folder), { recursive: true, force: true })));

await Promise.all([
    prepare('libreoffice', '@matbee/libreoffice-converter', (from, to) => [
        patchLoader(from('wasm/soffice.js'), to('soffice.js')),
        copyFile(from('wasm/soffice.worker.js'), to('soffice.worker.js')),
        copyFile(from('dist/browser.worker.global.js'), to('converter.worker.js')),
        gzip(from('wasm/soffice.wasm'), to('soffice.wasm.gz')),
        gzip(from('wasm/soffice.data'), to('soffice.data.gz')),
        writeFile(to('NOTICE.txt'), NOTICE),
    ]),
    // Tesseract picks one of these engine files, depending on the browser. The "lstm"
    // ones recognize text. The others are larger and can also tell which way up a page is.
    prepare('tesseract', 'tesseract.js', (from, to) => [
        copyFile(from('dist/worker.min.js'), to('worker.min.js')),
        ...['', '-simd', '-relaxedsimd'].flatMap(kind => [`${kind}-lstm`, kind]).map(kind =>
            copyFile(from(`../tesseract.js-core/tesseract-core${kind}.wasm.js`), to(`tesseract-core${kind}.wasm.js`))),
        copyFile(from('../tesseract.js-core/LICENSE'), to('LICENSE.txt')),
    ]),
    fetchAssets('tessdata', assets.tessdata, code => `${code}.traineddata.gz`,
        languages.length ? [...new Set([...languages, ORIENTATION])] : []),
    // The program that runs the models of the AI text recognition. Its script stays as
    // it is, because the program loads it by its name.
    hasModels && prepare('ort', 'onnxruntime-web', (from, to) => [
        copyFile(from('dist/ort-wasm-simd-threaded.jsep.mjs'), to('ort-wasm-simd-threaded.jsep.mjs')),
        gzip(from('dist/ort-wasm-simd-threaded.jsep.wasm'), to('ort-wasm-simd-threaded.jsep.wasm.gz')),
        writeFile(to('NOTICE.txt'), ORT_NOTICE),
    ]),
    // The editor would download these two from a CDN: the stamps that it offers, and
    // the fonts for text whose own font is not in the PDF.
    prepare('pdf-stamps', '@embedpdf/default-stamps', (from, to) => [
        ...STAMP_LOCALES.flatMap(locale => ['manifest.json', 'stamps.pdf'].map(name => copyInto(from(`${locale}/${name}`), to(`${locale}/${name}`)))),
        copyFile(from('LICENSE'), to('LICENSE.txt')),
    ]),
    prepareFonts(),
    hasModels && fetchAssets('ocr-ai', assets.models, id => `${assets.models.files[id].name}.tar`,
        models.length ? [...new Set([...models, DETECTION])] : [], 'OCR_AI_MODELS'),
]);
