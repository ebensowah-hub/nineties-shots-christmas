FROM node:22-slim AS builder

WORKDIR /app

# Install build dependencies and compile both the Vite frontend and Express backend.
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# Production runtime image.
FROM node:22-slim AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY package*.json ./
RUN npm ci --omit=dev

# Vite emits the browser app to dist; esbuild emits the API server separately.
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server-dist ./server-dist
COPY --from=builder /app/firebase-applet-config.json ./firebase-applet-config.json

EXPOSE 8080
CMD ["node", "server-dist/server.cjs"]
