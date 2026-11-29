import { defineConfig } from "drizzle-kit";
import { resultStorePaths } from "./src/paths";

export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: resultStorePaths().database },
});
