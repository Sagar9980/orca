import { defineConfig } from "drizzle-kit";

// Only generates migrations (`pnpm db:generate`); each install runs them on its own file when the app opens.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema.ts",
  out: "./drizzle",
});
