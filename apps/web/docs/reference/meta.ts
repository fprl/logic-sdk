import { existsSync } from "node:fs";
import { defineMeta } from "blume";

// The adapter and CLI pages arrive in a separate worktree.
const pages = ["api", "adapters", "cli", "errors", "glossary", "diagrams"];

export const section = {
  title: "Reference",
  pages: pages.filter((slug) => existsSync(new URL(`${slug}.mdx`, import.meta.url))),
};

export default defineMeta(section);
