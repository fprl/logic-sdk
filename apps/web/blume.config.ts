import { defineConfig } from "blume";
import { filesystem } from "blume/sources";
import { section as concepts } from "./docs/concepts/meta";
import { section as guides } from "./docs/guides/meta";
import { section as start } from "./docs/meta";
import { section as reference } from "./docs/reference/meta";

const sections = [
  { ...start, path: "/docs" },
  { ...concepts, path: "/docs/concepts" },
  { ...guides, path: "/docs/guides" },
  { ...reference, path: "/docs/reference" },
];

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
    sources: [filesystem({
      root: ".",
      include: ["docs/**/*.{md,mdx}"],
      exclude: [
        "docs/04-testing.mdx",
        "docs/05-cli.mdx",
        "docs/concepts/feature-flags.mdx",
        "docs/integrations/**",
        "docs/adapters/**",
      ],
    })],
  },
  navigation: {
    sidebar: sections.flatMap(({ pages, path, title }) => pages?.length ? [{
      label: title,
      items: pages.map((slug) => slug === "index" ? path : `${path}/${slug}`),
    }] : []),
  },
  redirects: [
    { from: "/docs/testing", to: "/docs/guides/testing" },
    { from: "/docs/cli", to: "/docs/reference/cli" },
    { from: "/docs/integrations/ai", to: "/docs/guides/ai" },
    { from: "/docs/integrations/orpc", to: "/docs/guides/orpc" },
    { from: "/docs/integrations/fetch", to: "/docs/guides/http" },
    { from: "/docs/integrations/frameworks", to: "/docs/guides/frameworks" },
    { from: "/docs/adapters/drizzle", to: "/docs/reference/adapters" },
    { from: "/docs/adapters/sqlite", to: "/docs/reference/adapters" },
    { from: "/docs/adapters/other-orms", to: "/docs/reference/adapters" },
    { from: "/docs/adapters/cloudflare", to: "/docs/guides/cloudflare" },
    { from: "/docs/concepts/feature-flags", to: "/docs/concepts/config" },
  ],
});
