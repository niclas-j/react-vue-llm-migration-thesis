import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: [
      "shared/**/*.test.ts",
      "migration/**/*.test.ts",
      "portierung/**/*.test.ts",
      "synthese/**/*.test.ts",
    ],
  },
});
