import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite'
import { nodePolyfills } from 'vite-plugin-node-polyfills';
import { VitePWA } from 'vite-plugin-pwa';
import { resolve } from 'path';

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
          'tesseract/*/tesseract-core-lstm.wasm.js', // Only for very old browsers.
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
            // Fallback fonts and stamps of the PDF editor, and the logos on the home page.
            urlPattern: /^https:\/\/(cdn\.jsdelivr\.net\/npm\/@embedpdf|mkt-cf\.pdffiller\.com)\//,
            handler: 'StaleWhileRevalidate',
            options: { cacheName: 'external-assets' },
          },
        ],
      },
    }),
  ],
  server: { headers: isolationHeaders },
  preview: { headers: isolationHeaders },
  resolve: {
    alias: {
      stream: 'stream-browserify',
      zlib: 'browserify-zlib',
    },
  },
  optimizeDeps: {
    // Listed because Vite would otherwise find these lazily imported
    // packages only on first use, and reload the page in the middle of the work.
    include: ['@matbee/libreoffice-converter/browser', '@embedpdf/snippet'],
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