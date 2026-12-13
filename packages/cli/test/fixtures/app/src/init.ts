import { init, type MutationCtx } from "logic-sdk";

export type Scope = { kind: "user"; role: "customer" | "staff" } | { kind: "system"; job: string };
export type Order = { id: string; accountId: string; status: "placed" | "confirmed" };
type Config = { scope: Scope; db: { rows: Order[] } };
export type Ctx = MutationCtx<Config>;

export const anyone = () => true;
export const staff = (s: Scope) => s.kind === "user" && s.role === "staff";
export const staffOrSystem = (s: Scope) => s.kind === "system" || staff(s);

export const { query, mutation, action, event, listener, cron, workflow, createRegistry } = init<Config>();
