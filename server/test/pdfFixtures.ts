/** Builds small text PDFs for tests: one entry per page, each a list of lines (top to bottom). */
export interface FixturePage {
  /** Lines of body text, from the top of the page down. */
  lines?: string[];
  /** A line at the very top (a running header) and at the very bottom (a footer, e.g. the page number). */
  header?: string;
  footer?: string;
}

const esc = (s: string) => s.replace(/[\\()]/g, (c) => "\\" + c);

export function makePdf(pages: FixturePage[], opts: { labels?: string } = {}): Buffer {
  const objs: string[] = [];
  const font = 3;
  const first = 4;
  const kids = pages.map((_, i) => `${first + i * 2 + 1} 0 R`).join(" ");
  objs.push(`<< /Type /Catalog /Pages 2 0 R${opts.labels ? ` /PageLabels ${opts.labels}` : ""} >>`);
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  pages.forEach((p, i) => {
    const text: string[] = [];
    const line = (y: number, s: string) => text.push(`BT /F1 11 Tf 72 ${y} Td (${esc(s)}) Tj ET`);
    if (p.header) line(760, p.header);
    (p.lines ?? []).forEach((l, k) => line(700 - k * 16, l));
    if (p.footer) line(40, p.footer);
    const stream = text.join("\n");
    objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${first + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`);
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
