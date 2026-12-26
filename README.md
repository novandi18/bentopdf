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
| **PDF Editor** | A comprehensive editor to modify your PDFs. It also [recognizes the text of scanned pages](#-text-recognition-ocr), so that you can search, select, and copy it. |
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
| **OCR PDF** | Make scanned PDFs searchable and copyable with [Optical Character Recognition](#-text-recognition-ocr), in more than 100 languages. |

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

**PDF Editor** and **OCR PDF** recognize the text of scanned pages in the browser. No page is sent to a server, and the engines, languages, and models are loaded from the site itself.

-   **The PDF stays as it is.** The recognized text is added as an invisible layer behind each page. Pictures, vector graphics, bookmarks, forms, and annotations are kept, and the file hardly grows. The layer can be removed again.
-   **All writing systems** can be searched and copied, including Cyrillic, Greek, Arabic, Hebrew, Thai, Devanagari, Chinese, Japanese, and Korean.
-   **Scanned pages are found automatically.** Pages that already have text are skipped, and you can limit the work to a page range.
-   **Pages that are upside down or sideways are turned upright**, and tilted scans are straightened before they are read.
-   **Check Words** lists the words that the engine was not sure of, each with a picture of its line, to correct them.
-   **Export** the text as TXT, Markdown, hOCR, or JSON with the place of each word.
-   **Read an Area** in PDF Editor recognizes only the part of a page that you select, to copy it.

There are two engines:

| Engine | Best for | Download |
| :--- | :--- | :--- |
| **Standard** ([Tesseract](https://github.com/naptha/tesseract.js)) | Clean scans. 102 languages, several per document. | 1 to 6 MB per language |
| **AI** ([PP-OCRv5](https://github.com/PaddlePaddle/PaddleOCR) with [ONNX Runtime](https://onnxruntime.ai/)) | Photos, poor scans, and Chinese, Japanese, and Korean. One writing system per document. | About 25 MB for the first model, 8 to 17 MB for each more |

The AI engine reads line by line, so the place of a single word in its text layer is less exact than with the Standard engine. It does not find out the order of columns, and its model for the Arabic alphabet often leaves out the digits 0 to 9 inside a line.

### 📴 Offline Use & Installation

A service worker saves BentoPDF in the browser on the first visit. After that, it opens without a connection. Click **Offline** in the menu to install it as an app, and to download the parts that are not saved automatically:

| Part | Size | Saved |
| :--- | :--- | :--- |
| All tools, including PDF Editor and the Standard OCR engine | about 8 MB | On the first visit |
| Converter for Word, Excel, and PowerPoint files | about 80 MB | On first use, or in the **Offline** dialog |
| OCR languages | up to 6 MB each | On first use, or in the **Offline** dialog |
| Models of the AI OCR engine, and the engine itself | about 25 MB for the first, 8 to 17 MB for each more | On first use, or in the **Offline** dialog |

When you host BentoPDF yourself:

-   **The OCR languages are part of the build**, so that they are not loaded from another server. The first `npm run dev` or `npm run build` downloads them into `public/tessdata` (170 MB for all 102 languages) and checks them against `scripts/ocr-assets.json`. To publish only some of them, set `OCR_LANGUAGES`, for example `OCR_LANGUAGES=eng,ind npm run build`, or `docker build --build-arg OCR_LANGUAGES=eng,ind .`
-   **The models of the AI OCR engine are part of the build too.** They are downloaded into `public/ocr-ai` (100 MB for all 11 models) and checked in the same way. To publish only some of them, set `OCR_AI_MODELS` to their ids in `src/js/ocr/engines/paddle-models.ts`, for example `OCR_AI_MODELS=latin,chinese`. With `OCR_AI_MODELS=none`, the build has only the Standard engine. After changing the list of languages or models in the code, `node scripts/update-ocr-assets.mjs languages` or `node scripts/update-ocr-assets.mjs models` writes `scripts/ocr-assets.json` again.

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
-   **Edit PDF Content**: Directly edit text and other content within your PDF.

Contributions and discussions on the roadmap are welcome! Join the conversation via [Discord](https://discord.gg/q42xWQmJ).

---

## 🤝 Contributing

We welcome contributions from the community! Here’s how you can get started:

1.  **Fork the repository** and create your branch from `main`.
2.  Follow the **Getting Started** steps to set up your local environment.
3.  Make your changes and commit them with a clear message.
4.  **Open a Pull Request** and describe the changes you've made.

Have an idea for a new tool or an improvement? [Open an issue](https://github.com/alam00000/bentopdf/issues) to discuss it first.

---

## Special Thanks

BentoPDF wouldn’t be possible without the amazing open-source tools and libraries that power it. We’d like to extend our heartfelt thanks to the creators and maintainers of:  

- **[PDFLib.js](https://pdf-lib.js.org/)** – For enabling powerful client-side PDF manipulation.  
- **[PDF.js](https://mozilla.github.io/pdf.js/)** – For the robust PDF rendering engine in the browser.  
- **[qpdf](https://github.com/qpdf/qpdf)** and **[qpdf-wasm](https://github.com/mssio/qpdf-wasm)** – For encrypting, decrypting, repairing, and linearizing PDFs without changing their contents.  
- **[EmbedPDF](https://github.com/embedpdf/embed-pdf-viewer)** – For seamless PDF embedding in web pages.  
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
