/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — ZIP na hora do download (files-zip.js)

   Monta o .zip enquanto envia, sem arquivo temporário e sem guardar nada na
   memória além do pedaço atual. Não comprime: imagem, vídeo e PDF já são
   comprimidos, e assim o tamanho final é conhecido antes (o navegador mostra
   o progresso). Passou de 4 GB, usa zip64 só onde precisa.
   O CRC só se sabe depois de ler o arquivo, então vai logo após o conteúdo
   (bit 3) e no índice do fim, que é o que Windows e macOS leem.
   ─────────────────────────────────────────────────────────────── */
const zlib = require('zlib');

const U32 = 0xffffffff, U16 = 0xffff;
const FLAGS = 0x0808; // bit 3: CRC depois do conteúdo; bit 11: nomes em UTF-8

// Data no formato do ZIP, que não tem fuso: usa o horário de Brasília.
function dosTime(ms) {
  const d = new Date(Math.max(ms, 315619200000) - 3 * 36e5);
  return { time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1), date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate() };
}
function extra64(values) {
  if (!values.length) return Buffer.alloc(0);
  const b = Buffer.alloc(4 + values.length * 8);
  b.writeUInt16LE(1, 0); b.writeUInt16LE(values.length * 8, 2);
  values.forEach((v, i) => b.writeBigUInt64LE(BigInt(v), 4 + i * 8));
  return b;
}
function localHeader(e) {
  const x = e.big ? extra64([0, 0]) : Buffer.alloc(0), b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0); b.writeUInt16LE(e.big ? 45 : 20, 4); b.writeUInt16LE(e.dir ? 0x0800 : FLAGS, 6);
  b.writeUInt16LE(e.t.time, 10); b.writeUInt16LE(e.t.date, 12);
  if (e.big) { b.writeUInt32LE(U32, 18); b.writeUInt32LE(U32, 22); }
  b.writeUInt16LE(e.name.length, 26); b.writeUInt16LE(x.length, 28);
  return Buffer.concat([b, e.name, x]);
}
function descriptor(e, crc) {
  const b = Buffer.alloc(e.big ? 24 : 16);
  b.writeUInt32LE(0x08074b50, 0); b.writeUInt32LE(crc, 4);
  if (e.big) { b.writeBigUInt64LE(BigInt(e.size), 8); b.writeBigUInt64LE(BigInt(e.size), 16); }
  else { b.writeUInt32LE(e.size, 8); b.writeUInt32LE(e.size, 12); }
  return b;
}
function centralHeader(e, crc) {
  const far = e.at >= U32, x = extra64([...(e.big ? [e.size, e.size] : []), ...(far ? [e.at] : [])]), b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0); b.writeUInt16LE(45, 4); b.writeUInt16LE(e.big || far ? 45 : 20, 6); b.writeUInt16LE(e.dir ? 0x0800 : FLAGS, 8);
  b.writeUInt16LE(e.t.time, 12); b.writeUInt16LE(e.t.date, 14); b.writeUInt32LE(crc, 16);
  b.writeUInt32LE(e.big ? U32 : e.size, 20); b.writeUInt32LE(e.big ? U32 : e.size, 24);
  b.writeUInt16LE(e.name.length, 28); b.writeUInt16LE(x.length, 30);
  b.writeUInt32LE(e.dir ? 0x10 : 0, 38); b.writeUInt32LE(far ? U32 : e.at, 42);
  return Buffer.concat([b, e.name, x]);
}
function ending(count, at, size) {
  const b = Buffer.alloc(22), big = count >= U16 || at >= U32 || size >= U32, parts = [];
  if (big) {
    const z = Buffer.alloc(56 + 20);
    z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4); z.writeUInt16LE(45, 12); z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(count), 24); z.writeBigUInt64LE(BigInt(count), 32); z.writeBigUInt64LE(BigInt(size), 40); z.writeBigUInt64LE(BigInt(at), 48);
    z.writeUInt32LE(0x07064b50, 56); z.writeBigUInt64LE(BigInt(at + size), 64); z.writeUInt32LE(1, 72);
    parts.push(z);
  }
  b.writeUInt32LE(0x06054b50, 0); b.writeUInt16LE(Math.min(count, U16), 8); b.writeUInt16LE(Math.min(count, U16), 10);
  b.writeUInt32LE(Math.min(size, U32), 12); b.writeUInt32LE(Math.min(at, U32), 16);
  return Buffer.concat([...parts, b]);
}

/* items: [{ path, size, at, open }] com open() → stream; pasta termina em "/". */
function createZip(items) {
  let at = 0, central = 0;
  const list = items.map(i => {
    const dir = i.path.endsWith('/'), size = dir ? 0 : i.size;
    const e = { name: Buffer.from(i.path, 'utf8'), dir, size, big: size >= U32, t: dosTime(i.at), open: i.open, at };
    at += 30 + e.name.length + (e.big ? 20 : 0) + size + (dir ? 0 : e.big ? 24 : 16);
    central += centralHeader(e, 0).length;
    return e;
  });
  const end = ending(list.length, at, central);
  async function* chunks() {
    const crcs = [];
    for (const e of list) {
      yield localHeader(e);
      let crc = 0, n = 0;
      if (!e.dir) {
        for await (const c of e.open()) { crc = zlib.crc32(c, crc); n += c.length; yield c; }
        // Tamanho já prometido ao navegador: melhor falhar do que entregar um zip estragado.
        if (n !== e.size) throw new Error(`zip: tamanho mudou (${n} de ${e.size})`);
        yield descriptor(e, crc);
      }
      crcs.push(crc);
    }
    for (let i = 0; i < list.length; i += 500) yield Buffer.concat(list.slice(i, i + 500).map((e, k) => centralHeader(e, crcs[i + k])));
    yield end;
  }
  return { size: at + central + end.length, chunks };
}

module.exports = { createZip };
