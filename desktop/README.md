# reWork para computador

O app do Windows é o de `../desktop-tauri` (Tauri, sob demanda), que usa a interface `ui/` e os ícones `assets/` daqui. Este, em Electron, segue valendo para o Mac. Para publicar: a mesma versão em `package.json` (e no lock) e em `../desktop-tauri/app/Cargo.toml` (e no lock), e push na main.

Sincroniza o reWork Arquivos com a pasta `reWork` do computador. Não faz parte do servidor: tem o próprio `package.json` e fica fora da imagem Docker.

- `lib/engine.js`: motor de uma pasta. Compara o que havia, o que há no computador e o que há no reWork.
- `lib/manager.js`: conta, pastas escolhidas e quando sincronizar. `lib/api.js`: conversa com o servidor. `lib/names.js`: regras de nomes.
- `main.js`, `preload.js`, `ui/`: bandeja e janela (Electron). `explorer.js`: atalho na lateral do Explorer.
- No servidor: `files-sync.js` (rotas) e `commitSync`/`trashSeen` em `files-tree.js`.

```
npm install
npm start          # abre em desenvolvimento
npm run dist       # gera dist/reWork-Instalador-<versão>.exe (sem assinatura)
```

Com `REWORK_TESTE=C:/alguma/pasta`, conta, configuração e arquivos ficam só nela; o registro do Windows não é tocado e o navegador não abre sozinho (o endereço sai em `dados/log.txt`).

Testes: `tests/files-sync.test.js`, na raiz. `SYNC_FIRST=100 SYNC_RUNS=40` faz mais sorteios; `SYNC_SEED=112` repete um deles. Mudou algo no motor? Rode bastante.
