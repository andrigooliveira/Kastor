/* Põe a pasta reWork na lateral do Explorer, como o OneDrive faz. Usa só o
   registro da própria pessoa. O desinstalador desfaz (build/installer.nsh). */
const { execFile } = require('child_process');
const ID = '{7B1F2C54-3D0A-4E6B-9C57-A52E0F6D91C8}';
const reg = (...a) => new Promise((ok, no) => execFile('reg', ['add', ...a, '/f'], { windowsHide: true }, e => (e ? no(e) : ok())));
async function pinToExplorer(folder, exe) {
  const k = `HKCU\\Software\\Classes\\CLSID\\${ID}`;
  await reg(k, '/ve', '/d', 'reWork');
  await reg(k, '/v', 'System.IsPinnedToNameSpaceTree', '/t', 'REG_DWORD', '/d', '1');
  await reg(k, '/v', 'SortOrderIndex', '/t', 'REG_DWORD', '/d', '66');
  await reg(k + '\\DefaultIcon', '/ve', '/d', `${exe},0`);
  await reg(k + '\\InProcServer32', '/ve', '/t', 'REG_EXPAND_SZ', '/d', '%systemroot%\\system32\\shell32.dll');
  await reg(k + '\\Instance', '/v', 'CLSID', '/d', '{0E5AAE11-A475-4c5b-AB00-C66DE400274E}');
  await reg(k + '\\Instance\\InitPropertyBag', '/v', 'Attributes', '/t', 'REG_DWORD', '/d', '17');
  await reg(k + '\\Instance\\InitPropertyBag', '/v', 'TargetFolderPath', '/d', folder);
  await reg(k + '\\ShellFolder', '/v', 'FolderValueFlags', '/t', 'REG_DWORD', '/d', '40');
  await reg(k + '\\ShellFolder', '/v', 'Attributes', '/t', 'REG_DWORD', '/d', '4034920525');
  await reg('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\HideDesktopIcons\\NewStartPanel', '/v', ID, '/t', 'REG_DWORD', '/d', '1');
  await reg(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Desktop\\NameSpace\\${ID}`, '/ve', '/d', 'reWork');
}
// Itens no menu do botão direito (o clássico, "Mostrar mais opções" no
// Windows 11), em arquivos e pastas. AppliesTo limita à pasta reWork.
// ParsingPath, não ItemPathDisplay: este vem traduzido ("C:\Usuários\...").
// O fundo da pasta (Directory\Background) ignora AppliesTo e esconde o item
// sempre; fica para a extensão nativa. A 0.3.2 registrou lá: apaga.
const MENU = [['AllFilesystemObjects', '%1']];
const del = (k) => new Promise(ok => execFile('reg', ['delete', k, '/f'], { windowsHide: true }, () => ok()));
async function addContextMenu(folder, exe) {
  for (const id of ['reWork.link', 'reWork.web']) await del(`HKCU\\Software\\Classes\\Directory\\Background\\shell\\${id}`);
  // A barra no fim separa "reWork" de "reWork Beta".
  const only = `System.ParsingPath:="${folder}" OR System.ParsingPath:~<"${folder}\\"`;
  for (const [where, arg] of MENU) for (const [id, label, flag] of [['reWork.link', 'Copiar link do reWork', '--link'], ['reWork.web', 'Abrir no reWork', '--web']]) {
    const k = `HKCU\\Software\\Classes\\${where}\\shell\\${id}`;
    await reg(k, '/v', 'MUIVerb', '/d', label);
    await reg(k, '/v', 'Icon', '/d', `${exe},0`);
    await reg(k, '/v', 'AppliesTo', '/d', only);
    await reg(k + '\\command', '/ve', '/d', `"${exe}" ${flag} "${arg}"`);
  }
}
module.exports = { pinToExplorer, addContextMenu };
