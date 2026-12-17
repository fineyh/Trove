import { defineConfig } from "vite";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(async () => ({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? { protocol: "ws", host, port: 1421 }
      : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
    // mobile.html in a desktop browser talks to the app's own server (ADR-069).
    proxy: Object.fromEntries(
      ["/api", "/m/", "/icons/", "/manifest.webmanifest"].map((p) => [p, "http://127.0.0.1:47632"]),
    ),
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    // safari14, not 13: the map engine (MapLibre) uses BigInt literals.
    // safari15 also on Windows: phones open mobile.html from there.
    target:
      process.env.TAURI_ENV_PLATFORM === "windows"
        ? ["chrome105", "safari15"]
        : "safari14",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        player: resolve(__dirname, "player.html"),
        mobile: resolve(__dirname, "mobile.html"),
      },
    },
  },
}));
