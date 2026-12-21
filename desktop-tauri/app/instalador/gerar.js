// Desenha o fundo da janela do instalador (480 x 300) nas escalas do Windows.
// node desktop-tauri/app/instalador/gerar.js   (precisa do Edge)
const fs = require('fs'), os = require('os'), path = require('path'), sharp = require('sharp'), { execFileSync } = require('child_process');
const UI = path.join(__dirname, '../../../desktop/ui'), url = (f) => 'file:///' + path.join(UI, f).replace(/\\/g, '/');
const EDGE = process.env.EDGE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const logo = fs.readFileSync(path.join(UI, 'rework_branco.svg'), 'utf8');
const simbolo = [...logo.matchAll(/<path d="([^"]+)" fill="url/g)].map(m => `<path d="${m[1]}"/>`).join('');
const html = `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: Geist; src: url(${url('geist-latin.woff2')}); font-weight: 100 900; }
* { margin: 0; box-sizing: border-box; }
body { width: 480px; height: 300px; overflow: hidden; background: #17171c; color: #f5f5f7; font-family: Geist; -webkit-font-smoothing: antialiased; position: relative; }
.marca { position: absolute; right: -110px; top: -64px; width: 280px; fill: #7A00FF; opacity: .13; }
.logo { position: absolute; left: 40px; top: 40px; width: 136px; }
h1 { position: absolute; left: 40px; top: 150px; font-size: 24px; font-weight: 650; letter-spacing: -.02em; line-height: 1.2; }
p { position: absolute; left: 40px; top: 184px; font-size: 14px; color: #b8b8b8; }
</style><svg class="marca" viewBox="0 0 102 101">${simbolo}</svg><img class="logo" src="${url('rework_branco.svg')}"><h1>Instalando o reWork</h1><p>Leva poucos segundos e o app abre sozinho.</p>`;
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rework-inst-')), pag = path.join(dir, 'p.html'); fs.writeFileSync(pag, html);
  for (const esc of [100, 125, 150, 200]) {
    const png = path.join(dir, esc + '.png'), w = 480 * esc / 100, h = 300 * esc / 100;
    execFileSync(EDGE, ['--headless=new', '--disable-gpu', '--allow-file-access-from-files', '--user-data-dir=' + path.join(dir, 'perfil'), '--force-device-scale-factor=' + esc / 100, '--window-size=600,500', '--virtual-time-budget=3000', '--screenshot=' + png, 'file:///' + pag.replace(/\\/g, '/')], { stdio: 'ignore' });
    const rgb = await sharp(png).extract({ left: 0, top: 0, width: w, height: h }).removeAlpha().raw().toBuffer();
    // BMP de 24 bits, de baixo para cima: o que o instalador sabe abrir.
    const linha = Math.ceil(w * 3 / 4) * 4, b = Buffer.alloc(54 + linha * h);
    b.write('BM'); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(54, 10); b.writeUInt32LE(40, 14); b.writeInt32LE(w, 18); b.writeInt32LE(h, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 3, d = 54 + (h - 1 - y) * linha + x * 3; b[d] = rgb[o + 2]; b[d + 1] = rgb[o + 1]; b[d + 2] = rgb[o]; }
    fs.writeFileSync(path.join(__dirname, `fundo-${esc}.bmp`), b);
  }
  fs.rmSync(dir, { recursive: true, force: true });
})();
