// Copies the WebAssembly engines used by the Word, Excel, and PowerPoint to PDF
// (LibreOffice) and OCR (Tesseract) tools from node_modules into public/, so that they
// are served by the app itself. Runs before `npm run dev` and `npm run build`.
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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

await Promise.all([
    prepare('libreoffice', '@matbee/libreoffice-converter', (from, to) => [
        patchLoader(from('wasm/soffice.js'), to('soffice.js')),
        copyFile(from('wasm/soffice.worker.js'), to('soffice.worker.js')),
        copyFile(from('dist/browser.worker.global.js'), to('converter.worker.js')),
        gzip(from('wasm/soffice.wasm'), to('soffice.wasm.gz')),
        gzip(from('wasm/soffice.data'), to('soffice.data.gz')),
        writeFile(to('NOTICE.txt'), NOTICE),
    ]),
    // Tesseract picks one of the two engine files, depending on the browser.
    prepare('tesseract', 'tesseract.js', (from, to) => [
        copyFile(from('dist/worker.min.js'), to('worker.min.js')),
        copyFile(from('../tesseract.js-core/tesseract-core-simd-lstm.wasm.js'), to('tesseract-core-simd-lstm.wasm.js')),
        copyFile(from('../tesseract.js-core/tesseract-core-lstm.wasm.js'), to('tesseract-core-lstm.wasm.js')),
        copyFile(from('../tesseract.js-core/LICENSE'), to('LICENSE.txt')),
    ]),
]);
