/* ───────────────────────────────────────────────────────────────
   reWork Arquivos — sincronização com o app do computador (files-sync.js)

   O app (pasta desktop/) compara três coisas: o que havia na última vez, o
   que há no computador e o que há aqui. Para isso ele precisa de pouco:

   - GET  /api/files/sync/me      quem é e em quais organizações pode usar
   - GET  /api/files/sync/roots   clientes, equipes e pastas compartilhadas
   - GET  /api/files/sync/revs    número que muda quando algo muda na área
   - GET  /api/files/sync/tree    tudo o que há na área, numa lista só
   - DELETE /api/files/sync/nodes/:id?seen=  exclui só se ninguém mexeu

   Enviar, baixar, criar pasta, mover e renomear usam as rotas de sempre. O
   envio leva um campo `sync` com a versão que a pessoa tinha: se a daqui já
   for outra, o arquivo entra com outro nome e nada é substituído
   (commitFile, em files-tree.js).
   ─────────────────────────────────────────────────────────────── */
const ROOTS_MAX = 200;

function setupSyncRoutes(app, { tree, guard, route, requireAuth, scopeOf, check, notRoot, within, areaInfo, areaName = () => '', syncInfo = () => ({}) }) {
  app.get('/api/files/sync/me', requireAuth, (req, res) => res.json(syncInfo(req)));

  app.get('/api/files/sync/roots', guard, route(async (req, res) => {
    const own = req.user.isFreelancer ? [] : areaInfo(req.user).map(area => ({ area, name: areaName(area), type: area[0] === 'w' ? 'team' : 'client', role: 'team' }));
    const shared = (await tree.sharedWith(req.org.id, req.user.id)).filter(n => n.kind === 'folder' && !own.some(o => o.area === n.area))
      .map(n => ({ area: 's:' + n.id, name: n.name, type: 'shared', role: n.share_role }));
    res.json({ roots: [...own, ...shared].filter(r => r.name) });
  }));

  // null: a área não existe mais ou a pessoa perdeu o acesso.
  app.get('/api/files/sync/revs', guard, route(async (req, res) => {
    const areas = [...new Set(String(req.query.areas || '').split(',').filter(Boolean))].slice(0, ROOTS_MAX), out = {};
    for (const raw of areas) {
      try { const s = await scopeOf(req, raw); out[raw] = { area: s.area, role: s.role }; }
      catch (e) { if (!/^(BAD_ID|NO_FOLDER)$/.test(e.code)) throw e; out[raw] = null; }
    }
    const revs = await tree.revs(req.org.id, [...new Set(Object.values(out).filter(Boolean).map(o => o.area))]);
    for (const k of Object.keys(out)) if (out[k]) out[k] = { rev: revs.get(out[k].area) || 0, role: out[k].role };
    res.json({ revs: out });
  }));

  app.get('/api/files/sync/tree', guard, route(async (req, res) => {
    const { area, root, role } = await scopeOf(req, req.query.area);
    if (!root) await tree.ensureArea(req.org.id, area);
    // O número vem antes da lista: se algo mudar no meio, o app só lê de novo.
    const rev = (await tree.revs(req.org.id, [area])).get(area) || 0;
    const items = (await tree.snapshot(req.org.id, area, root)).map(n => ({ id: n.id, parentId: n.parent_id, kind: n.kind, name: n.name, hash: n.hash || undefined, size: n.size === null ? undefined : Number(n.size), at: Number(n.updated_at) }));
    res.json({ rev, role, items: within(items, root) });
  }));

  app.delete('/api/files/sync/nodes/:id', guard, route(async (req, res) => {
    const node = await tree.getNode(req.org.id, req.params.id);
    notRoot(node, await check(req, node, 'edit'));
    await tree.trashSeen(node, req.user.id, String(req.query.seen || ''));
    res.json({ deleted: true });
  }));
}

module.exports = { setupSyncRoutes };
