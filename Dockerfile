FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src
RUN apk add --no-cache curl unzip \
  && npm install -g esbuild \
  && esbuild src/index.ts --bundle --platform=node --format=esm --target=node22 --outfile=dist/index.js

FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache ffmpeg tzdata
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/dist ./dist

ENV HOST=0.0.0.0 \
    PORT=8787 \
    RECORDINGS_DIR=/recordings \
    DEFAULT_DURATION_MINUTES=120

VOLUME ["/recordings"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health || exit 1

CMD ["node", "dist/index.js"]
