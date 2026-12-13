# DSlite en UN proceso: la API (puerto $PORT, default 3000) sirve
# además el front compilado desde web/dist (ver src/app.js).
# Vale para Render, Fly.io, Cloud Run, Railway o cualquier host Docker.

# ── Build del front ────────────────────────────────────────────────────────
FROM node:24-alpine AS web-build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ── Runtime: solo la API + el dist ya compilado ────────────────────────────
FROM node:24-alpine AS runtime
# Sin PORT fijo: el código usa 3000 por defecto y los hosts que inyectan
# PORT (HF Spaces: 7860, Render, Cloud Run) pisan ese default.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    DATABASE_PATH=data/app.db
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src/ ./src/
COPY scripts/ ./scripts/
COPY --from=web-build /app/web/dist ./web/dist

# SQLite escribe en data/: directorio propiedad del usuario node.
RUN mkdir -p data && chown -R node:node /app
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-3000}/health || exit 1

CMD ["node", "src/server.js"]
