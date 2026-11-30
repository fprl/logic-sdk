import { init } from "logic-sdk";

export const { query, mutation, event, listener, createRegistry } = init<{ scope: { user: string }; db: { rows: unknown[] } }>();
