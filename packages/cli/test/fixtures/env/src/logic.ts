import { init } from "logic-sdk";

export const { fn, createRegistry } = init<{ scope: {}; meta: { url: string; region: string | null; mode: string | null } }>();
