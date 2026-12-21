/* Gera os ícones a partir da marca (public/). Usa o sharp do servidor. */
const fs = require('fs'), path = require('path');
const sharp = require('../../node_modules/sharp');
const pub = path.join(__dirname, '../../public'), out = path.join(__dirname, '../assets');
const svg = fs.readFileSync(path.join(pub, 'rework_icone.svg'));
const png = (n) => sharp(svg, { density: 300 }).resize(n, n).png().toBuffer();
(async () => {
  fs.mkdirSync(out, { recursive: true });
  const sizes = [16, 24, 32, 48, 64, 128, 256], imgs = await Promise.all(sizes.map(png));
  const head = Buffer.alloc(6 + 16 * sizes.length); head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  let at = head.length;
  sizes.forEach((n, i) => { const o = 6 + 16 * i; head[o] = head[o + 1] = n % 256; head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6); head.writeUInt32LE(imgs[i].length, o + 8); head.writeUInt32LE(at, o + 12); at += imgs[i].length; });
  fs.writeFileSync(path.join(out, 'app.ico'), Buffer.concat([head, ...imgs]));
  fs.writeFileSync(path.join(out, 'app.png'), imgs[6]);
  const dot = (c, n) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 32 32"><circle cx="24" cy="24" r="8" fill="#fff"/><circle cx="24" cy="24" r="6" fill="${c}"/></svg>`);
  for (const [name, c] of [['ok', '#16a34a'], ['sync', '#2b7fff'], ['alert', '#f59e0b'], ['off', null]]) for (const [n, x] of [[16, ''], [24, '@1.5x'], [32, '@2x']]) {
    let i = sharp(await png(n)); if (c) i = i.composite([{ input: dot(c, n) }]); else i = i.grayscale();
    await i.png().toFile(path.join(out, `tray-${name}${x}.png`));
  }
  // Mac: ícone do app em 1024 (com margem, como os do macOS) e o da barra de
  // menus em "Template" (preto com transparência; o sistema pinta claro ou escuro).
  const big = await sharp(svg, { density: 600 }).resize(824, 824).png().toBuffer();
  await sharp({ create: { width: 1024, height: 1024, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: big, left: 100, top: 100 }]).png().toFile(path.join(__dirname, 'icon-mac.png'));
  const mark = fs.readFileSync(path.join(pub, 'rework_logo.svg'));
  for (const [n, x] of [[18, ''], [36, '@2x']]) {
    const alpha = await sharp(mark, { density: 300 }).resize(n, n, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).ensureAlpha().extractChannel('alpha').raw().toBuffer();
    await sharp({ create: { width: n, height: n, channels: 3, background: '#000' } }).joinChannel(alpha, { raw: { width: n, height: n, channels: 1 } }).png().toFile(path.join(out, `trayTemplate${x}.png`));
  }
  for (const f of ['geist-latin.woff2', 'geist-latin-ext.woff2']) fs.copyFileSync(path.join(pub, 'fonts', f), path.join(__dirname, '../ui', f));
})();
