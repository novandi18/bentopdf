import { showLoader, hideLoader, showAlert } from '../ui.js';
import { downloadFile, formatBytes } from '../utils/helpers.js';
import { state } from '../state.js';
import { icons, createIcons } from 'lucide';
import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist';
import {
    PDFArray,
    PDFDict,
    PDFDocument,
    PDFName,
    PDFNumber,
    PDFObject,
    PDFObjectCopier,
    PDFRawStream,
    PDFRef,
    PDFStream,
    concatTransformationMatrix,
    drawObject,
    popGraphicsState,
    pushGraphicsState,
} from 'pdf-lib';

type ExtractionMode = 'jpg' | 'jp2' | 'png';

interface EmbeddedImage {
    ref: PDFRef;
    stream: PDFRawStream;
    pageNum: number;
    width: number;
    height: number;
}

interface ExtractedImage {
    blob: Blob;
    url: string;
    fileName: string;
    format: string;
    hasPreview: boolean;
    pageNum: number;
    width: number;
    height: number;
    selected: boolean;
    card?: HTMLElement;
}

const MIME_TYPES = { jpg: 'image/jpeg', jp2: 'image/jp2', png: 'image/png' };

let extractedImages: ExtractedImage[] = [];
let skippedCount = 0;
let baseName = 'document';

function getNumber(dict: PDFDict, key: string) {
    const value = dict.lookup(PDFName.of(key));
    return value instanceof PDFNumber ? value.asNumber() : 0;
}

/**
 * Finds every image used by the pages of a document, including those nested in
 * form XObjects and tiling patterns. An image shared by several pages is listed
 * once, under the first page that uses it.
 */
export function collectImages(pdfDoc: PDFDocument): EmbeddedImage[] {
    const images: EmbeddedImage[] = [];
    const visited = new Set<PDFObject>();

    const walkResources = (resources: PDFObject | undefined, pageNum: number) => {
        if (!(resources instanceof PDFDict) || visited.has(resources)) return;
        visited.add(resources);

        for (const category of ['XObject', 'Pattern']) {
            const entries = resources.lookup(PDFName.of(category));
            if (!(entries instanceof PDFDict)) continue;

            for (const ref of entries.values()) {
                if (!(ref instanceof PDFRef) || visited.has(ref)) continue;
                visited.add(ref);

                const stream = pdfDoc.context.lookup(ref);
                if (!(stream instanceof PDFStream)) continue;

                if (stream.dict.lookup(PDFName.of('Subtype')) !== PDFName.of('Image')) {
                    walkResources(stream.dict.lookup(PDFName.of('Resources')), pageNum);
                } else if (stream instanceof PDFRawStream) {
                    images.push({
                        ref,
                        stream,
                        pageNum,
                        width: getNumber(stream.dict, 'Width'),
                        height: getNumber(stream.dict, 'Height'),
                    });
                }
            }
        }
    };

    pdfDoc.getPages().forEach((page, index) => walkResources(page.node.Resources(), index + 1));
    return images;
}

function isGrayOrRgb(colorSpace: PDFObject | undefined) {
    if (colorSpace instanceof PDFName) {
        return colorSpace === PDFName.of('DeviceGray') || colorSpace === PDFName.of('DeviceRGB');
    }
    if (!(colorSpace instanceof PDFArray) || colorSpace.size() === 0) return false;

    const family = colorSpace.lookup(0);
    if (family === PDFName.of('CalGray') || family === PDFName.of('CalRGB')) return true;
    if (family !== PDFName.of('ICCBased')) return false;

    const profile = colorSpace.lookup(1);
    return profile instanceof PDFStream && [1, 3].includes(getNumber(profile.dict, 'N'));
}

// A Decode array of [0 1 0 1 ...] is the default and leaves the samples unchanged.
function altersSamples(decode: PDFObject | undefined) {
    if (!(decode instanceof PDFArray)) return false;
    return decode.asArray().some((_, i) => {
        const value = decode.lookup(i);
        return !(value instanceof PDFNumber) || value.asNumber() !== i % 2;
    });
}

/**
 * Decides how an image can leave the PDF. The stored bytes are only reused when
 * they look the same on their own as they do on the page; anything that depends
 * on other PDF objects (masks, CMYK, palettes) has to be rendered to PNG.
 */
export function getExtractionMode(dict: PDFDict): ExtractionMode {
    let filter = dict.lookup(PDFName.of('Filter'));
    let params = dict.lookup(PDFName.of('DecodeParms'));
    if (filter instanceof PDFArray) {
        if (filter.size() !== 1) return 'png';
        filter = filter.lookup(0);
    }
    if (params instanceof PDFArray) params = params.size() > 0 ? params.lookup(0) : undefined;

    // pdf.js cannot decode JPEG 2000 without its optional wasm files, which this
    // app does not ship, so rendering one would silently produce a blank image.
    if (filter === PDFName.of('JPXDecode')) return 'jp2';
    if (filter !== PDFName.of('DCTDecode')) return 'png';

    const isMasked = dict.has(PDFName.of('SMask')) || dict.has(PDFName.of('Mask'));
    const colorTransform = params instanceof PDFDict ? params.lookup(PDFName.of('ColorTransform')) : undefined;
    const hasCustomTransform = colorTransform instanceof PDFNumber && colorTransform.asNumber() === 0;

    if (isMasked || hasCustomTransform || altersSamples(dict.lookup(PDFName.of('Decode')))) return 'png';
    return isGrayOrRgb(dict.lookup(PDFName.of('ColorSpace'))) ? 'jpg' : 'png';
}

