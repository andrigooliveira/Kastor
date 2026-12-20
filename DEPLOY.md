# reWork — Deploy em Docker Swarm (via Portainer)

Guia completo pra subir o reWork num cluster Docker Swarm gerenciado pelo Portainer, com CI/CD automático pelo GitHub Actions e proxy reverso pra HTTPS.

> **Nota de nomenclatura:** a marca virou **reWork**, mas os identificadores internos da
> stack (serviço `kastor`, volume `kastor_data`, imagem `ghcr.io/<owner>/kastor`, banco
> `kastor`, env vars `KASTOR_*`) **continuam com o nome antigo** de propósito — renomeá-los
> exige migração coordenada de stack + volume + banco, sem ganho funcional. O que é
> voltado ao usuário (domínio, e-mails, interface) usa reWork.

**Arquitetura resumida:**

```
┌─────────────────────────────────────────────────────────────┐
│   GitHub (repo privado)                                     │
│   └─ push na main → GitHub Actions → build Dockerfile       │
│                                     ↓ publica imagem        │
└──────────────────────────────────────┼──────────────────────┘
                                       ↓
                              ghcr.io/<owner>/kastor:latest
                                       ↓
┌──────────────────────────────────────┼──────────────────────┐
│   VPS + Docker Swarm + Portainer     ↓                      │
│   ┌────────────────────────────────────────────────────┐   │
│   │  Nginx Proxy Manager (443)  ─→  kastor:3000        │   │
│   │  (HTTPS + Let's Encrypt)                           │   │
│   └────────────────────────────────────────────────────┘   │
│   Serviço "kastor" (replicas=1, node manager)              │
│   Volume: kastor_data (uploads + auth.enc)                  │
│   Banco: PostgreSQL externo (managed ou container)          │
└─────────────────────────────────────────────────────────────┘
```

---

## Pré-requisitos

- VPS com **Docker Swarm ativo** (`docker swarm init` já rodado) e **Portainer** apontando pra ele.
- **Nginx Proxy Manager** (ou Traefik) já rodando no cluster.
- **PostgreSQL** acessível — pode ser managed (Neon, Supabase, RDS, Railway, Render) ou um container próprio na mesma VPS. Basta ter a `DATABASE_URL`.
- Domínio/subdomínio apontando pra IP da VPS (ex.: `rework.seudominio.com.br`).
- Conta GitHub (o repo pode ser privado).

---

## Passo 1 — Preparar o repositório

1. Cria um repo privado no GitHub chamado `kastor` (ou nome à sua escolha).
2. No projeto local:
   ```bash
   git init
   git add -A
   git commit -m "Setup inicial"
   git branch -M main
   git remote add origin https://github.com/SEU-USUARIO/kastor.git
   git push -u origin main
   ```
3. **Verifica no GitHub**: `.env` e `data/` **NÃO** aparecem no repo (o `.gitignore` bloqueia — confere na aba code do GitHub que essas pastas/arquivos estão ausentes).

---

## Passo 2 — Deixar o pipeline rodar

Assim que você deu push, o GitHub Actions dispara automaticamente:

1. Vai em `github.com/SEU-USUARIO/kastor/actions`
2. O workflow **"Build and Push to GHCR"** deve estar rodando (ou já concluído)
3. Aguarde ficar verde (~2-3 min no primeiro run)
4. Em `github.com/SEU-USUARIO?tab=packages` deve aparecer o pacote `kastor` (imagem publicada)

**Torna o pacote público OU dá acesso ao Swarm:**

- **Opção A (simples)**: pacote público — na página do pacote → **Package settings** → **Change visibility** → **Public**. Assim o Swarm baixa sem autenticação.
- **Opção B (privado)**: precisa criar um Personal Access Token (Settings → Developer settings → PAT → Fine-grained com escopo `read:packages`) e configurar `docker login ghcr.io` no nó Swarm. Mais seguro, mais chato.

Recomendo **Opção A** enquanto o app não é sensível — mesmo público, ninguém sabe da URL sem seu domínio.

---

## Passo 3 — Google Cloud (se for usar Google Calendar)

O redirect URI precisa incluir seu domínio de produção:

