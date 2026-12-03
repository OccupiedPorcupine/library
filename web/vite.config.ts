import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** Lists every built file under /assets/ so the service worker can store the whole app, including the lazily loaded reader code, for offline use (#13). */
const assetList = (): Plugin => ({
  name: "asset-list",
  generateBundle(_, bundle) {
    const files = Object.keys(bundle).filter((f) => f.startsWith("assets/")).map((f) => `/${f}`);
    this.emitFile({ type: "asset", fileName: "asset-manifest.json", source: JSON.stringify(files) });
  },
});

export default defineConfig({
  plugins: [react(), assetList()],
  server: {
    port: 5173,
    proxy: { "/api": "http://localhost:8080" },
  },
  build: { target: "es2022", cssCodeSplit: true },
});
