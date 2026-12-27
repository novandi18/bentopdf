// Measures how well the text recognition reads: draws pages with known text, damages
// them as scanners and cameras do, reads them with the code of the site in a real
// browser, and writes the error rates to bench/reports.
//
//   npm run bench:ocr -- --label baseline
//   npm run bench:ocr -- --scripts latin --conditions clean,photo --engines tesseract
//   npm run bench:ocr -- --variants default,enhance     (see bench/variants.json)
//   npm run bench:ocr -- --data                         (also the scans of bench/data)
//   npm run bench:ocr -- --data --no-drawn              (only the scans)
//   npm run bench:ocr -- --label sweep --resume         (go on with a run that was stopped)
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const option = (name, fallback) => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const list = (name, fallback) => option(name, fallback).split(',').map(item => item.trim()).filter(Boolean);

const label = option('label', 'run');
const engines = list('engines', 'tesseract,paddle');
const port = Number(option('port', '4175'));
const variantsFile = resolve(root, 'bench/variants.json');
const allVariants = { default: {}, ...(existsSync(variantsFile) ? JSON.parse(readFileSync(variantsFile, 'utf8')) : {}) };
const variants = list('variants', 'default');
for (const name of variants) {
    if (!(name in allVariants)) throw new Error(`There is no variant "${name}" in bench/variants.json.`);
}

// The engines, languages and models, as "npm run dev" prepares them.
execFileSync(process.execPath, [resolve(root, 'scripts/prepare-engines.mjs')], { cwd: root, stdio: 'inherit' });

// Without watching the files: a change in the code while this runs would load the page anew.
const server = await createServer({ root, logLevel: 'error', server: { port, strictPort: true, hmr: false, watch: null } });
await server.listen();
const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', error => console.error('[page]', String(error.stack || error).slice(0, 900)));
page.on('requestfailed', request => console.error('[failed]', request.url().slice(0, 200), request.failure()?.errorText ?? ''));
page.on('response', response => response.status() >= 400 && console.error(`[${response.status()}]`, response.url().slice(0, 200)));

const percent = value => (value * 100).toFixed(1);
const mean = values => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : Number.NaN);

