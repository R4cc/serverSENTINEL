import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    clearMocks: false,
    exclude: [...configDefaults.exclude, "dist/**"]
  }
});
