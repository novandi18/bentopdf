import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Files from other servers are missing when offline, and tell those servers who visits.
// Package the file with the app instead of extending these lists.
const ALLOWED_IN_PAGES = [
  'https://scripts.simpleanalyticscdn.com/latest.js',
  'https://mkt-cf.pdffiller.com/mrk/350/images/_global/logos/security-badges/logo-ccpa.svg',
  'https://mkt-cf.pdffiller.com/mrk/350/images/_global/logos/security-badges/logo-gdpr.svg',
  'https://mkt-cf.pdffiller.com/mrk/350/images/_global/logos/security-badges/logo-hipaa.svg',
];
const ALLOWED_IN_CODE = ['https://cdn.jsdelivr.net/npm/@tesseract.js-data/']; // The OCR languages.

const LOADING_ELEMENTS = 'link[href], script[src], img[src], iframe[src], source[src], video[src]';
const read = (path: string) => readFileSync(path, 'utf8');
// XML namespaces are only names.
const findUrls = (code: string) => (code.match(/https?:\/\/[\w-]+(\.[\w-]+)+[^\s'"`)]*/g) ?? [])
  .filter((url) => !/:\/\/(www\.w3|schemas\.openxmlformats)\.org\//.test(url));

describe('External assets', () => {
  const pages = readdirSync('.').filter((name) => name.endsWith('.html'));

  it.each(pages)('should not be loaded by %s, except for the allowed ones', (name) => {
    const page = new DOMParser().parseFromString(read(name), 'text/html');
    const urls = [...page.querySelectorAll(LOADING_ELEMENTS)]
      .map((element) => element.getAttribute('src') ?? element.getAttribute('href'))
      .filter((url) => /^(https?:)?\/\//.test(url));
    const inline = [...page.querySelectorAll('script, style')].flatMap((element) => findUrls(element.textContent));

    expect([...urls, ...inline].filter((url) => !ALLOWED_IN_PAGES.includes(url))).toEqual([]);
  });

  it('should not be loaded by the code or the styles, except for the allowed ones', () => {
    const sources = (readdirSync('src', { recursive: true }) as string[])
      .filter((name) => /\.(ts|css)$/.test(name) && !name.startsWith('tests'));
    expect(sources.length).toBeGreaterThan(50);

    const urls = sources.flatMap((name) => findUrls(read(join('src', name))));
    const isAllowed = (url: string) => ALLOWED_IN_CODE.some((prefix) => url.startsWith(prefix));
    expect(urls.some(isAllowed)).toBe(true); // The search works.
    expect(urls.filter((url) => !isAllowed(url))).toEqual([]);
  });
});
