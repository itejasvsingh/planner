import path from 'node:path';
import { getDocumentProxy, renderPageAsImage } from 'unpdf';
import type { PdfItem } from './statementParse';

/**
 * The words on a statement that is only a picture (a scan, or a PDF drawn without text), read here on the server by
 * Tesseract, an open-source text recogniser that ships with the app: nothing is sent anywhere and no AI service is
 * used. Its misreadings are dealt with in lib/statementLedger.ts, where only figures the balance proves are kept.
 */
const MAX_PAGES = 12;
/** Pixels per PDF point: 180 dpi, enough for 8-point print. */
const SCALE = 2.5;

// Not import()ed at the top: they're large and few statements need them
const load = async () => {
  const [{ createWorker }] = await Promise.all([import('tesseract.js')]);
  const canvas = () => import('@napi-rs/canvas');
  return { createWorker, canvas };
};

/** `until`: when to stop (ms); null when not every page could be read by then, so a statement is never half read; 'long' when it has too many pages ever to be. */
export async function recognisePages(buf: Buffer, password: string | undefined, until: number): Promise<PdfItem[] | null | 'long'> {
  const open = () => getDocumentProxy(new Uint8Array(buf), password ? { password } : {});
  const pages = (await open()).numPages;
  if (pages > MAX_PAGES) return 'long';
  const { createWorker, canvas } = await load();
  const worker = await createWorker('eng', 1, {
    langPath: path.join(process.cwd(), 'node_modules/@tesseract.js-data/eng/4.0.0_best_int'),
    cacheMethod: 'none',
    gzip: true,
  });
  try {
    const items: PdfItem[] = [];
    let slowest = 0;
    for (let page = 1; page <= pages; page++) {
      const started = Date.now();
      if (started + slowest * 1.2 > until) return null;
      const pdf = await open();
      const height = (await pdf.getPage(page)).getViewport({ scale: 1 }).height;
      const image = await renderPageAsImage(pdf, page, { canvasImport: canvas, scale: SCALE });
      const { data } = await worker.recognize(Buffer.from(image), {}, { blocks: true, text: false });
      for (const block of data.blocks || []) for (const paragraph of block.paragraphs) for (const line of paragraph.lines) for (const word of line.words) {
        items.push({ str: word.text, x: word.bbox.x0 / SCALE, y: height - line.bbox.y1 / SCALE, w: (word.bbox.x1 - word.bbox.x0) / SCALE, page });
      }
      slowest = Math.max(slowest, Date.now() - started);
    }
    return items;
  } finally {
    await worker.terminate();
  }
}
