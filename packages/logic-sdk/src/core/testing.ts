import {
  type Caller,
  type DatabaseAdapter,
  type DeepPartial,
  type CallJob,
  type Cron,
  type Delivery,
  type Envelope,
  type Fn,
  type FnIn,
  type FnOut,
  type JobOutcome,
  type JobsAdapter,
  type Listener,
  type Registry,
} from "./types.ts";
import { callerOf, type AppError } from "./errors.ts";
import { inProcess } from "./in-process.ts";
import { replaceKeyOf } from "./jobs.ts";
import { INTERNAL } from "./types.ts";

export interface TestOptions<Cf = unknown, Sv = unknown> {
  /**
   * The services this test uses, by name: `{ mailer: memoryMailer() }`. Never the registry's: a service you don't pass
   * throws when touched, naming it, so a test can't reach a real client by forgetting one. Spread a shared set for many
   * tests: `{ ...testServices, llm: () => model }`.
   */
  services?: Sv extends object ? Partial<Sv> : object;
  /** Override parts of `config` (e.g. `{ orders: { maxItems: 1 } }`). Merged over the registry's, section by section. */
  config?: DeepPartial<Cf>;
  /** Freeze time. */
  now?: Date | string | (() => Date);
  /**
   * `"inline"` (default): listeners run right after each mutation, inside the test. `"manual"`: jobs wait in
   * `t.jobs.queued` until you `drain()` them, to test one module without the others reacting. Like Oban's
   * `testing: :inline | :manual`. Either way, what waits (a listener's `delay`, `ctx.schedule`) waits for `drain()`, and
   * your app's adapter (a database queue, an outbox, Cloudflare) is never used.
   */
  jobs?: "inline" | "manual";
}

/** The jobs of the current test, like `registry.jobs` in production. */
export interface TestJobs<S> {
  /** Listener jobs waiting: every one in `jobs: "manual"`, and the delayed ones in either mode. */
  readonly queued: readonly Delivery[];
  /** What `ctx.schedule` asked for, waiting for `drain()`. */
  readonly scheduled: readonly CallJob[];
  /**
   * Run what's due at the test's now (or `until`), and what that queues, until nothing due is left. Throws a failure.
   * Like Rails' `perform_enqueued_jobs(at:)` and Oban's `drain_queue(with_scheduled:)`.
   */
  drain(options?: { until?: Date | string }): Promise<void>;
  /**
   * Run one listener by hand, as if its event had been emitted as `scope`. A listener that declares its own `scope`
   * runs as that, so leave `scope` out for it. Throws its failure, like `drain()`.
   */
  perform<O>(listener: Listener<O>, payload: O, options?: { scope?: S; attempt?: number }): Promise<JobOutcome>;
  /**
   * Run one cron by hand, as its own scope, for the minute `at` (default: the test's now), whatever its schedule. Throws
   * its failure. `t.jobs.tick(at)` runs every cron due that minute instead.
   */
  perform(cron: Cron, options?: { at?: Date | string; attempt?: number }): Promise<JobOutcome>;
  /** Run the crons due in `at`'s minute (default: the test's now), here and now. Resolves their ids; throws a failure. */
  tick(at?: Date | string): Promise<string[]>;
}

export interface TestRegistry<S extends object, Mods extends Record<string, object>, Cf, Sv = unknown, E = AppError> {
  /** Open the test's transaction: `beforeEach(() => t.begin())`. */
  begin(): Promise<void>;
  /** Roll it back: `afterEach(() => t.rollback())`. */
  rollback(): Promise<void>;
  /** Bind who is calling, like `registry.as(...)`. A listener that fails makes `run` throw, so a test can't pass over it. */
  as(scope: S): Caller<S, E>;
  /** Replace a function's implementation for this test. Matched by identity, so `run(availability.hold, …)` hits the stub. */
  stub<F extends Fn>(fn: F, impl: (ctx: unknown, input: FnIn<F>) => Promise<FnOut<F>>): void;
  /** Every event emitted (and committed) in this test, in order. */
  readonly events: readonly Envelope[];
  /** The test transaction itself: read rows to assert on them. */
  readonly db: any;
  /** The registry bound to this test's transaction, for adapters: an oRPC context's `caller: t.registry.as(scope)`. */
  readonly registry: Registry<S, Mods, Cf, Sv, E>;
  readonly jobs: TestJobs<S>;
}

