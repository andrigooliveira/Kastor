/* Desenha a 1ª página de um PDF em PNG. Roda num processo à parte (files-thumbs.js):
   um PDF malformado ou gigante derruba só este processo, nunca o reWork.
   Uso: node files-thumb-pdf.js <entrada.pdf> <saida.png> <lado maior em px> */
const fs = require('fs');
const sharp = require('sharp');
const { PDFiumLibrary } = require('@hyzyla/pdfium');

(async () => {
  const [src, dest, side] = process.argv.slice(2);
  const lib = await PDFiumLibrary.init();
  const doc = await lib.loadDocument(fs.readFileSync(src)); // com senha: falha aqui, e fica o ícone
  const page = doc.getPage(0);
  const { originalWidth: width, originalHeight: height } = page.getOriginalSize();
  const image = await page.render({
    scale: Math.min(Number(side) / Math.max(width, height), 8),
    render: (o) => sharp(o.data, { raw: { width: o.width, height: o.height, channels: 4 } }).flatten({ background: '#fff' }).png({ compressionLevel: 1 }).toBuffer()
  });
  fs.writeFileSync(dest, Buffer.from(image.data));
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
