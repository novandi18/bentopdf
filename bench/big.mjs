// Reads a long PDF of scans with the code of the site in a real browser, and tells how
// long it takes and how much memory the browser needs for it.
//
//   node bench/big.mjs --pages 300
//   node bench/big.mjs --pages 300 --engine paddle --dpi 200
//   node bench/big.mjs --pages 60 --stop 20     (stops after 20 pages, and goes on)
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const pages = Number(option('pages', '300'));
const engine = option('engine', 'tesseract');
const dpi = Number(option('dpi', '150'));
const stop = Number(option('stop', '0'));
const port = Number(option('port', '4176'));

execFileSync(process.execPath, [resolve(root, 'scripts/prepare-engines.mjs')], { cwd: root, stdio: 'inherit' });
const server = await createServer({ root, logLevel: 'error', server: { port, strictPort: true, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', error => console.error('[page]', String(error.stack || error).slice(0, 900)));

/**
 * The memory that the processes of the browser use, in megabytes: all together, and
 * those of each kind. The page and its engines are the "renderer", and the pictures
 * that the page draws are with the "GPU".
 */
async function memory(session) {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    const ids = processInfo.map(({ id }) => id);
    const used = new Map();
    try {
        if (process.platform === 'win32') {
            const { stdout } = await run('powershell', ['-NoProfile', '-Command',
                `Get-Process -Id ${ids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.WorkingSet64)" }`]);
            for (const line of stdout.split(/\r?\n/)) {
                const [id, bytes] = line.trim().split(' ').map(Number);
                if (id) used.set(id, bytes / 1e6);
            }
        } else {
            const { stdout } = await run('ps', ['-o', 'pid=,rss=', '-p', ids.join(',')]);
            for (const line of stdout.split('\n')) {
                const [id, kilobytes] = line.trim().split(/\s+/).map(Number);
                if (id) used.set(id, kilobytes / 1e3);
            }
        }
    } catch {
        return { megabytes: Number.NaN, kinds: {} };
    }
    const kinds = {};
    for (const { id, type } of processInfo) kinds[type] = Math.round((kinds[type] ?? 0) + (used.get(id) ?? 0));
    return { megabytes: [...used.values()].reduce((sum, value) => sum + value, 0), kinds };
}

try {
    await page.goto(`http://localhost:${port}/bench/ocr-bench.html`);
    await page.waitForSelector('body[data-ready]', { timeout: 120_000 });
    const session = await browser.newBrowserCDPSession();
    const idle = (await memory(session)).megabytes;

    /** Runs one step in the page, and watches the memory while it runs. */
    async function watch(name, request) {
        const samples = [];
        let isOver = false;
        const watching = (async () => {
            while (!isOver) {
                const [used, state] = await Promise.all([
                    memory(session),
                    // The memory of the page's own script, without its engines and pictures.
                    page.evaluate(() => ({ ...window.bench.progress, script: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6) })),
                ]);
                samples.push({ ...used, ...state });
                await new Promise(done => setTimeout(done, 2000));
            }
        })();
        const result = await page.evaluate(sent => window.bench.runLong(sent), request);
        isOver = true;
        await watching;
        const peak = stage => Math.round(Math.max(0, ...samples.filter(sample => sample.stage === stage).map(sample => sample.megabytes)));
        const reading = samples.filter(sample => sample.stage === 'reading' && sample.done > 0);
        // The memory when a tenth, half and all of the pages were read: it must not grow with the pages.
        const at = (part) => {
            const sample = reading.find(({ done }) => done >= request.pages * part);
            return sample ? { all: Math.round(sample.megabytes), ...sample.kinds, script: sample.script } : null;
        };
        const row = { step: name, ...result, memory: { reading: peak('reading'), writing: peak('writing'), atTenth: at(0.1), atHalf: at(0.5), atEnd: at(0.98) } };
        console.log(JSON.stringify(row));
        return row;
    }

    const about = {
        date: new Date().toISOString(), browser: `Chromium ${browser.version()}`, cores: cpus().length,
        computerGigabytes: Math.round(totalmem() / 1e9), pages, engine, dpi, idleMegabytes: Math.round(idle),
    };
    console.log(JSON.stringify(about));
    const rows = [];
    if (stop) {
        rows.push(await watch('stopped', { pages, engine, dpi, resume: true, stopAfter: stop }));
        rows.push(await watch('gone on with', { pages, engine, dpi, resume: true }));
    } else {
        rows.push(await watch('read', { pages, engine, dpi }));
    }
    const reports = resolve(root, 'bench/reports');
    mkdirSync(reports, { recursive: true });
    writeFileSync(resolve(reports, `big-${pages}-${engine}${stop ? '-stop' : ''}.json`), JSON.stringify({ about, rows }, null, 1));
} finally {
    await browser.close();
    await server.close();
}
