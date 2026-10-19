/** PDF parsing runs in a terminable worker; never accepts a URL or executes PDF actions. */
import { parentPort, workerData } from 'node:worker_threads';
import { getDocument, OPS, version } from 'pdfjs-dist/legacy/build/pdf.mjs';

const { bytes, limits } = workerData;
const loading = getDocument({
  data: new Uint8Array(bytes),
  stopAtErrors: true,
  useWorkerFetch: false,
  useSystemFonts: false,
  disableFontFace: true,
  useWasm: false,
  maxImageSize: -1,
  verbosity: 0,
});
const pages = [];
let result;
try {
  const pdf = await loading.promise;
  if (pdf.numPages > limits.maxPages) throw new RangeError('page limit exceeded');
  let characters = 0;
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const reader = page.streamTextContent({ disableNormalization: true }).getReader();
    let text = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      for (const item of chunk.value.items) {
        if (!('str' in item)) continue;
        const addition = item.str + (item.hasEOL ? '\n' : ' ');
        characters += addition.length;
        if (characters > limits.maxCharacters) throw new RangeError('character limit exceeded');
        text += addition;
      }
    }
    let outcome = text.trim() ? 'success' : 'empty';
    if (outcome === 'empty') {
      const operators = await page.getOperatorList();
      if (
        operators.fnArray.some((op) =>
          [
            OPS.paintImageXObject,
            OPS.paintInlineImageXObject,
            OPS.paintImageXObjectRepeat,
          ].includes(op),
        )
      )
        outcome = 'ocr-needed';
    }
    pages.push({ page: pageNumber, text, outcome });
    page.cleanup();
  }
  result = {
    status: pages.some((p) => p.outcome === 'ocr-needed')
      ? 'ocr-needed'
      : pages.some((p) => p.outcome === 'success')
        ? 'success'
        : 'empty',
    reason: pages.some((p) => p.outcome === 'ocr-needed')
      ? 'Some pages have images but no extractable text; OCR is not implemented.'
      : null,
    pages,
    version,
  };
} catch (error) {
  result = {
    status:
      error.name === 'PasswordException'
        ? 'encrypted'
        : error instanceof RangeError
          ? 'limit-exceeded'
          : 'corrupt',
    reason: error.message,
    pages: [],
    version,
  };
} finally {
  await loading.destroy();
}
parentPort.postMessage(result);
