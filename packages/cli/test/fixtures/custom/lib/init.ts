import { init } from "logic-sdk";

export const { fn, event, listener, createRegistry } = init<{ scope: { user: string }; db: { rows: unknown[] } }>();
