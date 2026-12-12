import { test } from "bun:test";
import { z } from "zod";
import { init, type JobsAdapter, type RegistryOptions, type SqlDatabase } from "../../src/index.ts";
import type { DatabaseQueueOptions, OutboxOptions, StoredJobs } from "../../src/postgres.ts";
import { createTestRegistry } from "../../src/testing.ts";

export type WorkflowGate = "3a" | "3b" | "3c";

export function workflowTest(gate: WorkflowGate, name: string, run: () => Promise<void>, timeout = 10_000) {
  const active = process.env.WORKFLOW_GATE;
  const register = active === gate || active === "3c" ? test : test.todo;
  register(`workflow ${gate}: ${name}`, run, timeout);
}

export interface WorkflowTarget {
  dialect: "postgres" | "sqlite";
  databaseQueue(options?: DatabaseQueueOptions): StoredJobs;
  outbox(queue: JobsAdapter, options?: OutboxOptions): StoredJobs;
  open(): Promise<{ database: SqlDatabase; close(): Promise<void> }>;
}

export const epoch = Date.parse("2026-01-01T00:00:00Z");
export const at = (seconds: number) => new Date(epoch + seconds * 1000);
export const scope = { who: "starter", role: "member" };
export const payload = z.object({ value: z.string() });
export const define = init<{ scope: typeof scope; db: any }>();
export const noWork = { done: 0, failed: 0, discarded: 0, retrying: 0 };

export function workflowDb(database: SqlDatabase, dialect: WorkflowTarget["dialect"]) {
  const pg = dialect === "postgres";
  const param = (index: number) => pg ? `$${index}` : "?";
  const time = (index: number) => pg ? `to_timestamp(${param(index)}::float8 / 1000)` : param(index);
  const json = (index: number) => pg ? `${param(index)}::text::jsonb` : param(index);
  const query = async (text: string, params: unknown[] = [], on = database.db) => [...await database.query(on, text, params)];
  const effect = (label: string, on: unknown) => query(`insert into seam_items(name) values (${param(1)})`, [label], on);
  const effects = async (on = database.db) => (await query("select name from seam_items order by name", [], on)).map((row) => row.name);
  const jobRows = async () => query("select job from logic_jobs");
  return { param, time, json, query, effect, effects, jobRows };
}

export interface AppOptions {
  adapter?: JobsAdapter;
  load?: (_context: unknown, saved: typeof scope) => typeof scope | null | Promise<typeof scope | null>;
  maxEventDepth?: number;
  queues?: readonly string[];
  wrap?: RegistryOptions<Record<string, object>>["wrap"];
  onError?: RegistryOptions<Record<string, object>>["onError"];
}

export function workflowApp<Mods extends Record<string, object>>(
  database: SqlDatabase,
  adapter: JobsAdapter,
  modules: Mods,
  options: AppOptions = {},
) {
  return define.createRegistry<Mods>({
    modules: modules as Parameters<typeof define.createRegistry<Mods>>[0]["modules"],
    database: { adapter: database },
    jobs: {
      adapter: options.adapter ?? adapter,
      scope: { load: options.load ?? ((_ctx, saved) => saved) },
      maxEventDepth: options.maxEventDepth,
      queues: options.queues,
    },
    wrap: options.wrap,
    onError: options.onError,
  });
}

export async function withWorkflows(
  target: WorkflowTarget,
  run: (env: ReturnType<typeof workflowDb> & {
    database: SqlDatabase;
    app: <Mods extends Record<string, object>>(modules: Mods, options?: AppOptions) => ReturnType<typeof workflowApp<Mods>>;
  }) => Promise<void>,
) {
  const { database, close } = await target.open();
  try {
    await run({
      ...workflowDb(database, target.dialect),
      database,
      app: (modules, options) => workflowApp(database, target.databaseQueue(), modules, options),
    });
  } finally {
    await close();
  }
}

export async function inTest<Mods extends Record<string, object>>(
  registry: ReturnType<typeof workflowApp<Mods>>,
  run: (t: ReturnType<typeof createTestRegistry<typeof scope, Mods, Record<string, never>, {}, any>>, clock: (seconds: number) => void) => Promise<void>,
  jobs: "inline" | "manual" = "manual",
) {
  let now = at(0);
  const t = createTestRegistry(registry, { jobs, now: () => now });
  await t.begin();
  try {
    await run(t, (seconds) => { now = at(seconds); });
  } finally {
    await t.rollback();
  }
}

export async function expireLease(env: ReturnType<typeof workflowDb>, runId: string) {
  await env.query(
    `update logic_workflow_runs set available_at = ${env.time(1)} where run_id = ${env.param(2)} and status = 'running'`,
    [epoch, runId],
  );
}

export function dropSignals(): JobsAdapter {
  return { async deliver() {} };
}
