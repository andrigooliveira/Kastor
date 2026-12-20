/* Segurança: limpeza de HTML, permissão no tempo real do Docs e IP de quem
   chama. Não usa banco. Rodar: node --test tests/security.test.js */
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const createSanitizer = require('../html-sanitize');
const { trustProxy } = require('../client-ip');

const san = createSanitizer({ saveUpload: () => ({ url: '/uploads/print.png' }) });

const ATTACKS = [
  '<svg/onload=alert(1)>', '<svg onload=alert(1)//', '<img/src=x onerror=alert(1)>',
  '<img src=x onerror=alert(1) ', '<img src="/uploads/a.png"onerror=alert(1)>', '<b/onclick=alert(1)>x</b>',
  '<b onmouseover="alert(1)">x</b>', '<a href="javascript:alert(1)">x</a>', '<a href="java\tscript:alert(1)">x</a>',
  '<a href="&#106;avascript:alert(1)">x</a>', '<a href="javascript&colon;alert(1)">x</a>', '<a href=data:text/html,x>x</a>',
  '<math><mi/onclick=alert(1)>x', '<iframe src="https://mau.com"></iframe>', '<iframe/src=javascript:alert(1)>',
  '<scr<script>ipt>alert(1)</script>', '<style>*{}</style>', '<form action=//mau.com><input></form>', '<details open ontoggle=alert(1)>'
];
for (const [kind, fn] of [['comment', 'sanitizeCommentHtml'], ['post', 'sanitizePostHtml']]) {
  test(`HTML (${kind}): nada executável passa, e o já gravado é detectado`, () => {
    for (const a of ATTACKS) {
      const out = san[fn](a);
      assert.ok(!/<[^>]*\son\w+\s*=|<(svg|math|script|style|form|input|details|iframe)|<[^>]*script\s*:|href="data:/i.test(out), a + ' → ' + out);
      assert.ok(out.lastIndexOf('<') <= out.lastIndexOf('>'), 'tag aberta no fim: ' + out);
      assert.equal(san.needsCleaning(a, kind), true, 'não detectou: ' + a);
      assert.equal(san.needsCleaning(out, kind), false, 'resultado ainda marcado: ' + out);
    }
  });
}

test('HTML: o que o editor escreve continua igual', () => {
  const ok = '<div>Oi <span class="mention">@ana</span>&nbsp;<strong>já</strong> a &amp; b &lt; c</div><ul><li>um</li></ul><br>' +
    '<img src="/uploads/a.png" alt="" width="300"><a href="https://x.com/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">x</a>';
  assert.equal(san.sanitizeCommentHtml(ok), ok);
  assert.equal(san.needsCleaning(ok, 'comment'), false);
  assert.match(san.sanitizeCommentHtml('<img src="data:image/png;base64,AAAA">'), /src="\/uploads\/print\.png"/);
});

test('HTML: texto puro não vira entidade e autolink não some', () => {
  const plain = '# Título\n> citação & "aspas" a < b <3';
  assert.equal(san.sanitizeCommentHtml(plain), plain);
  assert.match(san.sanitizeCommentHtml('Ana <ana@x.com> <https://x.com/a>'), /ana@x\.com.*https:\/\/x\.com\/a/);
});

test('HTML: cortar no tamanho máximo não deixa tag aberta', () => {
  const out = san.sanitizeCommentHtml('<p>' + '<a href="https://x.com/aaaa">b</a>'.repeat(50) + '</p>', 100);
  assert.ok(out.lastIndexOf('<') <= out.lastIndexOf('>'));
});

test('HTML: embed permitido ganha a moldura e não duplica ao salvar de novo', () => {
  const one = san.sanitizePostHtml('<p>v</p><iframe width="5" src="https://www.youtube.com/embed/abc?x=1&amp;y=2"></iframe><h2 id="t">T</h2>');
  assert.equal((one.match(/<iframe/g) || []).length, 1);
  assert.match(one, /class="post-embed"/);
  assert.match(one, /watch\?v=abc/);
  assert.equal(san.sanitizePostHtml(one), one);
  assert.equal(san.needsCleaning(one, 'post'), false);
});

test('IP: o começo do X-Forwarded-For não engana', async () => {
  const app = express();
  app.set('trust proxy', trustProxy());
  app.get('/', (req, res) => res.send(req.ip));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const ip = async xff => (await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { 'X-Forwarded-For': xff } })).text();
  try {
    assert.equal(await ip('203.0.113.9'), '203.0.113.9');                          // um proxy
    assert.equal(await ip('1.1.1.1, 203.0.113.9'), '203.0.113.9');                 // inventado + real
    assert.equal(await ip('1.1.1.1, 203.0.113.9, 172.70.1.1'), '203.0.113.9');     // Cloudflare + proxy
    assert.equal(await ip('203.0.113.9, 10.0.0.2'), '203.0.113.9');                // rede interna do Swarm
  } finally { server.close(); }
});

test('Docs em tempo real: leitor não altera, comentarista só marca comentário', async () => {
  const { Room, loadModules } = require('../docs-rt');
  await loadModules();
  const Y = await import('yjs');
  const sync = await import('y-protocols/sync');
  const enc = await import('lib0/encoding');
  const roles = { w: 'write', c: 'comment', r: 'read', x: null };
  const room = new Room('d1', { access: (_id, uid) => roles[uid] });
  const conn = uid => ({ _userId: uid, readyState: 1, closed: false, sent: 0, send() { this.sent++; }, close() { this.closed = true; } });
  const push = (uid, change) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(room.doc));
    const sv = Y.encodeStateVector(doc);
    change(doc.getXmlFragment('default'), doc);
    const e = enc.createEncoder();
    enc.writeVarUint(e, 0);
    sync.writeUpdate(e, Y.encodeStateAsUpdate(doc, sv));
    const c = conn(uid);
    room.onMessage(c, enc.toUint8Array(e));
    return c;
  };
  const text = () => room.doc.getXmlFragment('default').toString();
  push('w', f => { const p = new Y.XmlElement('paragraph'), t = new Y.XmlText(); t.insert(0, 'texto original'); p.insert(0, [t]); f.insert(0, [p]); });
  assert.match(text(), /texto original/);
  const before = text();
  push('r', f => f.get(0).get(0).insert(0, 'X'));
  push('r', f => f.delete(0, 1));
  push('c', f => f.get(0).get(0).insert(0, 'X'));
  push('c', f => f.get(0).get(0).delete(0, 3));
  push('c', f => f.get(0).get(0).format(0, 5, { bold: {} }));
  push('c', f => f.get(0).setAttribute('textAlign', 'center'));
  push('c', (f, d) => d.getMap('outro').set('a', 1));
  assert.equal(text(), before);
  push('c', f => f.get(0).get(0).format(0, 5, { kastorComment: { threadId: 'th_1' } }));
  assert.match(JSON.stringify(room.doc.getXmlFragment('default').get(0).get(0).toDelta()), /th_1/);
  assert.equal(push('x', f => f.delete(0, 1)).closed, true);
  // Leitor continua recebendo o documento (passo 1 da sincronização).
  const e = enc.createEncoder();
  enc.writeVarUint(e, 0);
  sync.writeSyncStep1(e, new Y.Doc());
  const reader = conn('r');
  room.onMessage(reader, enc.toUint8Array(e));
  assert.equal(reader.sent, 1);
  clearTimeout(room.persistTimer);
  room.awareness.destroy();
});
