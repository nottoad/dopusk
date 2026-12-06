import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const origin = "http://127.0.0.1:4173";

export default defineConfig({
  testDir: ".",
  outputDir: join(tmpdir(), "dopusk-layout-check"),
  timeout: 25_000,
  fullyParallel: true,
  workers: 2,
  reporter: "line",
  use: { baseURL: origin, browserName: "chromium", locale: "en-US" },
  webServer: {
    command: "bun run preview --mode demo --host 127.0.0.1 --port 4173 --strictPort",
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    url: `${origin}/demo/`,
    timeout: 15_000,
  },
});
