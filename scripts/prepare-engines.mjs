// Copies the LibreOffice WebAssembly engine used by the Word to PDF tool from
// node_modules into public/, so that it is served by the app itself.
// Runs before `npm run dev` and `npm run build`.
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = join(root, 'node_modules/@matbee/libreoffice-converter');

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
JavaScript loader with two small edits (see scripts/prepare-libreoffice.mjs).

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

const { version } = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
const engineDir = join(root, 'public/libreoffice'); // Generated and git-ignored.
const outputDir = join(engineDir, version);

if (!existsSync(outputDir)) {
    console.log(`Preparing LibreOffice ${version} (only needed once)...`);
    // Drops older versions, and leftovers of an interrupted run.
    await rm(engineDir, { recursive: true, force: true });
    // Work in a temporary folder so an interrupted run never looks complete.
    const tempDir = `${outputDir}.tmp`;
    await mkdir(tempDir, { recursive: true });

    await Promise.all([
        patchLoader(join(packageDir, 'wasm/soffice.js'), join(tempDir, 'soffice.js')),
        copyFile(join(packageDir, 'wasm/soffice.worker.js'), join(tempDir, 'soffice.worker.js')),
        copyFile(join(packageDir, 'dist/browser.worker.global.js'), join(tempDir, 'converter.worker.js')),
        gzip(join(packageDir, 'wasm/soffice.wasm'), join(tempDir, 'soffice.wasm.gz')),
        gzip(join(packageDir, 'wasm/soffice.data'), join(tempDir, 'soffice.data.gz')),
        writeFile(join(tempDir, 'NOTICE.txt'), NOTICE),
    ]);
    await rename(tempDir, outputDir);
}
