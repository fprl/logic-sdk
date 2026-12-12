import { expect, test } from "bun:test";
import { cloudflareQueue } from "../../src/cloudflare.ts";
import { WORKFLOW_LIFECYCLE, WORKFLOW_STEP_LIFECYCLE } from "../../src/core/workflows.ts";
import { describeModules, inProcess, init, type Job, type Runner, type SqlDatabase, type StoredJob, type WorkflowJob } from "../../src/index.ts";
import { databaseQueue, outbox } from "../../src/postgres.ts";
import { createTestRegistry } from "../../src/testing.ts";
import * as sqlite from "../../src/sqlite.ts";
import { sqliteWorkflowDatabase } from "../support/workflow-connections.ts";

const { workflow, mutation, error, createRegistry } = init<{ scope: object; db: object }>();
const tx = {};
const sql: SqlDatabase = {
  db: tx,
  transaction: (fn) => fn(tx),
  nest: () => sql,
  query: async () => { throw new Error("unexpected SQL"); },
};
const database = { adapter: sql };
const scope = { load: (_ctx: unknown, saved: object) => saved };
const ask = workflow({ id: "askOwner", async handler() { throw new Error("handler executed at startup"); } });
const defaultId = workflow({ async handler() {} });
const modules = { approvals: { ask, defaultId, alias: ask } };
const queue = cloudflareQueue({ async sendBatch() {} });
const wake: WorkflowJob = { kind: "workflow", id: "transport", workflow: "approvals.askOwner", runId: "run", queue: "default", attempts: 1 };

test("phase 2: discovers workflows separately, honoring explicit IDs and aliases without running handlers", () => {
  const expected = [
    { id: "approvals.askOwner", module: "approvals", name: "ask", workflow: ask },
    { id: "approvals.defaultId", module: "approvals", name: "defaultId", workflow: defaultId },
  ];
  const described = describeModules(modules);
  expect(described.functions).toEqual([]);
  expect(described.workflows).toEqual(expected);
  const registry = createRegistry({ modules, database, jobs: { adapter: databaseQueue(), scope } });
  expect(registry.definitions.workflows).toEqual(expected);
  expect(registry.idOf(ask)).toBe("approvals.askOwner");
});

test("phase 2: shares the module ID namespace with functions", () => {
  const askOwner = mutation({ async handler() {} });
  expect(() => describeModules({ approvals: { ask, askOwner } })).toThrow(/both have the id approvals.askOwner/);
});

test("phase 2: refuses workflows with adapters that lack the capability", () => {
  for (const adapter of [inProcess(), queue])
    expect(() => createRegistry({ modules, database, jobs: { adapter, scope } })).toThrow(/workflows/i);
});

test("phase 2: a workflow capability still requires a SQL database with interactive transactions", () => {
  const adapter = { ...inProcess(), workflows: databaseQueue().workflows };
  const { query: _query, ...withoutSql } = sql;
  expect(() => createRegistry({ modules, database: { adapter: withoutSql }, jobs: { adapter, scope } })).toThrow(/SQL/);

});

test("phase 2: a workflow capability still requires jobs.scope.load", () => {
  const adapter = { ...inProcess(), workflows: databaseQueue().workflows };
  expect(() => createRegistry({ modules, database, jobs: { adapter } })).toThrow(/jobs\.scope\.load/);
});

test("phase 2: the test adapter preserves workflow and queue capabilities for a queue-restricted registry", async () => {
  const adapter = { ...outbox(queue), queues: ["default", "urgent"] as const };
  const registry = createRegistry({ modules, database, jobs: { adapter, scope, queues: ["urgent"] } });
  const t = createTestRegistry(registry);
  await t.begin();
  try {
    expect(t.registry.definitions.workflows).toEqual(registry.definitions.workflows);
  } finally {
    await t.rollback();
  }
});

test("phase 2: workflow-free registries do not read workflow storage", async () => {
  const reads: string[] = [];
  const adapter = { ...sql, query: async (_on: unknown, statement: string) => { reads.push(statement); return []; } };
  const ordinary = mutation({ async handler() { return 42; } });
  const registry = createRegistry({ modules: { app: { ordinary } }, database: { adapter }, jobs: { adapter: databaseQueue(), scope } });
  expect(await registry.as({}).run(ordinary)).toBe(42);
  expect(await registry.jobs.sweep()).toEqual({ done: 0, failed: 0, discarded: 0, retrying: 0 });
  const t = createTestRegistry(registry, { jobs: "manual" });
  await t.begin();
  try {
    await t.jobs.drain();
  } finally {
    await t.rollback();
  }
  expect(reads).toHaveLength(1);
  expect(reads[0]).toContain("logic_jobs");
  expect(reads[0]).not.toContain("logic_workflow");
});

test("phase 2: workflow wakes bypass the ordinary job insert", async () => {
  const adapter = databaseQueue();
  adapter.connect!({ sql, workers: { takes: () => false, wake: () => {} } });
  await adapter.enqueue!(tx, [wake]);
});

