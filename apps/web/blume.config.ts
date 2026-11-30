import { defineConfig } from "blume";
import { filesystem } from "blume/sources";

export default defineConfig({
  title: "Logic SDK",
  description:
    "Queries, mutations, actions and events for TypeScript apps. Transactions across modules, side effects after commit, and tests without mocks.",
  theme: {
    mode: "system",
    fonts: { body: "geist", display: "geist" },
    accent: { light: "#0069e5", dark: "#5ba2ff" },
    background: { light: "#ffffff", dark: "#0a0a0a" },
  },
  content: {
    // docs/ → /docs/*. The homepage is pages/index.astro.
    sources: [filesystem({ include: ["docs/**/*.{md,mdx}"], root: "." })],
  },
});