/**
 * Builds a PDF holding one image per page, each page being exactly as large as
 * its image. Rendering it at scale 1 yields the images at their native size and
 * leaves color spaces, filters and transparency to pdf.js.
 */
export async function buildImagePdf(pdfDoc: PDFDocument, images: EmbeddedImage[]) {
    const imagePdf = await PDFDocument.create();
    const copier = PDFObjectCopier.for(pdfDoc.context, imagePdf.context);

    for (const { ref, width, height } of images) {
        const page = imagePdf.addPage([width, height]);
        const name = page.node.newXObject('Image', copier.copy(ref));
        page.pushOperators(
            pushGraphicsState(),
            concatTransformationMatrix(width, 0, 0, height, 0, 0),
            drawObject(name),
            popGraphicsState()
        );
    }
    return imagePdf.save();
}

// pdf.js leaves the page empty instead of throwing when it cannot decode an image.
function isFullyTransparent(context: CanvasRenderingContext2D, width: number, height: number) {
    const { data } = context.getImageData(0, 0, width, height);
    for (let i = 3; i < data.length; i += 4) {
        if (data[i] !== 0) return false;
    }
    return true;
}

async function renderPageToPng(pdf: pdfjsLib.PDFDocumentProxy, pageNum: number): Promise<Blob | null> {
    const page = await pdf.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const context = canvas.getContext('2d');

    try {
        await page.render({ canvasContext: context, viewport, canvas, background: 'rgba(0,0,0,0)' }).promise;
        if (isFullyTransparent(context, canvas.width, canvas.height)) return null;
        return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    } finally {
        page.cleanup();
        canvas.width = 0;
        canvas.height = 0;
    }
}

function releaseImages() {
    extractedImages.forEach(image => URL.revokeObjectURL(image.url));
    extractedImages = [];
    skippedCount = 0;
}

async function extractAll(pdfDoc: PDFDocument, images: EmbeddedImage[]) {
    const blobs = new Map<EmbeddedImage, { blob: Blob; mode: ExtractionMode }>();
    const toRender: EmbeddedImage[] = [];

    for (const image of images) {
        if (image.width < 1 || image.height < 1) continue;
        const mode = getExtractionMode(image.stream.dict);
        if (mode === 'png') {
            toRender.push(image);
        } else {
            const bytes = new Uint8Array(image.stream.getContents());
            blobs.set(image, { blob: new Blob([bytes], { type: MIME_TYPES[mode] }), mode });
        }
    }

    if (toRender.length > 0) {
        const pdf = await pdfjsLib.getDocument({ data: await buildImagePdf(pdfDoc, toRender) }).promise;
        try {
            for (let i = 0; i < toRender.length; i++) {
                showLoader(`Extracting image ${blobs.size + 1} of ${images.length}...`);
                try {
                    const blob = await renderPageToPng(pdf, i + 1);
                    if (blob) blobs.set(toRender[i], { blob, mode: 'png' });
                } catch (e) {
                    console.warn(`Skipping an unreadable image on page ${toRender[i].pageNum}:`, e);
                }
            }
        } finally {
            await pdf.destroy();
        }
    }

    const countPerPage = new Map<number, number>();
    for (const image of images) {
        const result = blobs.get(image);
        if (!result) {
            skippedCount++;
            continue;
        }
        const { pageNum, width, height } = image;
        const position = (countPerPage.get(pageNum) || 0) + 1;
        countPerPage.set(pageNum, position);

        extractedImages.push({
            blob: result.blob,
            url: URL.createObjectURL(result.blob),
            fileName: `${baseName}_p${pageNum}_${position}.${result.mode}`,
            format: result.mode.toUpperCase(),
            hasPreview: result.mode !== 'jp2',
            pageNum,
            width,
            height,
            selected: true,
        });
    }
}

function getVisibleImages() {
    const minSize = parseInt((document.getElementById('min-size-slider') as HTMLInputElement).value);
    return extractedImages.filter(image => Math.min(image.width, image.height) >= minSize);
}

