import { init } from "logic-sdk";

export const { mutation, action, createRegistry } = init<{ scope: { user: string }; db: { rows: unknown[] } }>();
