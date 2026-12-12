import { init, type MutationCtx } from "logic-sdk";

export type Scope = { actor: string | null };
type Config = { scope: Scope; db: { rows: unknown[] } };
export type Ctx = MutationCtx<Config>;

export const member = (s: Scope) => s.actor !== null;

export const { mutation, error, workflow, createRegistry } = init<Config>();
