import { query } from "../logic";

// Validated at import, like an app's env.ts: the CLI loads the app's env files before importing it.
const url = process.env.ORDERS_API_URL;
if (!url) throw new Error("ORDERS_API_URL is not set");

/** What the env said when the app loaded, in meta so show prints it */
export const settings = query({
  meta: { url, region: process.env.REGION ?? null, mode: process.env.MODE ?? null },
  handler: async () => null,
});
