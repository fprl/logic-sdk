import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The Workers tests' own database, beside DATABASE_URL's. test/worker/setup.ts makes it fresh each run.
const workersDatabaseUrl = process.env.DATABASE_URL && databaseNamed(process.env.DATABASE_URL, "shop_workers_test");

function databaseNamed(url: string, name: string) {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

export default defineConfig({
  test: {
    testTimeout: 30_000,
    // Here, not in the workers project: there `postgres` resolves to its Workers build
    globalSetup: workersDatabaseUrl ? ["./test/worker/setup.ts"] : [],
    projects: [
      // The shop's rules, on PGlite in-process
      { test: { name: "node", include: ["test/*.test.ts"] } },
      // The Workers host inside workerd, with the real wrangler config, on real Postgres (test/worker/setup.ts).
      // Without DATABASE_URL it doesn't run: `bun run test:pg`.
      ...(workersDatabaseUrl
        ? [
            {
              plugins: [
                cloudflareTest({
                  wrangler: { configPath: "./wrangler.jsonc" },
                  miniflare: { hyperdrives: { HYPERDRIVE: workersDatabaseUrl } },
                }),
              ],
              test: { name: "workers", include: ["test/worker/*.test.ts"] },
            },
          ]
        : []),
    ],
  },
});
