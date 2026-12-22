import { init } from "logic-sdk";

export const { fn, createRegistry } = init<{ scope: { user: string }; db: { rows: unknown[] } }>();