test("phase 2: the lifecycle declares every source and operation, including all guarded writes", () => {
  expect(Object.keys(WORKFLOW_LIFECYCLE).sort()).toEqual(["cancelled", "done", "failed", "missing", "running", "waiting"]);
  for (const row of Object.values(WORKFLOW_LIFECYCLE)) {
    expect(Object.keys(row).sort()).toEqual([
      "backoff", "cancel", "claim", "complete", "extend", "fail", "parkSleep", "parkWait",
      "prune", "recordStep", "reserveAction", "resume", "retry", "start",
    ]);
    expect(Object.values(row).every((branches) => "otherwise" in branches.at(-1)!)).toBe(true);
  }
  for (const kind of Object.values(WORKFLOW_STEP_LIFECYCLE)) {
    expect(Object.keys(kind).sort()).toEqual(["absent", "done", "error", "in_flight", "open", "retry"]);
    for (const row of Object.values(kind)) {
      expect(Object.keys(row).sort()).toEqual(["answer", "backoff", "operatorReset", "registerTimer", "replay", "reserveAction", "success", "terminalError"]);
      expect(Object.values(row).every((branches) => "otherwise" in branches.at(-1)!)).toBe(true);
    }
  }
});

test("phase 2: reserves generated workflow error codes regardless of discovery order", () => {
  const differentInput = error();
  const reserved = { differentInput };
  for (const candidate of [
    { ...modules, "approvals.askOwner": reserved },
    { "approvals.askOwner": reserved, ...modules },
  ]) {
    expect(() => describeModules(candidate)).toThrow(/approvals\.askOwner\.differentInput.*code the library raises/);
  }
});

test("phase 2: SQLite refuses workflow signals in failed storage and in the jobs table", async () => {
  const { database, close } = await sqliteWorkflowDatabase();
  try {
    const failed = sqlite.failedJobs();
    failed.connect!({ sql: database, workers: { takes: () => false, wake: () => {} } });
    await expect(failed.fail(wake as Job as StoredJob, new Error("failed wake")))
      .rejects.toMatchObject({ cause: { message: expect.stringMatching(/logic_jobs_no_workflow/) } });
    await expect(database.query(database.db, "insert into logic_jobs (id, job, status) values (?, ?, 'failed') returning id",
      [wake.id, JSON.stringify(wake)])).rejects.toMatchObject({ cause: { message: expect.stringMatching(/logic_jobs_no_workflow/) } });
    expect(await failed.take(wake.id)).toBeUndefined();
  } finally {
    await close();
  }
});

test("phase 2: a workflow execution error does not stop ordinary work in the same delivery", async () => {
  const { database, close } = await sqliteWorkflowDatabase();
  try {
    for (const adapter of [sqlite.databaseQueue(), sqlite.outbox(inProcess())]) {
      adapter.connect!({ sql: database, workers: { takes: () => false, wake: () => {} } });
      const ordinary: StoredJob = { kind: "call", id: "ordinary", fn: "approvals.work", input: null, scope: {}, depth: 0, attempts: 1 };
      const jobs = [wake, ordinary];
      await database.transaction((db) => adapter.enqueue!(db, jobs));
      const ran: string[] = [];
      const failures: string[] = [];
      const runner: Runner = {
        async run(job) {
          if (job.kind === "workflow") throw new Error("workflow execution failed");
          ran.push(job.id);
          return "done";
        },
        report(_failure, job) { failures.push(job.id); },
      };
      await adapter.deliver(jobs, runner);
      expect(ran).toEqual([ordinary.id]);
      expect(failures).toEqual([wake.id]);
      expect(await database.query(database.db, "select id from logic_jobs", [])).toEqual([]);
    }
  } finally {
    await close();
  }
});

test("phase 2: workflow-only sweeps and drains reach execution when a run is due", async () => {
  const { database, close } = await sqliteWorkflowDatabase();
  const instant = 1_000;
  let turns = 0;
  const ready = workflow({ async handler() { turns++; } });
  const insert = (db: unknown, availableAt: number, id: string) =>
    database.query(db,
      "insert into logic_workflow_runs (workflow, run_id, status, scope, depth, available_at, created_at) values ('app.ready', ?, 'waiting', '{}', 1, ?, 0) returning run_id",
      [id, availableAt],
    );
  const reachedExecution = async (execute: () => Promise<unknown>) => {
    try {
      await execute();
    } catch (failure) {
      expect(failure).toMatchObject({ message: "[logic-sdk] workflows: not implemented" });
      return;
    }
    expect(turns).toBeGreaterThan(0);
  };
  try {
    const registry = createRegistry({
      modules: { app: { ready } }, database: { adapter: database },
      jobs: { adapter: sqlite.databaseQueue(), scope, queues: ["urgent"] },
    });
    await insert(database.db, instant, "sweep");
    expect(await registry.jobs.sweep({ queues: ["urgent"] })).toEqual({ done: 0, failed: 0, discarded: 0, retrying: 0 });
    await reachedExecution(() => registry.jobs.sweep());
    turns = 0;

    const t = createTestRegistry(registry, { jobs: "manual", now: new Date(0) });
    await t.begin();
    try {
      await insert(t.db, 2 * instant, "drain");
      await t.jobs.drain();
      expect(turns).toBe(0);
      await reachedExecution(() => t.jobs.drain({ until: new Date(2 * instant) }));
    } finally {
      await t.rollback();
    }
  } finally {
    await close();
  }
});
