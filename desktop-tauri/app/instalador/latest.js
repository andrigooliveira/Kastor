// node latest.js <instalador.exe> <versão>  → latest.yml ao lado dele. É o que o app
// lê para se atualizar, no formato do electron-updater (o app antigo também lê).
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const [, , exe, versao] = process.argv, b = fs.readFileSync(exe), nome = path.basename(exe), sha = crypto.createHash('sha512').update(b).digest('base64');
fs.writeFileSync(path.join(path.dirname(exe), 'latest.yml'), `version: ${versao}\nfiles:\n  - url: ${nome}\n    sha512: ${sha}\n    size: ${b.length}\npath: ${nome}\nsha512: ${sha}\nreleaseDate: '${new Date().toISOString()}'\n`);