/** One test, between `begin` and `rollback`. */
interface Open<S extends object, Mods extends Record<string, object>, Cf, Sv, E> {
  registry: Registry<S, Mods, Cf, Sv, E>;
  db: unknown;
  events: Envelope[];
  stubs: Map<Fn, (ctx: never, input: never) => Promise<unknown>>;
  queued: Delivery[];
  scheduled: CallJob[];
  heldAt: WeakMap<CallJob | Delivery, number>;
  /** Job failures (listeners, crons, scheduled calls) during the current call. */
  failures: unknown[];
  close(): Promise<void>;
}

class Rollback extends Error {}

/**
 * The test's jobs adapter. What waits (a delayed listener, `ctx.schedule`) is held for `drain()`, and in `"manual"` so
 * is everything else; the rest runs now. It holds and replaces what your app's adapter does, so a test fails where
 * production would.
 */
const testJobs = (
  mode: TestOptions["jobs"], app: JobsAdapter | undefined, queued: Delivery[], scheduled: CallJob[],
  heldAt: WeakMap<CallJob | Delivery, number>, now: () => Date, draining: () => boolean,
): JobsAdapter => ({
  name: app?.name,
  holds: app?.holds,
  replaces: app?.replaces,
  retries: app?.retries,
  queues: app?.queues,
  workflows: app?.workflows,
  orders: (app ?? inProcess()).orders, // inline, jobs run one by one: in order
  async deliver(jobs, runner) {
    for (const job of jobs) {
      if (job.kind === "workflow") {
        if (mode !== "manual" && !draining()) await runner.run(job);
        continue;
      }
      const key = replaceKeyOf(job);
      if (key) {
        const waiting = scheduled.findIndex((c) => replaceKeyOf(c) === key);
        if (waiting >= 0) scheduled.splice(waiting, 1);
      }
      const waits = job.runAt !== undefined || ((mode === "manual" || draining()) && job.kind !== "cron");
      if (!waits) await runner.run({ ...job, attempts: 1 }); // one try, like inProcess(): reported, so the test sees it
      else if (job.kind !== "cron") {
        heldAt.set(job, job.runAt === undefined ? now().getTime() : Date.parse(job.runAt));
        if (job.kind === "call") scheduled.push(job);
        else if (!(job.unique && queued.some((q) => q.unique === job.unique))) queued.push(job);
      }
    }
  },
});

/**
 * A test's services: the ones it passed, and an error naming any other the moment it's touched, so a test never falls
 * through to the registry's (real) clients. Like Mox's "no expectation found". A key passed as `undefined` is absent.
 */
function onlyPassed(services: object): object {
  return new Proxy(services, {
    get(target, key, receiver) {
      if (typeof key === "symbol" || key in target) return Reflect.get(target, key, receiver); // symbols: console.log reads them
      throw new Error(`[logic-sdk] services.${key} wasn't passed to createTestRegistry: pass it, createTestRegistry(registry, { services: { ${key} } }).`);
    },
  });
}

/**
 * Run each test inside a transaction that's rolled back, set up once with hooks:
 *
 * ```ts
 * const t = createTestRegistry(registry);
 * beforeEach(() => t.begin());
 * afterEach(() => t.rollback());
 * ```
 *
 * Every top-level mutation inside becomes a savepoint, so a failing mutation rolls back just its own writes, like it
 * would in production. Tests that share `t` run one at a time (one connection, nested savepoints).
 */