work: try {
    await page.goto(`http://localhost:${port}/bench/ocr-bench.html`);
    await page.waitForSelector('body[data-ready]', { timeout: 120_000 });
    const available = await page.evaluate(() => ({ scripts: window.bench.scripts, languages: window.bench.languages, conditions: window.bench.conditions }));
    // The suggestion of languages is also tried on pages in more languages.
    const scripts = list('scripts', [...available.scripts, ...(flag('suggest') ? available.languages : [])].join(','));
    const conditions = list('conditions', available.conditions.join(','));

    /** One row for each page that is read. */
    const cases = [];
    if (!flag('no-drawn')) {
        for (const script of scripts) for (const condition of conditions) cases.push({ group: 'drawn', script, condition, columns: 1 });
    }
    // The order of the lines only matters with more than one column.
    if (!flag('no-columns') && !flag('no-drawn') && scripts.includes('latin')) {
        for (const columns of [2, 3]) cases.push({ group: 'columns', script: 'latin', condition: 'clean', columns });
    }
    const dataIndex = resolve(root, 'bench/data/index.json');
    if (flag('data')) {
        if (!existsSync(dataIndex)) throw new Error('There are no scans in bench/data. Run "node scripts/fetch-bench-data.mjs" first.');
        for (const entry of JSON.parse(readFileSync(dataIndex, 'utf8'))) {
            cases.push({ group: 'scans', script: entry.set, condition: entry.name, picture: entry });
        }
    }

    const reports = resolve(root, 'bench/reports');
    mkdirSync(reports, { recursive: true });
    if (flag('suggest')) {
        // Which languages are suggested for each page: see src/js/ocr/suggest.ts.
        const lines = [
            `# Suggested languages: ${label}`,
            `${new Date().toISOString().slice(0, 10)}, Chromium ${browser.version()}.`,
            '',
            'What Tesseract says of the writing system of the page and how sure it is of it, and the languages that are suggested then.',
            '',
            '| Sample | Written in | Writing system | Sure | Suggested | Seconds |',
            '|---|---|---|---:|---|---:|',
        ];
        for (const item of cases) {
            const sent = item.picture ? { url: `/bench/data/${item.picture.file}` } : { script: item.script, condition: item.condition, columns: item.columns };
            let found;
            try {
                found = await page.evaluate(request => window.bench.suggest(request), sent);
            } catch (error) {
                found = { error: String(error).split('\n')[0].slice(0, 200) };
            }
            const name = `${item.script}, ${item.condition}${item.columns > 1 ? `, ${item.columns} columns` : ''}`;
            const seen = found.seen?.[0];
            const suggested = found.error ?? (found.scripts.map(({ name: system, language }) => `${language ?? '?'} (${system})`).join(', ') || 'nothing');
            const written = item.picture ? item.picture.languages.join('+') : '';
            lines.push(`| ${name} | ${written} | ${seen?.script ?? 'not told'} | ${seen ? seen.scriptConfidence.toFixed(1) : ''} | ${suggested} | ${found.seconds?.toFixed(1) ?? ''} |`);
            console.log(lines.at(-1));
        }
        writeFileSync(resolve(reports, `${label}.md`), `${lines.join('\n')}\n`);
        console.log(`\nWritten to bench/reports/${label}.md`);
        break work;
    }
    // Each row is written down at once, so that a run that is stopped can go on where it was.
    const kept = resolve(reports, `${label}.rows.jsonl`);
    if (!flag('resume')) rmSync(kept, { force: true });
    const rows = existsSync(kept) ? readFileSync(kept, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const keyOf = row => [row.group, row.script, row.condition, row.columns ?? 1, row.engine, row.variant].join('|');
    const done = new Set(rows.filter(row => !row.error).map(keyOf));
    for (let index = rows.length - 1; index >= 0; index--) if (rows[index].error) rows.splice(index, 1);
    const total = cases.length * engines.length * variants.length;
    for (const item of cases) {
        for (const engine of engines) {
            for (const variant of variants) {
                const options = allVariants[variant];
                if (done.has(keyOf({ ...item, engine, variant }))) continue;
                const request = item.picture
                    ? { url: `/bench/data/${item.picture.file}`, text: item.picture.text, languages: item.picture.languages, engine, options }
                    : { script: item.script, condition: item.condition, columns: item.columns, engine, options };
                let scores;
                // Once more when the page was loaded anew in the middle, which Vite does after it prepared a package.
                for (let attempt = 0; attempt < 2 && (!scores || /context was destroyed/.test(scores.error ?? '')); attempt++) {
                    try {
                        await page.waitForFunction(() => window.bench, null, { timeout: 120_000 });
                        scores = await page.evaluate(
                            ([isPicture, sent]) => (isPicture ? window.bench.runPicture(sent) : window.bench.run(sent)),
                            [Boolean(item.picture), request],
                        );
                    } catch (error) {
                        scores = { error: String(error).split('\n')[0].slice(0, 200) };
                    }
                }
                const { picture, ...about } = item;
                rows.push({ ...about, engine, variant, ...scores });
                appendFileSync(kept, `${JSON.stringify(rows.at(-1))}\n`);
                const name = `${item.script}/${item.condition}${item.columns > 1 ? `/${item.columns} columns` : ''}`;
                console.log(`[${rows.length}/${total}] ${name} ${engine} ${variant}: ${
                    scores.error ?? `CER ${percent(scores.cer)}%  WER ${percent(scores.wer)}%  ${scores.seconds.toFixed(1)} s`}`);
            }
        }
    }

    const about = {
        label,
        date: new Date().toISOString(),
        browser: `Chromium ${browser.version()}`,
        cores: cpus().length,
        isolated: await page.evaluate(() => window.crossOriginIsolated),
        variants: Object.fromEntries(variants.map(name => [name, allVariants[name]])),
    };
    writeFileSync(resolve(reports, `${label}.json`), JSON.stringify({ about, rows }, null, 1));
    writeFileSync(resolve(reports, `${label}.md`), describe(about, rows));
    rmSync(kept, { force: true });
    console.log(`\nWritten to bench/reports/${label}.md`);
} finally {
    await browser.close();
    await server.close();
}

/** The report as tables, one for each number that is measured. */
function describe(about, rows) {
    const columns = [];
    for (const engine of engines) for (const variant of variants) columns.push({ engine, variant, name: variants.length > 1 ? `${engine} ${variant}` : engine });
    const keys = [...new Set(rows.map(row => `${row.group}|${row.script}|${row.condition}|${row.columns ?? 1}`))];
    const find = (key, { engine, variant }) => rows.find(row => `${row.group}|${row.script}|${row.condition}|${row.columns ?? 1}` === key
        && row.engine === engine && row.variant === variant);
    const table = (title, value, groups, note = '') => {
        const picked = keys.filter(key => groups.includes(key.split('|')[0]));
        if (!picked.length) return '';
        const lines = [`## ${title}`, '', note, '', `| Sample | ${columns.map(column => column.name).join(' | ')} |`, `|---|${columns.map(() => '---:').join('|')}|`];
        for (const key of picked) {
            const [, script, condition, count] = key.split('|');
            const cells = columns.map((column) => {
                const row = find(key, column);
                return !row ? '' : row.error ? 'failed' : value(row);
            });
            // A sample for which this is not measured has no row.
            if (cells.some(Boolean)) lines.push(`| ${script}, ${condition}${Number(count) > 1 ? `, ${count} columns` : ''} | ${cells.join(' | ')} |`);
        }
        const averages = (name, filter) => {
            const cells = columns.map((column) => {
                const values = picked.filter(filter).map(key => find(key, column)).filter(row => row && !row.error)
                    .map(row => value(row)).filter(cell => cell !== '').map(Number);
                return values.length ? mean(values).toFixed(1) : '';
            });
            if (cells.some(Boolean)) lines.push(`| **${name}** | ${cells.map(cell => (cell ? `**${cell}**` : '')).join(' | ')} |`);
        };
        if (groups.includes('drawn')) {
            averages('Mean, clean 300 dpi', key => key.split('|')[2] === 'clean');
            averages('Mean, damaged', key => key.split('|')[2] !== 'clean');
        } else {
            averages('Mean', () => true);
        }
        return lines.filter((line, index) => line || lines[index - 1]).join('\n') + '\n';
    };
    return [
        `# OCR accuracy: ${about.label}`,
        '',
        `${about.date.slice(0, 10)}, ${about.browser}, ${about.cores} cores${about.isolated ? '' : ', without threads'}.`
            + ' Balanced quality, straightening on, turning upright off.',
        variants.length > 1 ? `\nVariants: ${variants.map(name => `\`${name}\` = \`${JSON.stringify(about.variants[name])}\``).join(', ')}` : '',
        '',
        table('Character error rate (%)', row => percent(row.cer), ['drawn'], 'Wrong characters for each 100 that were written. Lower is better.'),
        table('Word error rate (%)', row => percent(row.wer), ['drawn'], 'Wrong words for each 100 that were written. Not meaningful for Chinese, which has no spaces.'),
        table('Numbers that were read (%)', row => percent(row.numbers), ['drawn'], 'Higher is better.'),
        table('Lines in the written order (%)', row => percent(row.order), ['columns'], 'Pages with two and three columns. Higher is better.'),
        table('Places of the words (%)', row => (row.places == null ? '' : percent(row.places)), ['drawn', 'columns'],
            'For each word that was read on its line: the part that its place and the place where it was drawn share of the width'
            + ' that they take together. 100 is the same place. Not measured where the damage moves the words, and for text without'
            + ' spaces or from right to left.'),
        table('Real scans: character error rate (%)', row => percent(row.cer), ['scans']),
        table('Real scans: word error rate (%)', row => percent(row.wer), ['scans']),
        table('Words that were not read (%)', row => percent(row.lost), ['drawn'],
            'In whatever order they were read. Lower is better.'),
        table('Real scans: words that were not read (%)', row => percent(row.lost), ['scans'],
            'In whatever order they were read, so a wrong order of the columns does not count. Lower is better.'),
        table('Seconds for a page', row => row.seconds.toFixed(1), ['drawn', 'columns', 'scans']),
    ].filter(part => part !== '').join('\n');
}
