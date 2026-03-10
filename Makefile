# file-send-local — build orchestration. Plain Make + the native toolchains.

.PHONY: all web server build run test lint dev-api dev-web clean ensure-dist

all: build

# Build the frontend and refresh the copy that gets embedded into the binary.
web:
	cd apps/web && pnpm install && pnpm build
	rm -rf apps/server/internal/webui/dist
	cp -r apps/web/dist apps/server/internal/webui/dist

ensure-dist:
	@test -d apps/server/internal/webui/dist || { mkdir -p apps/server/internal/webui/dist; \
		echo '<!doctype html><title>file-send-local</title><p>Frontend not built. Run: make web</p>' \
		> apps/server/internal/webui/dist/index.html; }

server: ensure-dist
	cd apps/server && go build -o ../../bin/file-send-local ./cmd/server

build: web
	$(MAKE) server

run: build
	./bin/file-send-local

test: ensure-dist
	cd apps/server && go vet ./...
	cd apps/server && go test -race ./...
	cd apps/web && pnpm install && pnpm test

lint:
	cd apps/web && pnpm install && pnpm lint

# Local development: run both, the Vite dev server proxies /api to :8080.
dev-api: ensure-dist
	cd apps/server && go run ./cmd/server

dev-web:
	cd apps/web && pnpm dev

clean:
	rm -rf bin apps/web/dist apps/server/internal/webui/dist
