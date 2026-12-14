import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "vitest-environment-happy-dom-native-fetch": fileURLToPath(
        new URL("./test/happy-dom-native-fetch.ts", import.meta.url),
      ),
    },
  },
  test: {
    environment: "happy-dom",
    setupFiles: ["./test/setup.ts"],
    exclude: [...configDefaults.exclude, "layout-check/**"],
    maxWorkers: Math.min(2, availableParallelism()),
  },
});
