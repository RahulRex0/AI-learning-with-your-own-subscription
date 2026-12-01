import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

const require = createRequire(import.meta.url);
const { kind, data, mimeType, textLimit } = workerData;
const scanPageLimit = 8;
const pdfPageLimit = 80;
const maxDecodedPixels = 16_000_000;
const maxImageEdge = 2_200;

class ExtractionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function withOcr(task) {
  const { createWorker, OEM } = await import('tesseract.js');
  const langPath = dirname(require.resolve('@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz'));
  const worker = await createWorker('eng', OEM.LSTM_ONLY, { langPath, cacheMethod: 'none' });
  try {
    return await task(async image => (await worker.recognize(Buffer.from(image))).data.text.trim());
  } finally {
    await worker.terminate();
  }
}

async function extractImage(bytes) {
  const { imageSize } = await import('image-size');
  const { width, height, type } = imageSize(bytes);
  if (!type || !['png', 'jpg', 'webp'].includes(type)
    || mimeType !== (type === 'jpg' ? 'image/jpeg' : 'image/' + type)) {
    throw new ExtractionError(415, 'This image does not match the uploaded PNG, JPEG, or WebP format.');
  }
  if (!width || !height || width * height > maxDecodedPixels) {
    throw new ExtractionError(413, 'Images for text recognition must be at most 16 megapixels.');
  }

  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const image = await loadImage(bytes);
  const scale = Math.min(1, maxImageEdge / Math.max(image.width, image.height));
  const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const text = await withOcr(recognize => recognize(canvas.toBuffer('image/png')));
  if (!text) throw new ExtractionError(422, 'No readable text was found in this image. Try a sharper image of printed text.');
  return text;
}

async function extractPdf(bytes) {
  if (!bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) {
    throw new ExtractionError(415, 'This file is not a valid PDF.');
  }
  const { PDFParse } = await import('pdf-parse');
  const parser = new PDFParse({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    disableFontFace: true,
    useSystemFonts: false,
    maxImageSize: maxDecodedPixels,
    stopAtErrors: true,
    verbosity: 0,
  });

  try {
    const result = await parser.getText({ first: pdfPageLimit, parseHyperlinks: false });
    const pages = new Map(result.pages.map(({ num, text }) => [num, text.replaceAll('\0', '').trim()]));
    const scanned = [...pages].filter(([, text]) => !text).slice(0, scanPageLimit).map(([num]) => num);

    if (scanned.length) {
      try {
        const info = await parser.getInfo({ partial: scanned, parsePageInfo: true });
        await withOcr(async recognize => {
          for (const { pageNumber, width, height } of info.pages) {
            const desiredWidth = Math.floor(Math.min(maxImageEdge, maxImageEdge * width / height));
            if (!Number.isFinite(desiredWidth) || desiredWidth < 1 || width <= 0 || height <= 0) continue;
            const options = { partial: [pageNumber], desiredWidth, imageDataUrl: false, imageBuffer: true };
            const rendered = await parser.getScreenshot(options).then(result => result.pages[0], () => undefined);
            if (!rendered?.data?.length) continue;
            const text = await recognize(rendered.data);
            if (text) pages.set(pageNumber, text);
          }
        });
      } catch (error) {
        if (![...pages.values()].some(Boolean)) throw error;
      }
    }

    const text = [...pages].filter(([, text]) => text).map(([num, text]) => '[Page ' + num + ']\n' + text).join('\n\n');
    if (!text) throw new ExtractionError(422, 'No readable text was found in this PDF. Try a text PDF or a sharper scan.');
    return text;
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

const messages = {
  pdf: 'This PDF could not be read. Use a readable PDF without a password.',
  image: 'This image could not be read. Try a valid PNG, JPEG, or WebP image.',
  word: 'This Word document could not be read. Try a valid .docx file without a password.',
  slides: 'This PowerPoint presentation could not be read. Try a valid .pptx file without a password.',
};

try {
  const bytes = Buffer.from(data);
  const text = await (kind === 'pdf' ? extractPdf(bytes)
    : kind === 'image' ? extractImage(bytes)
    : import('./openxml-extract.mjs').then(({ extractOpenXml }) => extractOpenXml(bytes, kind, textLimit)));
  if (!text.trim()) throw new ExtractionError(422, 'The study file contains no readable text.');
  parentPort.postMessage({ text: text.slice(0, textLimit) });
} catch (error) {
  parentPort.postMessage({
    error: error instanceof ExtractionError ? error.message : messages[kind],
    status: error instanceof ExtractionError ? error.status : 422,
  });
}
