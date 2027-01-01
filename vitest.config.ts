import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/src/**/*.test.ts", "apps/**/{src,tests}/**/*.test.ts", "live/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/.next/**"],
    environment: "node",
    passWithNoTests: false,
    // One that is only late would go on inside the next test.
    hookTimeout: 30_000,
  },
});
