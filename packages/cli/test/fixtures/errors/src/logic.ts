import { init, type Ctx as SdkCtx } from "logic-sdk";

export type Scope = { actor: string | null };
type Config = { scope: Scope; db: { rows: unknown[] } };
export type Ctx = SdkCtx<Config>;

export const member = (s: Scope) => s.actor !== null;

export const { fn, error, workflow, createRegistry } = init<Config>();
