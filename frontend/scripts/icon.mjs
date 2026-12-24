// Render the existing workbench mark into a multi-resolution Windows icon.
import { chromium } from "playwright";
import { readFile, writeFile } from "node:fs/promises";
const svg = await readFile(new URL("../public/mark.svg", import.meta.url));
const browser = await chromium.launch({ channel: "msedge", headless: true });
try {
  const sizes = [16, 32, 48, 256];
  const page = await browser.newPage();
  const header = Buffer.alloc(6 + 16 * sizes.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  const images = [];
  let offset = header.length;
  for (const [i, size] of sizes.entries()) {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      '<style>body{margin:0}img{width:100%}</style><img src="data:image/svg+xml;base64,' +
        svg.toString("base64") +
        '">',
    );
    const png = await page.screenshot({ omitBackground: true });
    const start = 6 + 16 * i;
    header[start] = header[start + 1] = size % 256;
    header.writeUInt16LE(1, start + 4);
    header.writeUInt16LE(32, start + 6);
    header.writeUInt32LE(png.length, start + 8);
    header.writeUInt32LE(offset, start + 12);
    offset += png.length;
    images.push(png);
  }
  await writeFile(process.argv[2], Buffer.concat([header, ...images]));
} finally {
  await browser.close();
}
