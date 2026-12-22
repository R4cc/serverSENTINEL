import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Preserve mock history behavior from Vitest 4.
    clearMocks: false,
    // Compiled tests left behind by an older build are stale copies, not part of the suite.
    exclude: [...configDefaults.exclude, "dist/**"]
  }
});
