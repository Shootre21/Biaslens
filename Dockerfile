# ---- Build stage ----
FROM node:22-alpine AS builder
RUN apk add --no-cache openssl libc6-compat
WORKDIR /app

# Install dependencies (postinstall runs `prisma generate`, so schema must be present)
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci

# Build the app (next build + copies static/public into .next/standalone)
COPY . .
RUN npm run build

# Create the SQLite database with the schema applied, baked into the image
RUN mkdir -p /app/db && DATABASE_URL="file:/app/db/custom.db" npx prisma db push --skip-generate

# ---- Runtime stage ----
FROM node:22-alpine AS runner
RUN apk add --no-cache openssl
WORKDIR /app

ENV NODE_ENV=production
ENV DATABASE_URL="file:/app/db/custom.db"
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY --from=builder --chown=node:node /app/db ./db

USER node
EXPOSE 3000
CMD ["node", "server.js"]
