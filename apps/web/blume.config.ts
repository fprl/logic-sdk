import { defineConfig } from "blume";
import { filesystem } from "blume/sources";

import { section as concepts } from "./docs/concepts/meta";
import { section as guides } from "./docs/guides/meta";
import { section as start } from "./docs/meta";
import { section as reference } from "./docs/reference/meta";

const local = (pkg: string, name: string) => ({
  name,
  variants: [400, 500, 600, 700].map((weight) => ({
    src: `../../node_modules/@fontsource/${pkg}/files/${pkg}-latin-${weight}-normal.woff2`,
    weight,
  })),
});

const sections = [
  { ...start, path: "/docs" },
  { ...concepts, path: "/docs/concepts" },
  { ...guides, path: "/docs/guides" },
  { ...reference, path: "/docs/reference" },
];

export default defineConfig({
  title: "Logic SDK",
  deployment: { site: "https://logic-sdk.dev" },
  description:
    "Write your logic first. Run it from anywhere. Typed functions with policies, transactions and events, run from APIs, AI tools, scripts or jobs.",
  // Social cards in the homepage's colors: a dark mark on light gray
  seo: {
    og: {
      palette: { accent: "#171717", background: "#fafafa", foreground: "#171717", muted: "#626262", border: "#e5e5e5" },
    },
  },
  theme: {
    mode: "system",
    // Local files from npm, so a build never fetches fonts from Google
    fonts: {
      body: local("geist-sans", "Geist"),
      display: local("geist-sans", "Geist"),
      mono: local("ibm-plex-mono", "IBM Plex Mono"),
    },
    accent: { light: "#0069e5", dark: "#5ba2ff" },
    background: { light: "#ffffff", dark: "#0a0a0a" },
  },
  content: {
    sources: [
      filesystem({
        root: ".",
        include: ["docs/**/*.{md,mdx}"],
        exclude: [
          "docs/04-testing.mdx",
          "docs/05-cli.mdx",
          "docs/concepts/feature-flags.mdx",
          "docs/integrations/**",
          "docs/adapters/**",
        ],
      }),
    ],
  },
  navigation: {
    actions: [
      { href: "/docs", label: "Docs" },
      { href: "https://github.com/fprl/logic-sdk/tree/main/examples", label: "Examples" },
      { href: "https://github.com/fprl/logic-sdk", label: "GitHub" },
    ],
    cta: { href: "/docs/quickstart", label: "Quickstart" },
    sidebar: sections.flatMap(({ pages, path, title }) =>
      pages.length
        ? [
            {
              label: title,
              items: pages.map((slug) => (slug === "index" ? path : `${path}/${slug}`)),
            },
          ]
        : [],
    ),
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
