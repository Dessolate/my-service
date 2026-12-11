import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/mcp": "http://localhost:3080",
      "/health": "http://localhost:3080",
      "/auth": "http://localhost:3080",
      "/.well-known": "http://localhost:3080",
    },
  },
});