function createImageCard(image: ExtractedImage) {
    const card = document.createElement('label');
    card.className = 'group relative block cursor-pointer';
    card.title = image.fileName;

    const frame = document.createElement('div');
    frame.className = 'w-full h-36 bg-gray-800 rounded-lg flex items-center justify-center overflow-hidden border-2 border-gray-600 group-hover:border-gray-500 group-has-[:checked]:border-indigo-500 transition-colors';

    if (image.hasPreview) {
        const img = document.createElement('img');
        img.src = image.url;
        img.alt = '';
        img.loading = 'lazy';
        img.decoding = 'async';
        // Mid-gray keeps both black and white transparent artwork visible.
        img.className = 'max-w-full max-h-full object-contain bg-gray-500';
        frame.appendChild(img);
    } else {
        frame.innerHTML = '<span class="flex flex-col items-center gap-2 text-xs text-gray-400"><i data-lucide="image-off" class="w-8 h-8"></i>No preview</span>';
    }

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = image.selected;
    checkbox.className = 'absolute top-2 left-2 w-4 h-4 accent-indigo-600 cursor-pointer';
    checkbox.onchange = () => {
        image.selected = checkbox.checked;
        updateSelectionUI();
    };

    const pageBadge = document.createElement('span');
    pageBadge.className = 'absolute top-1 right-1 bg-gray-900/75 text-white text-xs rounded-full px-2 py-1';
    pageBadge.textContent = `Page ${image.pageNum}`;

    const dimensions = document.createElement('span');
    dimensions.className = 'block mt-2 text-xs font-medium text-center text-gray-200';
    dimensions.textContent = `${image.width} × ${image.height} px`;

    const details = document.createElement('span');
    details.className = 'block text-xs text-center text-gray-400';
    details.textContent = `${image.format}, ${formatBytes(image.blob.size)}`;

    card.append(frame, checkbox, pageBadge, dimensions, details);
    return card;
}

function updateSelectionUI() {
    const visible = getVisibleImages();
    const selectedCount = visible.filter(image => image.selected).length;
    const hiddenCount = extractedImages.length - visible.length;

    extractedImages.forEach(image => {
        image.card.hidden = !visible.includes(image);
        image.card.querySelector('input').checked = image.selected;
    });

    const total = extractedImages.length;
    let summary = `Found ${total} ${total === 1 ? 'image' : 'images'}. ${selectedCount} selected`;
    if (hiddenCount > 0) summary += `, ${hiddenCount} hidden by size`;
    summary += '.';
    if (skippedCount > 0) summary += ` ${skippedCount} could not be read and ${skippedCount === 1 ? 'was' : 'were'} skipped.`;
    document.getElementById('extracted-images-text').textContent = summary;

    document.getElementById('min-size-value').textContent = (document.getElementById('min-size-slider') as HTMLInputElement).value;
    document.getElementById('no-visible-images').hidden = visible.length > 0;

    const selectAll = document.getElementById('select-all-images') as HTMLInputElement;
    selectAll.disabled = visible.length === 0;
    selectAll.checked = visible.length > 0 && selectedCount === visible.length;
    selectAll.indeterminate = selectedCount > 0 && selectedCount < visible.length;

    (document.getElementById('process-btn') as HTMLButtonElement).disabled = selectedCount === 0;
}

export async function setupExtractImagesTool() {
    const optionsPanel = document.getElementById('extract-images-options');
    const grid = document.getElementById('extracted-images-grid');

    // This runs again for every uploaded file, so results of the last one go first.
    releaseImages();
    grid.textContent = '';
    optionsPanel.classList.add('hidden');
    document.getElementById('back-to-grid')?.addEventListener('click', releaseImages, { once: true });

    showLoader('Looking for images...');
    let embeddedImages: EmbeddedImage[] = [];
    try {
        baseName = state.files[0].name.replace(/\.pdf$/i, '');
        embeddedImages = collectImages(state.pdfDoc);
        await extractAll(state.pdfDoc, embeddedImages);
    } catch (e) {
        console.error(e);
        releaseImages();
        showAlert('Error', 'Could not extract images. The PDF may be corrupted.');
        return;
    } finally {
        hideLoader();
    }

    if (embeddedImages.length === 0) {
        showAlert('No Images Found', 'This PDF has no embedded images. To save whole pages as images, use the PDF to PNG or PDF to JPG tool.');
        return;
    }
    if (extractedImages.length === 0) {
        showAlert('Images Not Readable', 'This PDF contains images, but none of them could be read.');
        return;
    }

    extractedImages.forEach(image => {
        image.card = createImageCard(image);
        grid.appendChild(image.card);
    });
    createIcons({ icons });

    document.getElementById('min-size-slider').oninput = updateSelectionUI;
    const selectAll = document.getElementById('select-all-images') as HTMLInputElement;
    selectAll.onchange = () => {
        getVisibleImages().forEach(image => { image.selected = selectAll.checked; });
        updateSelectionUI();
    };

    updateSelectionUI();
    optionsPanel.classList.remove('hidden');
}

export async function extractImages() {
    const images = getVisibleImages().filter(image => image.selected);
    if (images.length === 0) {
        showAlert('No Images Selected', 'Please select at least one image to download.');
        return;
    }

    if (images.length === 1) {
        downloadFile(images[0].blob, images[0].fileName);
        return;
    }

    showLoader('Creating ZIP file...');
    try {
        const zip = new JSZip();
        images.forEach(image => zip.file(image.fileName, image.blob));
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        downloadFile(zipBlob, `${baseName}-images.zip`);
    } catch (e) {
        console.error(e);
        showAlert('Error', 'Could not create the ZIP file.');
    } finally {
        hideLoader();
    }
}
