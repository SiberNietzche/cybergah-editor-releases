import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import pkg from "./package.json";
import android from "./src-tauri/tauri.android.conf.json";

// https://tauri.app/start/frontend/vite/
export default defineConfig({
  plugins: [react()],
  // The version shown in the About dialog (package.json; the phone app has its own).
  define: { __APP_VERSION__: JSON.stringify(process.env.TAURI_ENV_PLATFORM === "android" ? android.version : pkg.version) },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    target: "es2022",
    sourcemap: false,
  },
});
