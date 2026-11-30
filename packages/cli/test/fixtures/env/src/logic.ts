import { init } from "logic-sdk";

export const { query, createRegistry } = init<{ scope: {}; meta: { url: string; region: string | null; mode: string | null } }>();
