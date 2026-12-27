import { defaultClientConditions, defineConfig, type Plugin } from 'vite';
import tailwindcss from '@tailwindcss/vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'path';
import { readFileSync } from 'fs';

// The program that runs the models of the AI text recognition. Its files are in a
// folder with its version, see scripts/prepare-engines.mjs.
const versionOf = (name: string): string => JSON.parse(readFileSync(resolve(__dirname, 'node_modules', name, 'package.json'), 'utf8')).version;
const ortVersion = versionOf('onnxruntime-web');
// The folder of the editor's fonts, as scripts/prepare-engines.mjs names it.
const fontGroups: Record<string, { package: string }> = JSON.parse(readFileSync(resolve(__dirname, 'src/js/config/editor-fonts.json'), 'utf8'));
const fontsVersion = [...new Set(Object.values(fontGroups).map(group => versionOf(group.package)))].join('-');

/**
 * PaddleOCR.js comes with a worker of its own, 11 MB, which is not used: the one of
 * src/js/ocr/engines/paddle-worker.ts is. Without its address in the code, it is not
 * copied into the build.
 */
const withoutUnusedWorker = (): Plugin => ({
  name: 'without-unused-paddleocr-worker',
  enforce: 'pre',
  transform(code, id) {
    if (!id.includes('@paddleocr/paddleocr-js')) return null;
    return { code: code.replace(/new URL\(\s*"\.\/assets\/worker-entry-[^"]+",\s*import\.meta\.url\s*\)/g, 'new URL("about:blank")'), map: null };
  },
});

// LibreOffice (Word, Excel, and PowerPoint to PDF) needs threads, which browsers only
// allow on cross-origin isolated pages. Keep in sync with nginx.conf.
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [
    tailwindcss(),
    nodePolyfills({
      include: ['buffer', 'stream', 'util', 'zlib', 'process'],
      globals: {
        Buffer: true,
        global: true,
        process: true,
      },
    }),
    // Writes the service worker and manifest for builds. src/js/pwa.ts registers it.
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      manifest: {
        id: '/',
        name: 'BentoPDF',
        short_name: 'BentoPDF',
        description: 'The privacy first PDF toolkit. Your files never leave your device.',
        display: 'standalone',
        background_color: '#111827',
        theme_color: '#1f2937',
        categories: ['productivity', 'utilities'],
        icons: [
          { src: 'images/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'images/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'images/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Saved on the first visit, so that these work offline.
        globPatterns: ['**/*.{html,js,mjs,css,svg,png,woff2,wasm}'],
        globIgnores: [
          'libreoffice/**', // 80 MB, saved by src/js/utils/libreoffice.ts when needed.
          // Of the six OCR engine files, a browser uses one to recognize text. Only
          // the two for current browsers are saved here. The others are saved on first
          // use: the ones for very old browsers, and the ones that find out which way
          // up a page is.
          'tesseract/*/tesseract-core{,-lstm,-simd,-relaxedsimd}.wasm.js',
          'tessdata/**', // 170 MB of OCR languages, saved by src/js/utils/ocr-languages.ts.
          // The AI text recognition: 100 MB of models, and its engine of 11 MB. Both
          // are saved by src/js/utils/ocr-models.ts when they are first used.
          'ocr-ai/**',
          'assets/paddle-worker-*.js',
          '**/*-{cyrillic,greek,vietnamese,devanagari}*.woff2',
        ],
        maximumFileSizeToCacheInBytes: 8 * 1024 * 1024,
        clientsClaim: true,
        // Finds the saved page for links such as about.html?ref=x.
        ignoreURLParametersMatching: [/./],
        // By default, every other address on this host would show the home page.
        navigateFallback: null,
        runtimeCaching: [
          {
            // Only read here. libreoffice.ts stores these scripts after checking them.
            urlPattern: ({ url, sameOrigin }) => sameOrigin && /\/libreoffice\/.+\.js$/.test(url.pathname),
            handler: async ({ request }) => (await caches.match(request.url, { ignoreVary: true })) ?? fetch(request),
          },
          {
            // The same for the engine of the AI text recognition, and src/js/utils/ocr-models.ts.
            urlPattern: ({ url, sameOrigin }) => sameOrigin && /\/assets\/paddle-worker-.+\.js$/.test(url.pathname),
            handler: async ({ request }) => (await caches.match(request.url, { ignoreVary: true })) ?? fetch(request),
          },
          {
            // The OCR engine files that are not saved on the first visit.
            urlPattern: ({ url, sameOrigin }) => sameOrigin && /\/tesseract\/.+\.js$/.test(url.pathname),
            handler: 'CacheFirst',
            options: { cacheName: 'ocr-engine', expiration: { maxEntries: 4 } },
          },
          {
            // The stamps of the PDF editor, and its fonts for text whose font is not
            // in the PDF. Up to 60 MB that few PDFs need, so saved when they are used.
            urlPattern: ({ url, sameOrigin }) => sameOrigin && /\/pdf-(fonts|stamps)\//.test(url.pathname),
            handler: 'CacheFirst',
            options: { cacheName: 'editor-assets', expiration: { maxEntries: 40 } },
          },
          {
            // The logos on the home page.
            urlPattern: /^https:\/\/mkt-cf\.pdffiller\.com\//,
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'external-assets' },
          },
        ],
      },
    }),
  ],
  define: {
    // Limits the OCR languages of a build, for example OCR_LANGUAGES=eng,ind. Read by
    // src/js/config/tesseract-languages.ts, and by scripts/prepare-engines.mjs.
    'import.meta.env.OCR_LANGUAGES': JSON.stringify(process.env.OCR_LANGUAGES ?? ''),
    // The same for the models of the AI text recognition, for example
    // OCR_AI_MODELS=latin,chinese. Read by src/js/ocr/engines/paddle-models.ts.
    'import.meta.env.OCR_AI_MODELS': JSON.stringify(process.env.OCR_AI_MODELS ?? ''),
    'import.meta.env.ORT_VERSION': JSON.stringify(ortVersion),
    // The fonts of the PDF editor, for example EDITOR_FONTS=latin. Read by
    // src/js/config/editor-fonts.ts, and by scripts/prepare-engines.mjs.
    'import.meta.env.EDITOR_FONTS': JSON.stringify(process.env.EDITOR_FONTS ?? ''),
    'import.meta.env.EDITOR_FONTS_VERSION': JSON.stringify(fontsVersion),
    'import.meta.env.EDITOR_STAMPS_VERSION': JSON.stringify(versionOf('@embedpdf/default-stamps')),
  },
  // The worker of the AI text recognition loads its engine in parts.
  worker: { format: 'es', plugins: () => [withoutUnusedWorker()] },
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  resolve: {
    // ONNX Runtime without the address of its 30 MB WebAssembly program in the code,
    // which would be copied into the build. The program is in public/ort, compressed.
    conditions: [...defaultClientConditions, 'onnxruntime-web-use-extern-wasm'],
    alias: {
      stream: 'stream-browserify',
      zlib: 'browserify-zlib',
    },
  },
  optimizeDeps: {
    // Listed because Vite would otherwise find these lazily imported
    // packages only on first use, and reload the page in the middle of the work.
    include: ['@matbee/libreoffice-converter/browser', '@embedpdf/snippet', '@embedpdf/pdfium', '@paddleocr/paddleocr-js', 'onnxruntime-web'],
    // Optimizing it would separate it from its worker and WebAssembly files.
    exclude: ['@mssio/qpdf-wasm'],
  },
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        about: resolve(__dirname, 'about.html'),
        contact: resolve(__dirname, 'contact.html'),
        faq: resolve(__dirname, 'faq.html'),
        privacy: resolve(__dirname, 'privacy.html'),
        terms: resolve(__dirname, 'terms.html'),
      },
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: './src/tests/setup.ts',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'src/tests/',
        '*.config.ts',
        '**/*.d.ts',
        'dist/',
      ],
    },
  },
});