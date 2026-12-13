import { defineConfig } from "vitest/config";

// Checks are pure functions over recorded evidence: plain Node, no Workers
// runtime or browser needed (and no Cloudflare Vite plugin).
export default defineConfig({
  test: { include: ["test/unit/**/*.test.ts"] }
});
