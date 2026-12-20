# ────────────────────────────────────────────────────────────────
# Kastor — Dockerfile de produção
#
# Multi-stage não faz sentido aqui: não temos passo de build (JS/CSS
# são servidos direto de public/). Uma stage single-purpose enxuta.
#
# Base: Node 18+ (banco é PostgreSQL externo — driver `pg`).
# Uso 22-alpine pra imagem pequena (~180MB) e consistência entre ambientes.
# ────────────────────────────────────────────────────────────────
FROM node:22-alpine

# BUILD_SHA vem do CI (Actions passa --build-arg BUILD_SHA=${{ github.sha }}).
# Alimenta o build-prod.js (que reescreve os cache-busters do index.html e o
# SW_VERSION do sw.js) e vira ENV do runtime (server expõe em /api/health, o
# cliente checa periodicamente pra oferecer reload em versão nova).
# No Render não há CI: ele passa o commit em RENDER_GIT_COMMIT. Sem nenhum
# dos dois, o build-prod usa dev-<hora do build> (muda a cada deploy).
ARG BUILD_SHA=
ARG RENDER_GIT_COMMIT=
ENV BUILD_SHA=${BUILD_SHA:-$RENDER_GIT_COMMIT}

# Alpine não vem com o /home/node populado; roda como root simplifica volumes
# de dados (uploads/auth.enc mount) sem se preocupar com uid/gid.
WORKDIR /app

# LibreOffice pra conversão PPTX/DOCX/XLSX → PDF (headless).
# É pesado (~250MB extra na imagem), mas é a ÚNICA forma de ter fidelidade
# 100% no viewer sem depender do usuário instalar nada. Fica embutido no
# container — do ponto de vista do produto, é interno.
# ffmpeg tira a miniatura e os quadros dos vídeos do reWork Arquivos.
# ttf-dejavu evita substituição estranha de fontes que faltam no arquivo.
RUN apk add --no-cache \
      libreoffice \
      ffmpeg \
      ttf-dejavu ttf-liberation ttf-freefont \
      font-noto-cjk
ENV SOFFICE_PATH=/usr/bin/soffice

# Copia manifests primeiro pra Docker cachear a camada de dependências —
# só reinstala quando package*.json muda de verdade.
COPY package*.json ./

# --omit=dev pula devDependencies (não temos, mas vale o hábito).
# --no-audit e --no-fund reduzem noise no log de build.
# fetch-retries: o registry às vezes derruba a conexão no meio (ECONNRESET);
# em vez de falhar o build, o npm tenta de novo com espera crescente.
RUN npm config set fetch-retries 5 \
 && npm config set fetch-retry-mintimeout 20000 \
 && npm config set fetch-retry-maxtimeout 120000 \
 && npm install --omit=dev --no-audit --no-fund

# Copia o resto do projeto. .dockerignore filtra o que NÃO deve entrar
# (node_modules local, .env, data/, .git, etc — ver .dockerignore).
COPY . .

# Build do bundle do editor (Kastor Docs / Tiptap) — precisa vir ANTES do
# minify porque gera public/vendor/writer.bundle.js. É o único bundle que
# temos: o resto (app.js) é single-file legado que só passa por minify.
RUN node scripts/build-writer.js
# Mesmo esquema pro reWork Presentations (Yjs + editor de slides).
RUN node scripts/build-slides.js

# Minifica app.js e style.css IN-PLACE via esbuild (source original
# permanece no git, só a imagem Docker fica com o minified). Em conjunto
# com o middleware compression() no server, o app.js sai de 1.1MB → ~180KB
# gzipped e o style.css de 434KB → ~55KB gzipped no wire.
RUN node build-prod.js

# Diretório de dados persistidos. Docker Compose monta um volume nomeado
# aqui pra uploads dos usuários e auth.enc sobreviverem a `docker compose down`.
# O banco de dados fica em Postgres EXTERNO (ver DATABASE_URL).
RUN mkdir -p /app/data && chmod 755 /app/data

# Porta interna do container. O host mapeia pra outra porta via compose
# (default 8080 pra não bater com Chatwoot). Não é a porta pública!
EXPOSE 3000

# Healthcheck simples: TCP na porta 3000. HTTP GET / falha (redireciona sem
# auth), então TCP é mais barato e serve pra Portainer marcar unhealthy quando
# o processo morre.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "require('net').createConnection(3000).on('connect', () => process.exit(0)).on('error', () => process.exit(1))"

CMD ["node", "server.js"]
