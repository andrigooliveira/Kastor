// Gera os ícones do botão direito do Explorer a partir dos traços do Lucide.
// node desktop-tauri/app/icones/gerar.js
const fs = require('fs'), path = require('path'), sharp = require('sharp');
const COR = '#9B51FF'; // o roxo do reWork um pouco mais claro: lê bem no menu claro e no escuro
const ICONES = {
  offline: '<path d="M12 2v8"/><path d="m16 6-4 4-4-4"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 18h.01"/><path d="M10 18h.01"/>',
  online: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  web: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'
};
// Bitmap de 32 bits, de baixo para cima, em BGRA: todo leitor de .ico entende (PNG pequeno, não).
function dib(t, rgba) {
  const linha = Math.ceil(t / 32) * 4, b = Buffer.alloc(40 + t * t * 4 + linha * t);
  b.writeUInt32LE(40, 0); b.writeInt32LE(t, 4); b.writeInt32LE(t * 2, 8); b.writeUInt16LE(1, 12); b.writeUInt16LE(32, 14);
  for (let y = 0; y < t; y++) for (let x = 0; x < t; x++) {
    const o = (y * t + x) * 4, d = 40 + ((t - 1 - y) * t + x) * 4;
    b[d] = rgba[o + 2]; b[d + 1] = rgba[o + 1]; b[d + 2] = rgba[o]; b[d + 3] = rgba[o + 3];
  }
  return b;
}
(async () => {
  for (const [nome, d] of Object.entries(ICONES)) {
    const pngs = [];
    for (const t of [16, 20, 24, 32, 48]) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${t}" height="${t}" viewBox="0 0 24 24" fill="none" stroke="${COR}" stroke-width="${t < 24 ? 2.2 : 2}" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
      pngs.push([t, dib(t, await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer())]);
    }
    const cab = Buffer.alloc(6 + 16 * pngs.length); cab.writeUInt16LE(1, 2); cab.writeUInt16LE(pngs.length, 4);
    let em = cab.length;
    pngs.forEach(([t, b], i) => { const o = 6 + 16 * i; cab[o] = t; cab[o + 1] = t; cab.writeUInt16LE(1, o + 4); cab.writeUInt16LE(32, o + 6); cab.writeUInt32LE(b.length, o + 8); cab.writeUInt32LE(em, o + 12); em += b.length; });
    fs.writeFileSync(path.join(__dirname, nome + '.ico'), Buffer.concat([cab, ...pngs.map(p => p[1])]));
  }
})();
