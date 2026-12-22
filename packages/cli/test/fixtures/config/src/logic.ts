import { init, type Ctx as SdkCtx } from "logic-sdk";

export type Scope = { actor: string | null };
type Config = { scope: Scope; db: { rows: unknown[] }; config: { app: { url: string }; orders: { maxItems: number; currency: string; tags: string[] } } };
export type Ctx = SdkCtx<Config>;

export const { fn, event, listener, error, createRegistry } = init<Config>();
