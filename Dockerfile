# Multi-stage build: Vite static build -> Go binary -> distroless runtime.
# The final image contains exactly one executable.

# --- Stage 1: frontend -------------------------------------------------------
FROM node:22-alpine AS web
WORKDIR /app/web
RUN npm install -g pnpm@11
COPY apps/web/package.json apps/web/pnpm-lock.yaml apps/web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY apps/web/ ./
RUN pnpm build

# --- Stage 2: backend --------------------------------------------------------
FROM golang:1.26-alpine AS server
WORKDIR /app
COPY apps/server/go.mod apps/server/go.sum ./
RUN go mod download
COPY apps/server/ ./
COPY --from=web /app/web/dist ./internal/webui/dist
RUN CGO_ENABLED=0 go build -ldflags="-s -w" -o /file-send-local ./cmd/server

# --- Stage 3: runtime --------------------------------------------------------
FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=server /file-send-local /file-send-local
EXPOSE 8080
ENTRYPOINT ["/file-send-local"]
