/**
 * PB-071 test fixtures: tiny synthetic PDFs built byte by byte, never sponsor
 * evidence. `pagedPdf` gives each page its own lines of text (a real text
 * layer pdf.js extracts); `imagePdf` gives every page an image and no text,
 * as a scanned document has.
 */
import { Buffer } from 'node:buffer';

const escape = (text: string): string => text.replace(/[\\()]/g, (char) => `\\${char}`);

function assemble(contents: string[]): Buffer {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '', // the page tree, filled in below
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const pageIds: number[] = [];
  for (const content of contents) {
    const contentId = objects.length + 1;
    objects.push(
      `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    );
    pageIds.push(objects.length + 1);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
  }
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** One page per entry; each string in an entry is one line of that page. */
export function pagedPdf(pages: readonly (readonly string[])[]): Buffer {
  return assemble(
    pages.map((lines) =>
      [
        'BT /F1 12 Tf 14 TL 72 720 Td',
        ...lines.map((line, index) => `${index === 0 ? '' : 'T* '}(${escape(line)}) Tj`),
        'ET',
      ].join('\n'),
    ),
  );
}

/** `pageCount` pages, each a 1x1 image with no text layer. */
export function imagePdf(pageCount = 1): Buffer {
  return assemble(
    Array.from(
      { length: pageCount },
      () => 'q 20 0 0 20 20 20 cm BI /W 1 /H 1 /CS /RGB /BPC 8 ID \xff\x00\x00 EI Q',
    ),
  );
}