1. [console.cloud.google.com](https://console.cloud.google.com) → seu projeto → APIs & Services → Credentials
2. Abre o OAuth Client ID
3. Em **Authorized redirect URIs**, adiciona (não remove os anteriores):
   ```
   https://rework.seudominio.com.br/api/google/callback
   ```
4. Salva.

Em modo **Testing**? Adiciona todos os emails da equipe em **Test users** no OAuth consent screen.

---

## Passo 4 — Portainer: subir a Stack

1. Portainer → **Stacks** → **Add stack**
2. **Name**: `kastor`
3. **Build method**: **Repository**
4. **Repository URL**: `https://github.com/SEU-USUARIO/kastor.git`
5. **Repository reference**: `refs/heads/main`
6. Se repo privado: Authentication com username + PAT
7. **Compose path**: `docker-compose.yml`
8. **Environment variables** (Advanced mode facilita colar em bloco):
   ```env
   HOST_PORT=8080
   PUBLIC_URL=https://rework.seudominio.com.br
   GITHUB_REPOSITORY_OWNER=seu-usuario-github

   # OBRIGATÓRIO — connection string do Postgres.
   # Managed (Neon/Supabase/RDS/Railway/Render): geralmente exige ?sslmode=require
   DATABASE_URL=postgres://kastor:s3nh4@db.exemplo.com:5432/kastor?sslmode=require

   # OBRIGATÓRIO — credenciais decompostas pro sidecar de backup diário
   # (repetem o que está na DATABASE_URL; a imagem não parseia URL inteira).
   DB_HOST=db.exemplo.com
   DB_NAME=kastor
   DB_USER=kastor
   DB_PASSWORD=s3nh4

   # Gera com: openssl rand -hex 32
   FLUXO_SECRET=cole-aqui-64-chars-hex

   KASTOR_SESSION_DAYS=30

   # Google Calendar (opcional)
   GOOGLE_CLIENT_ID=xxx.apps.googleusercontent.com
   GOOGLE_CLIENT_SECRET=xxx
   GOOGLE_REDIRECT_URI=https://rework.seudominio.com.br/api/google/callback

   # SMTP (opcional)
   SMTP_HOST=smtp.exemplo.com
   SMTP_PORT=587
   SMTP_USER=noreply@seudominio.com.br
   SMTP_PASS=senha-do-smtp
   SMTP_SECURE=false
   SMTP_FROM=reWork <noreply@seudominio.com.br>
   ```

   > ⚠️ `GITHUB_REPOSITORY_OWNER` deve ser exatamente o dono do repo no GitHub (usuário ou organização). É o que preenche `ghcr.io/${GITHUB_REPOSITORY_OWNER}/kastor:latest` no compose. **Tudo em lowercase** — o GHCR não aceita maiúsculas.

9. **Deploy the stack**.
10. Aguarda ~30s. Em **Containers**, o `kastor.1.xxx` deve aparecer com status `running` e health `healthy`.

---

## Passo 5 — Nginx Proxy Manager

1. Abre o NPM (normalmente porta 81 da VPS)
2. **Hosts → Proxy Hosts → Add Proxy Host**
3. **Domain Names**: `rework.seudominio.com.br`
4. **Scheme**: `http`
5. **Forward Hostname / IP**: `kastor` (nome do serviço no Swarm) OU o IP interno da VPS
6. **Forward Port**: `3000` (se usar nome) ou `8080` (se usar IP)
7. Marca **Block Common Exploits** e **Websockets Support**
8. Aba **SSL** → **Request a new SSL certificate** com Let's Encrypt → marca **Force SSL**
9. Save

**Networks compartilhadas**: se NPM está em outra Stack, o hostname `kastor` só resolve se ambos estiverem numa network `attachable`. Alternativa: usar IP interno da VPS + porta.

---

## Passo 6 — Restaurar dados (se está migrando de outro ambiente)

Com o serviço rodando:

1. Empurra o backup pra VPS:
   ```bash
   scp -r ~/rework-backup-XXXX usuario@vps:/tmp/
   ```
2. Para o serviço (Swarm exige stop pra escrever no volume):
   ```bash
   docker service scale kastor_kastor=0
   ```
3. Localiza o volume:
   ```bash
   docker volume inspect kastor_kastor_data
   # anota o "Mountpoint"
   ```
4. Copia os dados:
   ```bash
   sudo cp -r /tmp/rework-backup-XXXX/. /var/lib/docker/volumes/kastor_kastor_data/_data/
   ```
5. Sobe de novo:
   ```bash
   docker service scale kastor_kastor=1
   ```

---

## Passo 7 — Verificação

1. Abre `https://rework.seudominio.com.br` — tela de login.
2. Loga como admin.
3. Confere:
   - Dashboard carrega dados
   - Agenda funciona
   - `/profile` → conectar Google Calendar → redirecionamento OK

---

## Fluxo de atualização (deploy contínuo)

1. `git push` na main
2. GitHub Actions builda + publica nova imagem em ~1-2 min
3. Portainer → Stack **kastor** → **Update the stack** → marca **Re-pull image and redeploy**
4. Swarm faz update com `start-first` (sobe o novo antes de derrubar o velho — Postgres externo aguenta ambos conectados)
5. Downtime próximo de zero (novo container passa healthcheck antes do velho cair)

Pra **rollback** rápido:
- Portainer → Stack → clica no serviço `kastor_kastor` → **Rollback the service** (Swarm mantém a imagem anterior automaticamente)

---

## Backup automático

Duas coisas pra fazer backup: o **banco** (crítico) e o **volume de uploads**.

### Banco de dados (Postgres) — prioridade #1

Automatizado pelo sidecar `postgres-backup` no `docker-compose.yml` (imagem `prodrigestivill/postgres-backup-local:16`). Roda **todo dia à 00:00** (America/Sao_Paulo) e mantém política clássica: **7 diários + 4 semanais + 6 mensais**. Dumps ficam no volume nomeado `kastor_backups` no nó manager.

**Configuração** — o sidecar precisa das credenciais **decompostas** (não aceita `DATABASE_URL` inteira). Adicione na aba **Environment variables** do Portainer, além das que a app usa:

| Var | Valor |
|---|---|
| `DB_HOST` | host do Postgres (ex.: `postgres.internal` ou `db.xxx.neon.tech`) |
| `DB_NAME` | nome do database (ex.: `kastor`) |
| `DB_USER` | usuário |
| `DB_PASSWORD` | senha |
| `DB_EXTRA_OPTS` | opcional — default é `-Z9 --schema=public --blobs`. Se o provedor exige SSL, geralmente não precisa mexer (o sidecar herda de `PGSSLMODE` se setado). |

Se o Postgres é **managed** (Neon, Supabase, RDS, Railway, Render), o provedor já faz backup próprio — mantenha esse sidecar mesmo assim como **redundância local** (barato, sem dependência externa, restore imediato).

**Verificar que rodou**:
```bash
docker run --rm -v kastor_kastor_backups:/backups alpine ls -lh /backups/daily
```

**Restore** (do backup mais recente):
```bash
# Listar dumps
docker run --rm -v kastor_kastor_backups:/backups alpine ls /backups/daily

# Restaurar (o arquivo é .sql.gz)
docker run --rm -v kastor_kastor_backups:/backups alpine \
  sh -c "gunzip -c /backups/daily/<arquivo>.sql.gz" | psql "$DATABASE_URL"
```

⚠️ **Backup local não é backup de verdade contra desastre** (fogo, roubo, deleção acidental do volume). Depois, plugar um `rclone` no cron do host empurrando `kastor_backups` pra Google Drive/S3 fecha o buraco.

### reWork Arquivos

Módulo desligado por padrão. O conteúdo fica no servidor e cada arquivo é copiado para fora dele logo que chega, se houver um destino de cópia.

**Jeito simples, sem mexer no servidor:** no console, abra Organizações › a organização › reWork Arquivos › Ligar. Os arquivos ficam no volume `kastor_data`, junto com os anexos, e a tela mostra o espaço livre. Sem destino de cópia, ela pede uma confirmação.

**Com disco separado ou cópia de segurança**, configure antes pelo ambiente:

1. **Pasta:** crie `/srv/rework-arquivos` num disco ou partição separada do sistema, descomente a linha do volume no `docker-compose.yml` e defina `FILES_DIR=/app/files`. O envio é recusado quando sobram menos de 20 GB no disco (`FILES_MIN_FREE_GB`).
2. **Cópia fora do servidor**, uma das duas:
   - Backblaze B2: crie um bucket **privado** e uma chave restrita a ele. Defina `FILES_BACKUP=s3`, `FILES_S3_ENDPOINT` (com `https://`), `FILES_S3_REGION`, `FILES_S3_BUCKET`, `FILES_S3_KEY_ID` e `FILES_S3_SECRET`.
   - NAS ou outro servidor montado na máquina: `FILES_BACKUP=dir` e `FILES_BACKUP_DIR`.
   - Sem cópia por enquanto: `FILES_BACKUP=off`. Arquivo apagado ou corrompido **não tem volta**, e RAID não cobre isso. Ao trocar para `s3` ou `dir`, tudo o que já foi enviado é copiado sozinho.
3. **Teste a cópia** (se houver) dentro do container: `node scripts/files.js test-backup`.
4. **Ligue** pelo console ou com `FILES_ORGS=<id da organização>`. Ligada por `FILES_ORGS`, com `FILES_BACKUP` vazio, o envio continua recusado.

Miniaturas de vídeo usam o `ffmpeg` e as de Word, Excel e PowerPoint usam o LibreOffice. Os dois já vêm na imagem Docker; fora dela, instale-os ou aponte `FFMPEG_PATH` e `FFPROBE_PATH`. Sem eles, a tela mostra o ícone do tipo.

Pastas podem ser abertas por link em `/shared/<código>`, sem login. Se houver um proxy na frente, essa página e `/api/share/` precisam estar liberadas.

O servidor relê cada arquivo uma vez por semana, aos poucos, e compara com o original. Com cópia configurada, conserta sozinho; sem cópia, o cartão do reWork Arquivos no console lista o que precisa ser enviado de novo.

Manutenção, também dentro do container:

| Comando | O que faz |
|---|---|
| `node scripts/files.js status` | Quanto há guardado e o que falta copiar |
| `node scripts/files.js drill 20` | Baixa 20 arquivos da cópia e confere, sem mexer nos originais |
| `node scripts/files.js verify` | Relê tudo do disco e aponta o que sumiu ou corrompeu |
| `node scripts/files.js verify --restore` | Idem, e conserta pela cópia |

⚠️ O backup do banco também precisa sair do servidor: ele guarda a lista dos arquivos. Hoje os dumps ficam só no volume `kastor_backups`, na mesma máquina.

### Uploads e auth.enc (volume Docker)

```bash
# Diário às 3:15AM — mantém 30 dias
15 3 * * * docker run --rm \
  -v kastor_kastor_data:/data \
  -v /home/backup/rework:/backup \
  alpine tar czf /backup/rework-uploads-$(date +\%F).tar.gz -C /data . && \
  find /home/backup/rework -name "rework-uploads-*.tar.gz" -mtime +30 -delete
```

Depois copia `/home/backup/rework/` pra fora da VPS (Google Drive, S3, rsync pra outro servidor).

---

## Troubleshooting

| Sintoma | Causa | Fix |
|---|---|---|
| Container reinicia em loop | `FLUXO_SECRET` inválido | Confere que é hex de 64 chars sem espaços |
| Login falha logo após criar | Cookie `secure` bloqueado | Confere que proxy envia `X-Forwarded-Proto: https` (já cuidado por `trust proxy` no server) |
| Google Calendar não conecta | Redirect URI mismatch | Compara literal entre Portainer e Google Cloud (case-sensitive, sem barra final) |
| Sync do Google não pega eventos | syncToken expirou (30d inativo) | Clica "Sincronizar agora" no perfil — fallback pra full sync roda automático |
| Reset de senha por email não chega | SMTP não configurado | Testa em `/profile` → "Enviar teste" |
| Imagem não faz pull no Swarm | Pacote GHCR privado | Torna público (Package settings → Visibility → Public) OU `docker login ghcr.io` no nó manager |
| `Error: docker.errors: manifest not found` | `GITHUB_REPOSITORY_OWNER` errado ou pacote não existe ainda | Confere que o workflow rodou verde e que o owner é lowercase |
| Serviço fica em `pending` no Swarm | Nenhum nó atende à `placement.constraints: node.role == manager` | Confirma `docker node ls` — precisa de um manager. Em cluster single-node, o próprio nó é manager. |
| `ECONNREFUSED` no boot | `DATABASE_URL` errada ou Postgres inacessível da VPS | Testa `psql "$DATABASE_URL"` no nó manager. Se for managed, libera IP da VPS na allowlist do provedor. |
| `password authentication failed` | Credenciais na `DATABASE_URL` erradas | Confere user/senha no provedor. Copia a URL de novo (às vezes tem caractere especial que precisa de URL-encode). |
| `no pg_hba.conf entry for host` | Postgres self-hosted não aceita a origem | Adiciona regra em `pg_hba.conf` autorizando o IP/subnet da VPS |
| `sslmode not supported` | Provedor exige SSL mas a URL não pediu | Adiciona `?sslmode=require` no final da `DATABASE_URL` |

---

## Escalar horizontalmente (roadmap futuro)

Com Postgres externo o app é stateless quanto ao banco — várias réplicas podem escrever ao mesmo tempo sem conflito. Os limites que ainda amarram a `replicas: 1`:

1. **Uploads no volume local** — arquivos vivem no filesystem do nó fixado. Réplicas em outros nós não veem. Fix: mover pra S3/MinIO ou pra coluna `bytea` no próprio Postgres.
2. **Sessões em memória** — cada réplica tem seu Map de sessões. Login numa réplica não é reconhecido em outra. Fix: mover pra Redis.

Depois desses dois, é subir `replicas: 2+` no compose e configurar o NPM/Traefik pra balancear entre elas.

Esse trabalho é moderado (dias, não semanas). Sugestão: só encarar quando o app tiver 100+ usuários simultâneos ou SLA de disponibilidade formal.
