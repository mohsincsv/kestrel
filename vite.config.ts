import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { cpSync, createReadStream, existsSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

/**
 * Excalidraw fetches its fonts from `window.EXCALIDRAW_ASSET_PATH` (`/excalidraw/`), or from a CDN when that is unset.
 * Kestrel stays local: the build copies the package's fonts to `dist/web/excalidraw/fonts`, and dev serves them from it.
 */
function excalidrawFonts(): Plugin {
  const fonts = resolve("node_modules/@excalidraw/excalidraw/dist/prod/fonts");
  return {
    name: "kestrel-excalidraw-fonts",
    configureServer(server) {
      server.middlewares.use("/excalidraw/fonts", (req, res, next) => {
        const file = normalize(join(fonts, decodeURIComponent((req.url ?? "").split("?")[0])));
        if (!file.startsWith(fonts) || !existsSync(file) || !statSync(file).isFile()) return next();
        res.setHeader("Content-Type", file.endsWith(".woff2") ? "font/woff2" : "application/octet-stream");
        createReadStream(file).pipe(res);
      });
    },
    writeBundle(options) {
      if (options.dir) cpSync(fonts, join(options.dir, "excalidraw", "fonts"), { recursive: true });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), excalidrawFonts()],
  // @platejs/math pins its own KaTeX; one copy (the app's) serves the chat and the document canvas.
  resolve: { dedupe: ["katex"] },
  server: {
    host: "127.0.0.1",
    port: 5177,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:4177",
        changeOrigin: false,
      },
      "/collab": {
        target: "ws://127.0.0.1:4177",
        ws: true,
      },
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 4177,
  },
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
  },
});
