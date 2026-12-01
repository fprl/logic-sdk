import { existsSync } from "node:fs";
import { defineMeta } from "blume";

// The guides arrive in a separate worktree.
const pages = ["testing", "frameworks", "ai", "orpc", "http", "callbacks", "node", "cloudflare"];

export const section = {
  title: "Guides",
  pages: pages.filter((slug) => existsSync(new URL(`${slug}.mdx`, import.meta.url))),
};

export default defineMeta(section);
