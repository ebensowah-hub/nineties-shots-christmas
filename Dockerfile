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
# Render's default web-service HTTP port. Keep PORT, EXPOSE, and the Express
# listener aligned so the platform proxy targets the container's public port.
ENV PORT=10000

COPY package*.json ./
RUN npm ci --omit=dev

# Vite emits the browser app to dist; esbuild emits the API server separately.
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/server-dist ./server-dist
COPY --from=builder /app/firebase-applet-config.json ./firebase-applet-config.json

EXPOSE 10000
CMD ["node", "server-dist/server.cjs"]
