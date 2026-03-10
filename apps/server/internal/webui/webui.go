// Package webui embeds the built frontend (a Vite static build). The build
// pipeline copies apps/web/dist into dist/ before compiling the server, so the
// final binary is fully self-contained.
package webui

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var dist embed.FS

// FS returns the frontend files rooted at the build directory.
func FS() fs.FS {
	sub, err := fs.Sub(dist, "dist")
	if err != nil {
		panic(err)
	}
	return sub
}
