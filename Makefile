# file-send-local — build orchestration. Plain Make + the native toolchains.

.PHONY: all web server build run test lint dev-api dev-web clean ensure-dist

all: build

# Build the frontend and refresh the copy that gets embedded into the binary.
web:
	cd web && pnpm install && pnpm build
	rm -rf internal/webui/dist
	cp -r web/dist internal/webui/dist

ensure-dist:
	@test -d internal/webui/dist || { mkdir -p internal/webui/dist; \
		echo '<!doctype html><title>file-send-local</title><p>Frontend not built. Run: make web</p>' \
		> internal/webui/dist/index.html; }

server: ensure-dist
	go build -o bin/file-send-local ./cmd/server

build: web
	$(MAKE) server

run: build
	./bin/file-send-local

test: ensure-dist
	go vet ./...
	go test -race ./...
	cd web && pnpm install && pnpm test

lint:
	cd web && pnpm install && pnpm lint

# Local development: run both, the Vite dev server proxies /api to :8080.
dev-api: ensure-dist
	go run ./cmd/server

dev-web:
	cd web && pnpm dev

clean:
	rm -rf bin web/dist internal/webui/dist
