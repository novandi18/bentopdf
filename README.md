# BentoPDF

![Docker Pulls](https://img.shields.io/docker/pulls/bentopdf/bentopdf)
[![Ko-fi](https://img.shields.io/badge/Buy%20me%20a%20Coffee-yellow?logo=kofi&style=flat-square)](https://ko-fi.com/alio0)

**BentoPDF** is a powerful, privacy-first, client-side PDF toolkit that allows you to manipulate, edit, merge, and process PDF files directly in your browser. No server-side processing is required, ensuring your files remain secure and private.

---

## ✨ Why BentoPDF?

-   **Privacy First**: All processing happens in your browser. Your files are never uploaded to a server, guaranteeing 100% privacy.
-   **No Limits**: Manipulate as many files as you want, as often you want. There are no restrictions or upload limits.
-   **Works Offline**: After the first visit, BentoPDF opens without a connection. It can also be [installed as an app](#-offline-use--installation).
-   **High Performance**: Built with modern web technologies, BentoPDF is fast and efficient, handling even large PDF files with ease.
-   **Completely Free**: BentoPDF is a free and open-source tool for everyone.

---

## 🛠️ Features / Tools Supported

BentoPDF offers a comprehensive suite of tools to handle all your PDF needs.

### Organize & Manage PDFs
| Tool Name | Description |
| :--- | :--- |
| **Merge PDFs** | Combine multiple PDF files into one. |
| **Split PDFs** | Extract specific pages or divide a document into smaller files. |
| **Organize Pages** | Reorder, duplicate, or delete pages with a simple drag-and-drop interface. |
| **Extract Pages** | Save a specific range of pages as a new PDF. |
| **Delete Pages** | Remove unwanted pages from your document. |
| **Rotate PDF** | Rotate individual or all pages in a document. |
| **N-Up PDF** | Combine multiple pages onto a single page. |
| **View PDF** | A powerful, integrated PDF viewer. |

### Edit & Modify PDFs
| Tool Name | Description |
| :--- | :--- |
| **PDF Editor** | A comprehensive editor to modify your PDFs. It [changes the text of a PDF or of a scan](#-changing-text) where it stands, and [recognizes the text of scanned pages](#-text-recognition-ocr), so that you can search, select, and copy it. |
| **Add Page Numbers** | Easily add page numbers with customizable formatting. |
| **Add Watermark** | Add text or image watermarks to protect your documents. |
| **Header & Footer** | Add customizable headers and footers. |
| **Crop PDF** | Crop specific pages or the entire document. |
| **Invert Colors** | Invert the colors of your PDF pages for better readability. |
| **Change Background** | Modify the background color of your PDF. |
| **Change Text Color**| Change the color of text content within the PDF. |
| **Fill Forms** | Fill out PDF forms directly in your browser. |
| **Flatten PDF** | Flatten form fields and annotations into static content. |
| **Remove Annotations**| Remove comments, highlights, and other annotations. |

### Convert to PDF
| Tool Name | Description |
| :--- | :--- |
| **Image to PDF** | Convert JPG, PNG, WebP, SVG, BMP, HEIC, and TIFF images to PDF. |
| **Markdown to PDF** | Convert `.md` files into professional PDF documents. |
| **Text to PDF** | Convert plain text files into a PDF. |
| **Word to PDF** | Convert DOC, DOCX, ODT, and RTF documents to PDF with selectable text. Needs [HTTPS or localhost](#-word-excel-and-powerpoint-to-pdf-requirements). |
| **Excel to PDF** | Convert XLS, XLSX, XLSM, ODS, and CSV files to PDF, with all columns on one page or with the print settings of the file. Needs [HTTPS or localhost](#-word-excel-and-powerpoint-to-pdf-requirements). |
| **PowerPoint to PDF** | Convert PPT, PPTX, and ODP presentations to PDF, with one slide per page. Needs [HTTPS or localhost](#-word-excel-and-powerpoint-to-pdf-requirements). |

### Convert from PDF
| Tool Name | Description |
| :--- | :--- |
| **PDF to Image** | Convert PDF pages to JPG, PNG, WebP, BMP, or TIFF formats. |
| **PDF to Greyscale** | Convert a color PDF into a black-and-white version. |
| **Extract Images** | Save the images embedded in a PDF in their original quality. |
| **OCR PDF** | Make scanned PDFs searchable and copyable with [Optical Character Recognition](#-text-recognition-ocr), in more than 100 languages. Export the text, and the tables as CSV or Excel. |

### Secure & Optimize PDFs
| Tool Name | Description |
| :--- | :--- |
| **Compress PDF** | Reduce file size while maintaining quality. |
| **Repair PDF** | Recover the pages of a damaged or incomplete PDF, and check them in a preview. |
| **Linearize PDF** | Prepare a PDF for the web, so that viewers that support it show the first page before the whole file is downloaded. |
| **Encrypt PDF** | Add a password to protect your PDF from unauthorized access (AES-256). Text, links, and forms are kept. |
| **Decrypt PDF** | Remove password protection from a PDF (password required). |
| **Change Permissions**| Set or modify user permissions for printing, copying, and editing. |
| **Sign PDF** | Add your digital signature to a document. |
| **Redact Content** | Permanently remove sensitive content from your PDFs. |
| **Edit Metadata** | View and modify PDF metadata (author, title, keywords, etc.). |
| **Remove Metadata** | Strip all metadata from your PDF for privacy. |

---

## 🚀 Getting Started

You can run BentoPDF locally for development or personal use.

### Prerequisites
-   [Node.js](https://nodejs.org/) (v20.19 or higher)
-   [npm](https://www.npmjs.com/) (or yarn/pnpm)
-   [Docker](https://www.docker.com/) & [Docker Compose](https://docs.docker.com/compose/install/) (for containerized setup)

### 🚀 Run BentoPDF with Docker (Quick Start)
  You can run BentoPDF directly from Docker Hub without cloning the repository:


```bash
docker pull bentopdf/bentopdf:latest
docker run -p 3000:80 bentopdf/bentopdf:latest
```
Open your browser at: http://localhost:3000.
This is the fastest way to try BentoPDF without setting up a development environment.

### 🚀 Installation with npm

1.  **Clone the Repository**:
    ```bash
    git clone https://github.com/alam00000/bentopdf.git
    cd bentopdf
    ```

2.  **Install Dependencies**:
    ```bash
    npm install
    ```

3.  **Run the Development Server**:
    ```bash
    npm run dev
    ```
    The application will be available at `http://localhost:5173`.

### 🚀 Running with Docker Compose Locally

1.  **Clone the Repository**:
    ```bash
    git clone https://github.com/alam00000/bentopdf.git
    cd bentopdf
    ```

2.  **Run with Docker Compose**:
    Create a `docker-compose.yml` file with the content provided in the repository or use the existing one. Then, run:
    ```bash
    docker-compose up -d
    ```
    The application will be available at `http://localhost:3000`.

    > **Note:** After making any local changes to the code, it’s recommended to rebuild the Docker image using:
    ```bash
    docker-compose up --build -d
    ```
    This ensures your latest changes are applied inside the container

### 📄 Word, Excel, and PowerPoint to PDF Requirements

These tools run LibreOffice in the browser. Documents are never uploaded, but there are two requirements for self-hosting:

-   **Open BentoPDF over HTTPS or on `localhost`.** Browsers do not allow this converter on plain HTTP addresses such as `http://192.168.1.10:3000`. Use a reverse proxy with a certificate. All other tools keep working without HTTPS.
-   **Send these headers** if you use your own web server. The Docker image and the Vite server already do.
    ```
    Cross-Origin-Opener-Policy: same-origin
    Cross-Origin-Embedder-Policy: require-corp
    ```

The converter is about 80 MB. It is only downloaded when someone uses one of these tools, or adds it in the **Offline** dialog, and is then stored in their browser.

### 🔎 Text Recognition (OCR)

**PDF Editor** and **OCR PDF** recognize the text of scanned pages in the browser. No page is sent to a server, and the engines, languages, models, and fonts are loaded from the site itself.

-   **The PDF stays as it is.** The recognized text is added as an invisible layer behind each page. Pictures, vector graphics, bookmarks, forms, and annotations are kept, and the file hardly grows. The layer can be removed again.
-   **The recognized words are kept in the PDF.** When you open the file again later, **Check Words**, **Export Text**, and **Remove Recognized Text** still work.
-   **All writing systems** can be searched and copied, including Cyrillic, Greek, Arabic, Hebrew, Thai, Devanagari, Chinese, Japanese, and Korean.
-   **Scanned pages are found automatically.** Pages that already have text are skipped, and you can limit the work to a page range. PDF Editor tells what the page you look at is (a scan, text, or recognized), lists all pages by kind, and can recognize only the page you look at. The viewer has **Recognize Text** and **Edit Text** in its own toolbar.
-   **The languages are suggested.** While you make the settings, up to three pages are looked at, and the dialog tells which writing system and language they seem to be in. Your selection only changes when you click the suggestion.
-   **Pages that are upside down or sideways are turned upright**, tilted scans are straightened, and shadows, dark edges, and grain are taken away before the Standard engine reads a page.
-   **Columns are read one after the other**, and **tables are found**: those with lines around their cells, and those whose cells are only aligned. A table is exported as a table in Markdown, and all tables as CSV or as an Excel workbook (`.xlsx`).
-   **Check Words** lists the words that the engine was not sure of, each with a picture of its line, to correct them.
-   **Export** the text as TXT, Markdown, hOCR, or JSON with the place of each word.
-   **Read an Area** in PDF Editor recognizes only the part of a page that you select, to copy it as text or, when it is a table, to paste it into a spreadsheet.
-   **Long files can be stopped and gone on with.** What is read is kept in your browser until the text is in the PDF. When you stop the work, or the tab is closed, the next start with the same settings goes on with the pages that are left. After you stopped it, you can also add the text of the pages that were read, or discard it. What nobody goes on with is deleted after three days.
-   **Protected and signed PDFs.** PDF Editor asks for the password of a protected PDF once, and saves the file with the same passwords and permissions. A PDF that does not allow changes needs its owner password. Before a signed PDF is changed, you are told that its signature becomes invalid.

There are two engines:

| Engine | Best for | Download |
| :--- | :--- | :--- |
| **Standard** ([Tesseract](https://github.com/naptha/tesseract.js)) | Scans of documents, also poor ones. 102 languages, several per document. | 1 to 6 MB per language |
| **AI** ([PP-OCRv5](https://github.com/PaddlePaddle/PaddleOCR) with [ONNX Runtime](https://onnxruntime.ai/)) | Photos, and Chinese, Japanese, and Korean. Two writing systems per document at most. | About 25 MB for the first model, 8 to 17 MB for each more |

What the AI engine does not do as well:

-   It reads one line with one model. With two writing systems in a document, each line is read with the model that fits it, which takes 30 to 70% longer. A single word in the other writing system inside a line can be lost.
-   Its model for the Arabic alphabet leaves out the digits 0 to 9 inside a line. They are read in a second step, which finds all of them on clean pages, and 67 to 90% on small, faint, grainy, blurred, or photographed ones. Without that step, none were read. Use the Standard engine when every number matters.
-   Where text flows around pictures, as on a magazine page, it can mix up the order of the columns.

#### 📝 Changing Text

**Edit Text** in PDF Editor shows the pages in place of the viewer. Click a line and type over it. Enter keeps the change, Escape drops it, and Tab goes to the next line.

-   **In a PDF with text**, the line itself is changed. It keeps its font when the font has all the letters you typed. Most PDFs only carry the letters they use, so the line otherwise gets a similar font (sans-serif, serif, or monospace, in its weight and slant), and you are told. You can also set the font, the size, and the color yourself.
-   **On a scan** whose text was recognized, the line is painted over in the color of the paper around it and written anew. Or choose **Fix hidden text only**, which corrects what search and copy find and leaves the picture as it is.
-   **Every change is checked**: the page is drawn before and after, and a change that alters anything outside its line is taken back. Undo and Redo work until you click **Done**. **Cancel** leaves the PDF as it was.

Limits: text is changed line by line, so a longer line is made up to 15% narrower and does not move the lines below it. The visible text of lines in Arabic, Hebrew, and Indic scripts, and of lines that are not written from left to right, cannot be changed. On scans, their hidden text can.

#### 📏 How Well It Reads

The numbers come from `npm run bench:ocr`, which draws pages with known text in five writing systems, damages them as scanners and cameras do (grain, blur, JPEG, faint print, shadows, a tilt, a photo taken at an angle, 100 and 150 DPI), and reads them with the code of the site in Chromium. "Before" is the first version of the text recognition. Wrong characters for each 100:

| | Standard, before | Standard, now | AI, before | AI, now |
| :--- | ---: | ---: | ---: | ---: |
| Clean pages, 300 DPI | 0.2 | 0.3 | 0.3 | 0.3 |
| 55 damaged pages | 8.7 | 0.6 | 1.5 | 1.5 |
| 4 real scans | 38.8 | 3.0 | 37.5 | 11.6 |
| Lines of pages with 2 and 3 columns in the right order (%) | 13 | 100 | 49 | 100 |
| Place of a word, compared with where it was drawn (%) | 95 | 95 | 80 | 94 |
| Seconds for a page (12 cores) | 2.4 | 2.6 | 5.3 | 4.9 |

What was measured and is in use: for the Standard engine, the page layout that Tesseract finds itself in place of one block of text, and the clean-up of pictures, chosen for each page from its brightness and grain. For the AI engine, the order of columns, the places of words from the model's own output, and the second step for numbers.

What was measured and is not in use, because it did not help or made clean pages worse: other ways to make the picture black and white (2.3 errors on damaged pages, against 1.7 with the clean-up), stretching the contrast (2.3), taking away grain on every page (clean pages 0.5 in place of 0.3), reading uncertain lines a second time at a larger size (no change, and a quarter slower), and for the AI engine the clean-up and other settings of its text detection (no change, or up to 7.2 in place of 4.1). Scaling small print up and flattening photographed pages were not built: pages at 100 DPI and pages photographed at an angle are read nearly as well as clean ones.

Know before you rely on it:

-   The four real scans are few. Two of them are magazine pages with columns, which is why the first version read them so badly.
-   With the new page layout, the Standard engine makes a few more mistakes on some clean pages in Arabic and Chinese (0.5 to 0.9 and 0.3 to 0.7), and reads Arabic at 100 DPI worse (1.4 to 6.1). It is in use because columns and real scans gain far more.
-   A text column beside a table with aligned rows can be taken for a part of the table.

A long file: 300 scanned pages (45 MB, 150 DPI) were read in 3 minutes 20 seconds with the Standard engine on 12 cores, and their text was added in about a second. The file grew by 4%. The browser used up to 2.5 GB of memory while it read: 2.1 GB after the first 30 pages, and 0.3 GB more by the last one. The engine uses fewer cores on a device with little memory. Measured with `node bench/big.mjs --pages 300`.

### 📴 Offline Use & Installation

A service worker saves BentoPDF in the browser on the first visit. After that, it opens without a connection. Click **Offline** in the menu to install it as an app, and to download the parts that are not saved automatically:

| Part | Size | Saved |
| :--- | :--- | :--- |
| All tools, including PDF Editor and the Standard OCR engine | about 8 MB | On the first visit |
| Converter for Word, Excel, and PowerPoint files | about 80 MB | On first use, or in the **Offline** dialog |
| OCR languages | up to 6 MB each | On first use, or in the **Offline** dialog |
| Models of the AI OCR engine, and the engine itself | about 25 MB for the first, 8 to 17 MB for each more | On first use, or in the **Offline** dialog |
| Fonts and stamps of PDF Editor | under 1 MB each, 5 to 9 MB for Chinese, Japanese, and Korean | When a PDF or a change of its text needs one |

When you host BentoPDF yourself:

-   **The OCR languages are part of the build**, so that they are not loaded from another server. The first `npm run dev` or `npm run build` downloads them into `public/tessdata` (170 MB for all 102 languages) and checks them against `scripts/ocr-assets.json`. To publish only some of them, set `OCR_LANGUAGES`, for example `OCR_LANGUAGES=eng,ind npm run build`, or `docker build --build-arg OCR_LANGUAGES=eng,ind .`
-   **The models of the AI OCR engine are part of the build too.** They are downloaded into `public/ocr-ai` (100 MB for all 11 models) and checked in the same way. To publish only some of them, set `OCR_AI_MODELS` to their ids in `src/js/ocr/engines/paddle-models.ts`, for example `OCR_AI_MODELS=latin,chinese`. With `OCR_AI_MODELS=none`, the build has only the Standard engine. After changing the list of languages or models in the code, `node scripts/update-ocr-assets.mjs languages` or `node scripts/update-ocr-assets.mjs models` writes `scripts/ocr-assets.json` again.

-   **The fonts and stamps of PDF Editor are part of the build as well**, so that the editor does not load them from a CDN. The fonts (50 MB, for Latin, Greek, Cyrillic, Arabic, Hebrew, Chinese, Japanese, and Korean text) are copied from npm packages into `public/pdf-fonts`. The editor loads one when a PDF uses a font that it does not carry, and when changed text needs one. To publish only some of them, set `EDITOR_FONTS` to the groups in `src/js/config/editor-fonts.json`, for example `EDITOR_FONTS=latin,serif,mono`.

-   **Use HTTPS or `localhost`.** Browsers do not allow service workers on plain HTTP addresses. The tools still work there while you are online.
-   **Do not cache `sw.js`.** Send `Cache-Control: no-cache` for this file, or visitors stay on an old version. The Docker image already does.
-   **Changed your response headers?** Saved pages keep the old ones until you publish a build with other changes, or until visitors clear the site data.
-   **Need to switch offline mode off?** Set `selfDestroying: true` in the `VitePWA` options in `vite.config.ts`, remove the `setupPwa()` call from `src/js/main.ts` and the "Works Offline" badge from `index.html`, and publish that build. It removes the service worker and everything it saved from the browsers of your visitors, and reloads their open tabs.

Offline mode only exists in builds. To try it, run `npm run build` and then `npm run preview`, not `npm run dev`.

---



## 🛠️ Tech Stack & Background

BentoPDF was originally built using **HTML**, **CSS**, and **vanilla JavaScript**. As the project grew, it was migrated to a modern stack for better maintainability and scalability:

-   **Vite**: A fast build tool for modern web development.
-   **TypeScript**: For type safety and an improved developer experience.
-   **Tailwind CSS**: For rapid and consistent UI development.

> **Note:** Some parts of the codebase still use legacy structures from the original implementation. Contributors should expect gradual updates as testing and refactoring continue.

---

## 🗺️ Roadmap

### Planned Features:
-   **HTML to PDF**: Convert HTML files or web pages into PDF documents.
-   **Markdown to PDF**: Enhanced support for converting `.md` files to PDF.
-   **Sanitize PDF**: Remove potentially malicious content like scripts from PDFs.
-   **Convert to PDF/A**: Convert PDFs to the PDF/A archival format.
-   **Edit PDF Content**: PDF Editor changes text line by line. Still to come: text that flows on into the next line, and moving or replacing pictures.

Contributions and discussions on the roadmap are welcome! Join the conversation via [Discord](https://discord.gg/q42xWQmJ).

---

## 🤝 Contributing

We welcome contributions from the community! Here’s how you can get started:

1.  **Fork the repository** and create your branch from `main`.
2.  Follow the **Getting Started** steps to set up your local environment.
3.  Make your changes and commit them with a clear message.
    Run `npm run test:run` for the unit tests. For the tests in real browsers, run `npx playwright install` once, then `npm run build` and `npm run test:e2e`.
4.  **Open a Pull Request** and describe the changes you've made.

Have an idea for a new tool or an improvement? [Open an issue](https://github.com/alam00000/bentopdf/issues) to discuss it first.

---

## Special Thanks

BentoPDF wouldn’t be possible without the amazing open-source tools and libraries that power it. We’d like to extend our heartfelt thanks to the creators and maintainers of:  

- **[PDFLib.js](https://pdf-lib.js.org/)** – For enabling powerful client-side PDF manipulation.  
- **[PDF.js](https://mozilla.github.io/pdf.js/)** – For the robust PDF rendering engine in the browser.  
- **[qpdf](https://github.com/qpdf/qpdf)** and **[qpdf-wasm](https://github.com/mssio/qpdf-wasm)** – For encrypting, decrypting, repairing, and linearizing PDFs without changing their contents.  
- **[EmbedPDF](https://github.com/embedpdf/embed-pdf-viewer)** – For seamless PDF embedding in web pages.  
- **[PDFium](https://pdfium.googlesource.com/pdfium/)** (through EmbedPDF) – For changing the text of a PDF where it stands.  
- **[Noto fonts](https://fonts.google.com/noto)** (OFL-1.1) – For showing and writing text whose own font is not in the PDF.  
- **[Tesseract.js](https://tesseract.projectnaptha.com/)** (Apache-2.0) – For recognizing text in scanned documents.  
- **[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)** (Apache-2.0), **[ONNX Runtime](https://onnxruntime.ai/)** (MIT), and **[OpenCV.js](https://github.com/TechStark/opencv-js)** (Apache-2.0) – For the AI engine that recognizes text in photos and poor scans.  
- **[Cropper.js](https://fengyuanchen.github.io/cropperjs/)** – For intuitive image cropping functionality.  
- **[LibreOffice](https://www.libreoffice.org/)** and **[libreoffice-document-converter](https://github.com/matbeedotcom/libreoffice-document-converter)** (MPL-2.0) – For converting Word, Excel, and PowerPoint files in the browser.  
- **[Vite](https://vitejs.dev/)** – For lightning-fast development and build tooling.  
- **[Vite PWA](https://vite-pwa-org.netlify.app/)** and **[Workbox](https://developer.chrome.com/docs/workbox)** – For offline support.  
- **[Tailwind CSS](https://tailwindcss.com/)** – For rapid, flexible, and beautiful UI styling.  
- **[Fontsource](https://fontsource.org/)** – For self-hosted open-source fonts.  

Your work inspires and empowers developers everywhere. Thank you for making open-source amazing!

## 📜 License

This project is licensed under the **Apache 2.0**. See the [LICENSE](https://github.com/alam00000/bentopdf/blob/main/LICENSE) file for details.
