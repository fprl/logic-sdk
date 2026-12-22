import { init, type Ctx as SdkCtx } from "logic-sdk";

export type Scope = { kind: "user"; role: "customer" | "staff" } | { kind: "system"; job: string };
export type Order = { id: string; accountId: string; status: "placed" | "confirmed" };
export type Db = { rows: Order[]; transaction<T>(work: (tx: Db) => Promise<T>): Promise<T> };
type Config = { scope: Scope; db: Db };
export type Ctx = Omit<SdkCtx<Config>, "db">;

export const anyone = () => true;
export const staff = (s: Scope) => s.kind === "user" && s.role === "staff";
export const staffOrSystem = (s: Scope) => s.kind === "system" || staff(s);

export const { fn, event, listener, cron, workflow, createRegistry } = init<Config>();
