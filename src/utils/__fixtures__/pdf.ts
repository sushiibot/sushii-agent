import { deflateSync } from "node:zlib";

export const hasPoppler = ["pdfinfo", "pdftotext", "pdfimages", "pdftoppm"].every(cmd => Bun.which(cmd));

/** Synthetic pages with ASCII lines and optional grayscale image XObjects. */
export function syntheticPdf(pages: {
  lines?: string[];
  images?: number[];
  noisy?: boolean;
  mediaBox?: [number, number];
  cropBox?: [number, number];
}[]): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const kids: string[] = [];
  function stream(data: string, dict = "") {
    return objects.push(`<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`);
  }
  for (const { lines = [], images = [], noisy = false, mediaBox = [612, 792], cropBox } of pages) {
    const commands = ["BT /F 10 Tf 20 760 Td 12 TL", ...lines.map(line => `(${line}) Tj T*`), "ET"];
    const refs = images.map((size, i) => {
      const samples = Buffer.alloc(size * size, 120);
      if (noisy) {
        let seed = 17;
        for (let k = 0; k < samples.length; k++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          samples[k] = seed >>> 24;
        }
      }
      const pixels = deflateSync(samples).toString("latin1");
      const ref = stream(pixels, `/Type /XObject /Subtype /Image /Width ${size} /Height ${size} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`);
      const matrix = noisy ? "612 0 0 792 0 0" : `100 0 0 100 ${20 + i * 110} 50`;
      commands.push(`q ${matrix} cm /Im${i} Do Q`);
      return `/Im${i} ${ref} 0 R`;
    });
    const content = stream(commands.join("\n"));
    const page = objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${mediaBox.join(" ")}]
      ${cropBox ? `/CropBox [0 0 ${cropBox.join(" ")}]` : ""}
      /Resources << /Font << /F 3 0 R >> /XObject << ${refs.join(" ")} >> >> /Contents ${content} 0 R >>`);
    kids.push(`${page} 0 R`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((obj, i) => {
    const offset = String(pdf.length).padStart(10, "0");
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return offset + " 00000 n \n";
  });
  const start = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}`;
  return Buffer.from(pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`, "latin1");
}