export function createTestRegistry<S extends object, Mods extends Record<string, object>, Cf, Sv, E>(
  registry: Registry<S, Mods, Cf, Sv, E>,
  options: TestOptions<Cf, Sv> = {},
): TestRegistry<S, Mods, Cf, Sv, E> {
  const { options: registryOptions } = registry[INTERNAL];
  const fixed = options.now;
  const now = typeof fixed === "function" ? fixed : fixed === undefined ? undefined : () => new Date(fixed);
  /** While `drain()` runs a job that waited, the time it was due: what `ctx.now()` reads then. */
  let travelled: number | undefined;
  let draining = false;
  const clock = () => {
    const base = (now ?? registryOptions.now ?? (() => new Date()))();
    return travelled !== undefined && travelled > base.getTime() ? new Date(travelled) : base;
  };
  let open: Open<S, Mods, Cf, Sv, E> | undefined;

  const current = () => {
    if (!open) throw new Error("[logic-sdk] No test transaction. Add beforeEach(() => t.begin()) and afterEach(() => t.rollback()).");
    return open;
  };

  /** `db` is the test's transaction, and `database` the adapter nested in it (none without a database). */
  function start(db: unknown, database: DatabaseAdapter<unknown, unknown> | undefined, close: () => Promise<void>): Open<S, Mods, Cf, Sv, E> {
    const events: Envelope[] = [];
    const stubs: Open<S, Mods, Cf, Sv, E>["stubs"] = new Map();
    const queued: Delivery[] = [];
    const scheduled: CallJob[] = [];
    const failures: unknown[] = [];
    const heldAt = new WeakMap<CallJob | Delivery, number>();
    const derived = registry[INTERNAL].derive({
      database,
      services: onlyPassed(options.services ?? {}),
      config: options.config,
      now: clock,
      stubs,
      record: (e) => events.push(e),
      adapter: testJobs(options.jobs, registryOptions.jobs?.adapter, queued, scheduled, heldAt, clock, () => draining),
      failed: null, // failures throw in the test instead
      waitUntil: undefined, // listeners finish before a call returns, inside the test
      onError(error, info) {
        if (info.outcome !== "discarded") failures.push(error);
        registryOptions.onError?.(error, info);
      },
    });
    return { registry: derived, db, events, stubs, queued, scheduled, heldAt, failures, close };
  }

  /** Run `work`, then throw the first listener failure since the last one thrown (calls through `t.registry` included). */
  async function settle<T>(state: Open<S, Mods, Cf, Sv, E>, work: () => Promise<T>): Promise<T> {
    let out: T;
    try {
      out = await work();
    } catch (e) {
      state.failures.length = 0; // what it threw is the failure: don't report it again on the next call
      throw e;
    }
    throwFailures(state);
    return out;
  }
  function throwFailures(state: Open<S, Mods, Cf, Sv, E>) {
    if (!state.failures.length) return;
    const [first] = state.failures.splice(0);
    throw first;
  }

  return {
    async begin() {
      if (open)
        throw new Error(
          "[logic-sdk] t.begin() ran again before t.rollback(). Roll back in afterEach, and don't run tests that share `t` at the same time (test.concurrent).",
        );
      const database = registryOptions.database?.adapter;
      if (!database) {
        open = start(undefined, undefined, async () => {});
        return;
      }
      if (!database.nest) throw new Error("[logic-sdk] This database adapter can't nest transactions, so tests can't roll back.");
      // Drizzle transactions live inside a callback: park it there until rollback.
      const opened = Promise.withResolvers<unknown>();
      const released = Promise.withResolvers<void>();
      const done = database
        .transaction(async (tx) => {
          opened.resolve(tx);
          await released.promise;
          throw new Rollback();
        })
        .catch((e) => {
          if (!(e instanceof Rollback)) throw e;
        });
      const tx = await Promise.race([opened.promise, done]); // `done` settles first only if the transaction failed to open
      open = start(tx, database.nest(tx), async () => {
        released.resolve();
        await done;
      });
    },
    /** Also throws a listener failure nothing surfaced yet (a call through `t.registry`), so the test fails. */
    async rollback() {
      const state = open;
      open = undefined;
      await state?.close();
      if (state) throwFailures(state);
    },
    as: (scope) => {
      const run: Caller<S>["run"] = (fn, ...args) => {
        const state = current();
        return settle(state, () => state.registry.as(scope).run(fn, ...args));
      };
      return callerOf(scope, run);
    },
    stub: (fn, impl) => void current().stubs.set(fn, impl),
    get events() {
      return current().events;
    },
    get db() {
      return current().db;
    },
    get registry() {
      return current().registry;
    },
    jobs: {
      get queued() {
        return current().queued;
      },
      get scheduled() {
        return current().scheduled;
      },
      async drain({ until } = {}) {
        const state = current();
        const end = until === undefined ? clock() : new Date(until);
        if (Number.isNaN(end.getTime())) throw new Error(`[logic-sdk] drain({ until }) needs a valid date (got ${String(until)}).`);
        const cutoff = end.getTime();
        const ordinary = new WeakMap<Delivery | CallJob, number>();
        let runs = new Map<string, { at: string | number; generation: number }>();
        let lastRun: string | undefined;
        let createdIn = 1;
        const previousTime = travelled;
        const wasDraining = draining;
        draining = true;
        try {
          for (;;) {
            let job: Delivery | CallJob | undefined;
            let jobTime = Infinity;
            for (const item of [...state.queued, ...state.scheduled]) {
              if (!ordinary.has(item)) ordinary.set(item, createdIn);
              const at = state.heldAt.get(item)!;
              if (at <= cutoff && at < jobTime) {
                job = item;
                jobTime = at;
              }
            }

            const due = await state.registry[INTERNAL].dueWorkflows?.(cutoff) ?? [];
            const next = new Map<string, { at: string | number; generation: number }>();
            for (const row of due) {
              const key = JSON.stringify([row.workflow, row.runId]);
              const previous = runs.get(key);
              next.set(key, { at: row.at, generation: key !== lastRun && previous?.at === row.at ? previous.generation : createdIn });
            }
            runs = next;
            const run = due[0];
            const pickRun = run && run.ms <= jobTime;
            if (!job && !pickRun) return;
            lastRun = pickRun ? JSON.stringify([run.workflow, run.runId]) : undefined;
            const generation = lastRun === undefined ? ordinary.get(job!)! : runs.get(lastRun)!.generation;
            if (generation > 100) throw new Error("[logic-sdk] drain() ran 100 generations and jobs are still due: does one reschedule itself inside `until`?");
            travelled = Math.max(clock().getTime(), pickRun ? run.ms : jobTime);
            createdIn = generation + 1;
            if (pickRun) {
              await settle(state, () => state.registry.jobs.run({
                kind: "workflow", id: crypto.randomUUID(), workflow: run.workflow, runId: run.runId, queue: "default", attempts: 1,
              }));
            } else {
              if (job!.kind === "delivery") state.queued.splice(state.queued.indexOf(job!), 1);
              else state.scheduled.splice(state.scheduled.indexOf(job!), 1);
              await settle(state, () => state.registry.jobs.run(job!));
            }
          }
        } finally {
          travelled = previousTime;
          draining = wasDraining;
        }
      },
      perform(target: Listener<any> | Cron, ...rest: any[]) {
        const state = current();
        if (target.kind === "cron") {
          const { at, attempt } = (rest[0] ?? {}) as { at?: Date | string; attempt?: number };
          const cron = state.registry.definitions.crons.find((c) => c.cron === target);
          if (!cron) throw new Error("[logic-sdk] t.jobs.perform got a cron that isn't registered: export it from its module.");
          const when = at === undefined ? clock() : new Date(at);
          if (Number.isNaN(when.getTime())) throw new Error(`[logic-sdk] t.jobs.perform({ at }) needs a valid date (got ${String(at)}).`);
          const [job] = state.registry[INTERNAL].due(when, cron.id);
          return settle(state, () => state.registry.jobs.run(job!, { attempt }));
        }
        const listener = target;
        const [payload, { scope, attempt } = {}] = rest as [unknown, { scope?: S; attempt?: number }?];
        const registered = state.registry.definitions.listeners.find((l) => l.listener === listener);
        if (!registered) throw new Error("[logic-sdk] t.jobs.perform got a listener that isn't registered: export it from its module.");
        const job = state.registry[INTERNAL].delivery(registered, payload, scope);
        return settle(state, () => state.registry.jobs.run(job, { attempt }));
      },
      async tick(at) {
        const state = current();
        const jobs = state.registry[INTERNAL].due(at === undefined ? clock() : new Date(at));
        for (const job of jobs) await settle(state, () => state.registry.jobs.run(job));
        return jobs.map((job) => job.cron);
      },
    },
  };
}
