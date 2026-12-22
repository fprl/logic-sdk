import { defineMeta } from "blume";
import { existsSync } from "node:fs";

// The adapter and CLI pages arrive in a separate worktree. `diagrams` is for contributors: built, not in the navigation.
const pages = ["api", "adapters", "cli", "errors", "glossary"];

export const section = {
  title: "Reference",
  pages: pages.filter((slug) => existsSync(new URL(`${slug}.mdx`, import.meta.url))),
};

export default defineMeta(section);
