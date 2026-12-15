// The public types (re-exported from index.ts), the helper types the core shares, and the two symbols that brand
// definitions and hide the registry's internals.
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { AppError, ErrorKind } from "./errors.ts";
import type { WorkflowCapability, WorkflowSweep } from "./workflows.ts";

/* ────────────────────────────────────────────────────────────────────────────
 * Types
 * ──────────────────────────────────────────────────────────────────────────── */

export type Schema<I = any, O = any> = StandardSchemaV1<I, O>;
export type In<S> = S extends StandardSchemaV1<infer I, unknown> ? I : never;
export type Out<S> = S extends StandardSchemaV1<unknown, infer O> ? O : never;

/** What you declare once in `init<...>()`. */
export interface Config {
  /** Who and where: actor, account, locale... Must be JSON-serializable (it travels with events). */
  scope: object;
  /**
   * Use `DrizzleDb` with an interactive Postgres driver.
   * For relational queries, use `DrizzleDb<DrizzlePgDatabase<typeof relations>>`.
   * Use `ReadWrite<Reader, Tx>` to give queries a reader and mutations a transaction.
   * A plain type gives both the same database type.
   */
  db?: unknown;
  /** Side-effecting services (mailer, payments...). Only actions and listeners receive them. */
  services?: object;
  /**
   * Your app's settings, read as `ctx.config` in every function: base URL, limits, switches. Plain data, read-only.
   * Build it once from your env at the entry; clients built from secrets go in `services` instead.
   */
  config?: object;
  /**
   * The shape of `meta`, on functions, listeners and crons: yours, plus what your integrations read (`AppMeta & AIMeta`).
   */
  meta?: object;
}
export type ScopeOf<C extends Config> = C["scope"];
declare const READ_WRITE: unique symbol;
/** A database type with a reader for queries and a transaction for mutations. */
export interface ReadWrite<Reader, Tx> {
  readonly [READ_WRITE]: { reader: Reader; tx: Tx };
}
/** Says what's missing from the setup, where `never` would say nothing. */
interface SetupError<Message extends string> {
  readonly setupError: Message;
}
type NoDb = SetupError<"Add db to the Config you pass to init">;
/** What mutations get, and `database`'s transaction type. `never`: the app declared no database. */
export type DbOf<C extends Config> = C extends { db: infer D } ? (D extends ReadWrite<any, infer Tx> ? Tx : D) : never;
export type ReaderOf<C extends Config> = C extends { db: infer D } ? (D extends ReadWrite<infer Reader, any> ? Reader : D) : NoDb;
type TxOf<C extends Config> = C extends { db: unknown } ? DbOf<C> : NoDb;
export type ServicesOf<C extends Config> = C extends { services: infer S } ? S : {};
/** The shape of `meta`, the same on functions, listeners and crons. `never`: the app declared none, so none can be set. */
export type MetaOf<C extends Config> = C extends { meta: infer M } ? M : never;
/** Without a declared `config`, nothing may be passed or read: no silently ignored settings. */
export type ConfigOf<C extends Config> = C extends { config: infer F } ? F : Record<string, never>;

type Primitive = string | number | boolean | bigint | symbol | null | undefined;
/** Read-only all the way down: what `ctx.config` gives you. Primitives (branded ones too) stay as they are. */
export type Frozen<T> = T extends Primitive
  ? T
  : T extends readonly (infer U)[]
    ? readonly Frozen<U>[]
    : { readonly [K in keyof T]: Frozen<T[K]> };
/** Any part of `T`, at any depth: what a test may override in `config`. Arrays are replaced whole, like at runtime. */
export type DeepPartial<T> = T extends Primitive | readonly unknown[] ? T : { [K in keyof T]?: DeepPartial<T[K]> };

export type Kind = "query" | "mutation" | "action";

declare const types: unique symbol;
/** Brands every definer's result, so `createRegistry` finds them among a module's exports. */
export const BRAND: unique symbol = Symbol.for("logic-sdk.brand");

/** Which `init` defined it, as a phantom type: `createRegistry` refuses another init's (`any` when the type was erased, as in a bare `Fn`). */
type FromInit<C extends Config> = { readonly [types]?: { init: (config: C) => void } };

/** A query, mutation or action. Call it with `caller.run(fn, input)` or `ctx.run(fn, input)`. */
export interface Fn<K extends Kind = Kind, I = unknown, O = unknown, A extends boolean = boolean, C extends Config = any, IS extends Schema | undefined = Schema | undefined, Id extends string | undefined = string | undefined> {
  readonly [BRAND]: K;
  readonly kind: K;
  /**
   * Stable id, local to the module: `id: "send"` in `notifications` is `notifications.send`. Defaults to the export name.
   * A private function (the index doesn't export it) is `notifications.(private)` without one.
   */
  readonly id?: Id;
  /** What callers pass, validated on every call, as you wrote it: `fn.input.pick({ name: true })` for a form. Undefined: the function takes nothing (`run(fn)`). */
  readonly input: IS;
  /** What callers get back, checked before it leaves. */
  readonly output?: Schema;
  /** Your own data about the function. Checked against `meta` in `init` where you set it, typed in `wrap`; loose here, for wrap and integrations. */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** Who may call it (from `authorize`). Runs on every call, before validation. */
  readonly authorize?: Policy<never>;
  readonly handler: (ctx: never, input: never) => Promise<unknown>;
  /** Phantom types, never set at runtime. `authorized`: it has an `authorize`, so adapters may publish it. */
  readonly [types]?: { input: I; output: O; authorized: A; init: (config: C) => void };
}
/**
 * A function that says who may call it (`authorize`), so an integration may publish it: `toORPCProcedure(fn)`,
 * `toAITool(caller, fn)`. Everyone is a decision too: `authorize: anyone`, with `const anyone = () => true`.
 */
export type PublishableFn<K extends Kind = Kind, I = unknown, O = unknown, C extends Config = any> = Fn<K, I, O, true, C>;
/** The scope of the `init` that defined `F`: what a caller running it must be bound to. */
export type ScopeOfFn<F> = F extends Fn<Kind, unknown, unknown, true, infer C> ? ScopeOf<C> : object;
/** What callers pass to a function. */
export type FnIn<F> = F extends Fn<Kind, infer I, unknown> ? I : never;
/** What a function returns. */
export type FnOut<F> = F extends Fn<Kind, unknown, infer O> ? O : never;
/** What goes in: what callers pass to a function (`Input<typeof contacts.update>`), or what a schema parses. */
export type Input<T> = T extends Fn ? FnIn<T> : T extends WorkflowDef<infer I> ? I : In<T>;
/** What comes out: what a function returns (`Output<typeof approvals.list>[number]`), or what a schema produces. */
export type Output<T> = T extends Fn ? FnOut<T> : T extends WorkflowDef<unknown, infer O> ? O : Out<T>;

/**
 * An expected failure a module defines with `error({...})`, raised with `throw ctx.error(def, details)`. Its code is
 * `"<module>.<export>"`, or `"<module>.<id>"`, given by the registry like an event's id.
 */
export interface ErrorDef<I = undefined, O = I, Id extends string | undefined = undefined> {
  readonly [BRAND]: "error";
  readonly kind: "error";
  /** Its local id when it isn't the export name: set it before you rename the export, so its code stays. */
  readonly id?: Id;
  /** What it means to a caller (default `"rejected"`): integrations answer by it, and jobs retry a `"conflict"`. */
  readonly errorKind: Exclude<ErrorKind, "invalid">;
  /** Its details' schema: checked when raised, and only what it keeps leaves. */
  readonly details?: Schema;
  /** Its message, from its details: `"Stay at least $min nights"`, or a function of them. Default: a sentence for its kind ("Not found"), never the code. */
  readonly message?: string | ((details: O) => string);
  /** Yours, and integrations' (`meta.<name>`): anything about this error that isn't its contract. */
  readonly meta?: Readonly<Record<string, unknown>>;
  /** Whether `e` was raised from this error, with its details typed: `if (minNights.is(e)) e.details.min`. */
  is(e: unknown): e is AppError<string, O>;
  readonly [types]?: { input: I; details: O };
}

/** `"<module>.<id or export>"` for every export of `Mods` that is a `T` with an `id` type argument. */
type IdOf<M extends string, N extends string, Id> = `${M}.${Id extends string ? Id : N}`;
/** Every exported function's id: `"bookings.confirm"`. */
type FnIds<Mods> = {
  [M in keyof Mods & string]: {
    [N in keyof Mods[M] & string]: Mods[M][N] extends Fn<Kind, any, any, any, any, any, infer Id> ? IdOf<M, N, Id> : never;
  }[keyof Mods[M] & string];
}[keyof Mods & string];
type WorkflowIds<Mods> = {
  [M in keyof Mods & string]: {
    [N in keyof Mods[M] & string]: Mods[M][N] extends WorkflowDef<any, any, any, any, infer Id> ? IdOf<M, N, Id> : never;
  }[keyof Mods[M] & string];
}[keyof Mods & string];
type Issues = { issues: { message: string; path?: PropertyKey[] }[] };
/**
 * What a refused call gives back: every error the modules define (code `"<module>.<export or id>"`), and the library's
 * own, typed from the registered names: a refused policy and bad input name the function, not found names the module
 * (and so does a refused private function); loose when the modules aren't known. Read as `ErrorsOf<Mods>["errors"]`:
 * a property read has no alias, so editors print the union as its `AppError` members, not as the types that built it.
 */
export interface ErrorsOf<Mods> {
  errors:
    | {
        [M in keyof Mods & string]: {
          [N in keyof Mods[M] & string]: Mods[M][N] extends ErrorDef<any, infer O, infer Id> ? AppError<`${M}.${Id extends string ? Id : N}`, O> : never;
        }[keyof Mods[M] & string];
      }[keyof Mods & string]
    | AppError<`${string extends keyof Mods ? string : FnIds<Mods> | (keyof Mods & string)}.forbidden`, undefined>
    | AppError<`${string extends keyof Mods ? string : FnIds<Mods>}.invalidInput`, Issues>
    | AppError<`${string extends keyof Mods ? string : keyof Mods & string}.notFound`, undefined>
    | (string extends keyof Mods ? AppError<`${string}.differentInput`, undefined>
        : WorkflowIds<Mods> extends never ? never : AppError<`${WorkflowIds<Mods>}.differentInput`, undefined>);
}
/** Every event a registry's modules export, as `emit` returns it and a row would store it: `{ name, payload }`, by name. Read as `EventsOf<Mods>["events"]`, like `ErrorsOf`, so editors print its members. */
interface EventsOf<Mods> {
  events: {
    [M in keyof Mods & string]: {
      [N in keyof Mods[M] & string]: Mods[M][N] extends EventDef<infer I, any, infer Id> ? { name: IdOf<M, N, Id>; payload: I } : never;
    }[keyof Mods[M] & string];
  }[keyof Mods & string];
}

/** `I`: what `emit` takes. `O`: what listeners receive (after the payload schema's transforms and defaults). */
export interface EventDef<I = unknown, O = I, Id extends string | undefined = string | undefined, S extends Schema = Schema> {
  readonly [BRAND]: "event";
  readonly kind: "event";
  /** Stable id, local to the module: `id: "send"` in `notifications` is `notifications.send`. Defaults to the export name. */
  readonly id?: Id;
  /** The payload's schema as you wrote it, checked when emitted and again at delivery. Reuse it to check a stored row: `z.object({ name: z.literal("tasks.escalated"), data: escalated.payload })`. */
  readonly payload: S;
  readonly [types]?: { input: I; payload: O };
}

/**
 * What a jobs adapter stores and delivers. Fully JSON: `payload` is what was emitted (validated),
 * and listeners get it parsed again by the event's payload schema at delivery.
 */
export interface Envelope {
  id: string;
  name: string;
  payload: unknown;
  scope: object;
  occurredAt: string;
  /** Hops in the chain: 1 for an event a caller's mutation emitted, +1 each time a listener's mutation emits (or a call it schedules to run now). */
  depth: number;
}

/**
 * One listener's share of one event: what a queue carries, one message each, so a failing listener retries alone.
 * `id` (`<listener id>@<event id>`) is the key to dedupe on.
 */
export interface Delivery {
  /** What kind of job this is. Stored with it, so jobs queued today still run when other kinds exist. */
  kind: "delivery";
  id: string;
  /** The listener's id, `"<module>.<id or export>"`. */
  listener: string;
  envelope: Envelope;
  /** Tries in total, stamped when it's queued, like Laravel's `maxTries` and Oban's `max_attempts`: a deploy that changes them applies to jobs queued after it. */
  attempts: number;
  /** When it may run (ISO), for a listener with a `delay`. Absent: right away. */
  runAt?: string;
  /** Its listener's `key`, as `<listener id>@<key>`: jobs with the same one run one at a time, in order. */
  key?: string;
  /** Its listener's `unique`, as `<listener id>@<value>`: a later job with the same one is dropped while this one waits. */
  unique?: string;
  /** Its queue, when it isn't `"default"`: a worker drains its queues in the order it lists them. */
  queue?: string;
  /**
   * Who it runs as, when its listener declares `scope`: what `jobs.scope.store` saved of it, rebuilt by `load` like any
   * stored scope. Absent: the envelope's, the scope that emitted the event.
   */
  scope?: object;
}

/** One run of a cron: `id` is `<cron id>@<minute>` (`reports.weekly@20261123T0900Z`), so a tick runs once. */
export interface CronJob {
  kind: "cron";
  id: string;
  /** The cron's id, `"<module>.<id or export>"`. */
  cron: string;
  /** The minute it was due (ISO). */
  scheduledAt: string;
  /** Tries in total, stamped when it's queued, like Laravel's `maxTries` and Oban's `max_attempts`: a deploy that changes them applies to jobs queued after it. */
  attempts: number;
  /** When it may run (ISO), like a delivery's. Absent for crons: they run when ticked. */
  runAt?: string;
  /** Its queue, when it isn't `"default"`: a worker drains its queues in the order it lists them. */
  queue?: string;
}

/** A function `ctx.schedule` asked to run later: `id` is `<function id>@<uuid>`. */
export interface CallJob {
  kind: "call";
  id: string;
  /** The function's id, `"<module>.<id or export>"`. */
  fn: string;
  input: unknown;
  /** Who it runs as, as `jobs.scope.store` saved it (`load` rebuilds it when it runs). */
  scope: object;
  /** Tries in total, stamped when it's queued, like Laravel's `maxTries` and Oban's `max_attempts`: a deploy that changes them applies to jobs queued after it. */
  attempts: number;
  /**
   * Hops in the chain, counted with events' (`maxEventDepth`): a call due now continues the chain that scheduled it, so a
   * function that schedules itself with no delay stops like a listener loop. A delayed one starts a new chain (0).
   */
  depth: number;
  /** `true`: a newer call to `fn` with the same input replaces this one while it waits (the function and its input are the identity). */
  replace?: true;
  /** When it may run (ISO). */
  runAt?: string;
  /** Its queue, when it isn't `"default"`: a worker drains its queues in the order it lists them. */
  queue?: string;
}

export type StoredJob = Delivery | CronJob | CallJob;
/** A listener delivery, cron run, scheduled call, or workflow wake. */
export type Job = StoredJob | WorkflowJob;

/** A request to claim a workflow run. The run row controls when it is due. */
export interface WorkflowJob {
  kind: "workflow";
  id: string;
  workflow: string;
  runId: string;
  queue: "default";
  attempts: number;
  runAt?: never;
}

/** Work on a schedule, as `scope`: a handler, like a listener's, run when the clock says. Export it from a module. */
export interface Cron<C extends Config = any> extends FromInit<C> {
  readonly [BRAND]: "cron";
  readonly kind: "cron";
  readonly id?: string;
  readonly schedule: string;
  readonly timezone?: string;
  readonly scope: object;
  readonly attempts?: number;
  /** Its queue, one of `jobs.queues`. Default `"default"`. */
  readonly queue?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly handler: (ctx: never) => Promise<unknown>;
  /** Runs once its last try has failed: `(ctx, error)`. */
  /** Which of the app's errors are worth another try (while attempts are left). Default: a `conflict`. */
  readonly retry?: (error: AppError) => boolean;
  readonly failed?: (ctx: never, error: unknown) => Promise<unknown>;
}

/** The run a cron's handler is doing. No scope here: `ctx.scope` is the one it runs as. */
export interface CronRun {
  /** The cron's id: `tasks.wakeDue`. */
  id: string;
  /** The minute this run is for (ISO), even when it runs late or again: which day a digest covers. */
  scheduledAt: string;
  /** 1 on the first try. */
  attempt: number;
}

/**
 * What running a job resolved to. `failed`: out of attempts (code this process doesn't have uses them too), a rule said
 * no (`invalid`, `unauthenticated`, `forbidden`, `not_found`, `rejected`), or the payload no longer matches its schema.
 * It's over, so acknowledge it; it's been reported.
 * `discarded`: `jobs.scope.load` returned null (who it ran as is gone). Acknowledge it too; it's been reported.
 */
export type JobOutcome = "done" | "failed" | "discarded";

/**
 * What `ctx.emit` queued: the `id`, `name` and `occurredAt` its listeners see as `ctx.event`. `payload` is a copy of what
 * you passed; listeners get it parsed by the event's schema.
 */
export interface EmittedEvent<I = unknown> {
  readonly id: string;
  readonly name: string;
  readonly payload: I;
  /** ISO. */
  readonly occurredAt: string;
}

/** The event a listener is handling. No scope here: `ctx.scope` is the one it runs as. */
export interface ListenerEvent<O = unknown> {
  id: string;
  name: string;
  payload: O;
  occurredAt: string;
  /** 1 on the first try. Queues count their redeliveries. */
  attempt: number;
}

export interface Listener<O = unknown, C extends Config = any> extends FromInit<C> {
  readonly [BRAND]: "listener";
  readonly kind: "listener";
  /** Stable id, local to the module: `id: "send"` in `notifications` is `notifications.send`. Defaults to the export name. */
  readonly id?: string;
  /** Lazy, so listeners can import other modules' barrels without import cycles. */
  readonly event: () => EventDef<unknown, O>;
  /** Tries in total, the first included. Default 1. */
  readonly attempts?: number;
  /** Milliseconds after the event before the first try. Default 0. */
  readonly delay?: number;
  /** Whether this event gets a job for this listener, from the parsed payload, at commit. Default: every event. */
  readonly when?: (payload: O) => boolean;
  /** Jobs with the same key run one at a time, in the order their events were emitted. */
  readonly key?: (payload: O) => string;
  /** While a job with the same value hasn't started, later ones are dropped. */
  readonly unique?: (payload: O) => string;
  /** Who its jobs run as, from the parsed payload, at commit. Default: the scope that emitted the event. */
  readonly scope?: (payload: O) => object;
  /** Milliseconds a try may run before it's stopped and counted as failed. */
  readonly timeout?: number;
  /** Its queue, one of `jobs.queues`. Default `"default"`. */
  readonly queue?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly handler: (ctx: never, payload: O) => Promise<unknown>;
  /** Runs once its last try has failed: `(ctx, payload, error)`. */
  /** Which of the app's errors are worth another try (while attempts are left). Default: a `conflict`. */
  readonly retry?: (error: AppError) => boolean;
  readonly failed?: (ctx: never, payload: O, error: unknown) => Promise<unknown>;
}

/** What a single call may change: who it runs as (part of the scope) and when to give up. Nothing else. */
export interface RunOptions<S = object> {
  /**
   * The whole scope for this call and everything it runs, never merged: `{ scope: { ...ctx.scope, locale: "es" } }`
   * to render in another language, `{ scope: { kind: "system", job: "reports.weekly" } }` to act as someone else on purpose. The
   * callee's policy sees it. Whole, so it's one of your scope's variants: a patch could build one that isn't.
   */
  scope?: S;
  /**
   * Checked before this call starts. Inside, actions get it as `ctx.signal` to pass on (`fetch(url, { signal })`).
   * Never checked between your steps, so a caller who gives up can't leave a workflow half done.
   */
  signal?: AbortSignal;
}
/** `run(fn, input, options?)`, or `run(fn)` for a function that takes no input. */
export type RunArgs<F, S> = undefined extends FnIn<F>
  ? [input?: FnIn<F>, options?: RunOptions<S>]
  : [input: FnIn<F>, options?: RunOptions<S>];
type Run<Allowed extends Kind, S> = <F extends Fn<Allowed>>(fn: F, ...args: RunArgs<F, S>) => Promise<FnOut<F>>;

/**
 * Expected failures. Throw what it returns: `throw ctx.error(minNights, { min: 3 })` for one of your module's
 * errors, `throw ctx.error.notFound()` and `throw ctx.error.deny()` for the built-in ones.
 */
export interface RaiseError {
  /** One of this module's errors, with its details (checked against its schema). Code: `"<module>.<export>"`. */
  <I, O, Id extends string | undefined>(error: ErrorDef<I, O, Id>, ...details: [I] extends [undefined] ? [] : [details: NoInfer<I>]): AppError<string, O>;
  /** It doesn't exist, or isn't visible in this scope. Code: `"<module>.notFound"`. */
  notFound(): AppError;
  /** The caller is known but may not do this. Code: `"<module>.<function>.forbidden"`, or `"<module>.forbidden"` in an unnamed private function. */
  deny(): AppError;
}
type WorkflowWaits = Record<string, Schema<any, object>>;
type NonPlainWait = readonly unknown[] | Function | Date | RegExp | Error | PromiseLike<unknown> |
  ReadonlyMap<unknown, unknown> | ReadonlySet<unknown> | WeakMap<object, unknown> | WeakSet<object> |
  ArrayBuffer | ArrayBufferView | URL | URLSearchParams;
type CheckedWaits<W extends WorkflowWaits> = {
  [K in keyof W]: Extract<Out<W[K]>, NonPlainWait> extends never ? W[K] : never;
};
type WaitName<W extends WorkflowWaits> = keyof W & string;
type ResumeMessage<W extends WorkflowWaits> = {
  [N in WaitName<W>]: { wait: N; value: In<W[N]> };
}[WaitName<W>];

export interface WorkflowDef<
  I = unknown,
  O = unknown,
  W extends WorkflowWaits = WorkflowWaits,
  C extends Config = any,
  Id extends string | undefined = string | undefined,
  IS extends Schema | undefined = Schema | undefined,
> {
  readonly [BRAND]: "workflow";
  readonly kind: "workflow";
  readonly id?: Id;
  readonly input: IS;
  readonly output?: Schema;
  readonly waits?: W;
  readonly handler: (ctx: never, input: never) => Promise<unknown>;
  readonly [types]?: { input: I; output: O; init: (config: C) => void };
}

export type WorkflowDefiner<C extends Config> = <
  IS extends Schema | undefined = undefined,
  OS extends Schema | undefined = undefined,
  W extends WorkflowWaits = {},
  R = unknown,
  const Id extends string | undefined = undefined,
>(def: {
  id?: Id;
  input?: IS;
  output?: OS;
  waits?: W & CheckedWaits<W>;
  handler: (ctx: WorkflowCtx<W>, input: IS extends Schema ? Out<IS> : undefined) => Promise<[OS] extends [Schema] ? In<OS> : R>;
}) => WorkflowDef<IS extends Schema ? In<IS> : undefined, [OS] extends [Schema] ? Out<OS> : R, W, C, Id, IS>;

type WorkflowArgs<I, Options> = undefined extends I ? [input?: I, options?: Options] : [input: I, options?: Options];

type WorkflowRunOptions = {
  step?: string;
  attempts?: number;
  unstableInput?: true;
  scope?: never;
  signal?: never;
};

export interface WorkflowCtx<W extends WorkflowWaits = WorkflowWaits> {
  readonly workflow: { readonly runId: string; readonly name: string; readonly createdAt: string };
  readonly error: RaiseError;
  run: <F extends Fn>(fn: F, ...args: WorkflowArgs<FnIn<F>, WorkflowRunOptions>) => Promise<FnOut<F>>;
  /** Milliseconds to sleep. Use `at` for a date. */
  sleep(options: ({ delay: number; at?: never } | { at: Date; delay?: never }) & { step?: string }): Promise<void>;
  wait<N extends WaitName<W>>(name: N, options?: { timeout?: undefined; step?: string }): Promise<Out<W[N]>>;
  /** Milliseconds to wait for a value before this returns null. */
  wait<N extends WaitName<W>>(name: N, options: { timeout?: number; step?: string }): Promise<Out<W[N]> | null>;
}

export type WorkflowRunStatus = "waiting" | "running" | "done" | "failed" | "cancelled";

export interface WorkflowFailure {
  reason: "threw" | "diverged" | "scope" | "unknownOutcome" | "limit" | "misuse";
  message: string;
  step?: string;
  code?: string;
}

export type WorkflowRun<I = unknown, O = unknown> = {
  runId: string;
  name: string;
  input: I;
  createdAt: string;
} & (
  | { status: "waiting"; finishedAt: null; waitingFor: string | null; deadline: string | null }
  | { status: "running"; finishedAt: null }
  | { status: "done"; finishedAt: string; output: O }
  | { status: "failed"; finishedAt: string; error: WorkflowFailure }
  | { status: "cancelled"; finishedAt: string }
);

export interface Workflows {
  get<I, O>(workflow: WorkflowDef<I, O>, runId: string): Promise<WorkflowRun<I, O> | null>;
  get(workflow: WorkflowDef | string, runId: string): Promise<WorkflowRun<unknown, unknown> | null>;
  retry(workflow: WorkflowDef, runId: string): Promise<boolean>;
  cancel(workflow: WorkflowDef | string, runId: string): Promise<boolean>;
  prune(options: { before: Date }): Promise<number>;
}

export type ResumeResult = "resumed" | "kept" | "finished" | "missing";

interface BaseCtx<C extends Config, S> {
  scope: S;
  /** Your settings from `createRegistry({ config })`. Read-only; tests override parts of it. */
  config: Frozen<ConfigOf<C>>;
  /** Expected failures: `throw ctx.error(minNights, { min: 3 })`, `throw ctx.error.notFound()`. */
  error: RaiseError;
  /** Current time. Fixed in tests. */
  now: () => Date;
}
/** `S` is the scope, narrowed by the function's policy. Alias it next to `init`: `type QueryCtx = QueryCtx<Config>`. */
export interface QueryCtx<C extends Config, S = ScopeOf<C>> extends BaseCtx<C, S> {
  db: ReaderOf<C>;
  /** Call another query, with its policy, validation and output check: `await ctx.run(pricing.quote, { nights })`. */
  run: Run<"query", ScopeOf<C>>;
}
export interface MutationCtx<C extends Config, S = ScopeOf<C>> extends BaseCtx<C, S> {
  db: TxOf<C>;
  /** Start a run. Use `scope` to replace the caller's whole scope. */
  start<I>(workflow: WorkflowDef<I>, ...args: WorkflowArgs<NoInfer<I>, { runId?: string; scope?: ScopeOf<C> }>): Promise<{ runId: string; existing: boolean }>;
  resume<W extends WorkflowWaits>(workflow: WorkflowDef<unknown, unknown, W>, runId: string, message: ResumeMessage<NoInfer<W>>): Promise<ResumeResult>;
  cancel(workflow: WorkflowDef, runId: string): Promise<boolean>;
  /**
   * Call a query or mutation inside this same transaction, with its policy and validation:
   * `await ctx.run(availability.hold, { propertyId })`. If it fails, the whole transaction rolls back.
   */
  run: Run<"query" | "mutation", ScopeOf<C>>;
  /**
   * Queue an event. Delivered to listeners only after the transaction commits. Returns what it queued: the id, name and
   * time its listeners see as `ctx.event`, so a row you write in this transaction can carry `event.id` and a listener
   * finds it by `ctx.event.id`.
   */
  emit<I>(event: EventDef<I, unknown>, payload: I): EmittedEvent<I>;
  /**
   * Run a mutation or action once, later, as this scope: `ctx.schedule(guests.remind, { bookingId }, { at })` or
   * `{ delay: 60 * 60 * 1000 }` (milliseconds). Committed with this transaction, so a rollback never leaves one behind. Nothing to
   * keep: there's no cancel. It runs whatever happens meanwhile, so it checks that its reason still holds ("still
   * confirmed?") against your own row. `attempts`: tries in total, default 1; give an action that calls an API a few.
   * `replace: true`: a newer call to this function with the same input replaces the one still waiting (the dates of
   * `{ bookingId }` changed), like Oban's `replace`. Keep the input to ids, so it names one thing.
   */
  schedule<F extends Fn<"mutation" | "action">>(fn: F, input: FnIn<F>, options: ScheduleOptions<ScopeOf<C>>): void;
}
/** When a scheduled call runs (`at`, or `delay` in milliseconds), and how many tries it gets. */
export type ScheduleOptions<S = object> = ({ at: Date; delay?: never } | { delay: number; at?: never }) & {
  attempts?: number;
  /** `true`: the call to this function waiting with the same input (not started yet) is replaced by this one. */
  replace?: true;
  /** Its queue, one of `jobs.queues`. Default `"default"`. */
  queue?: string;
  /**
   * Who it runs as, whole, never merged, as `ctx.run` takes it: `{ scope: { kind: "system", job: "tasks.wake", organization } }`.
   * Default: this mutation's scope. The function's policy checks it when it runs.
   */
  scope?: S;
};
export interface ActionCtx<C extends Config, S = ScopeOf<C>> extends BaseCtx<C, S> {
  services: ServicesOf<C>;
  /** Call any function: `await ctx.run(bookings.confirmPaid, { bookingId })`. Each mutation you run commits on its own. */
  run: Run<Kind, ScopeOf<C>>;
  /**
   * The caller's abort signal. Pass it to `fetch(url, { signal: ctx.signal })`.
   * In a listener, it aborts when its `timeout` runs out (otherwise undefined).
   * In a workflow action step, it aborts when the turn ends, as it does when the run is cancelled or its worker loses it.
   */
  signal: AbortSignal | undefined;
  /** Use this key for provider idempotency in an action step. Other action calls get `undefined`. */
  stepId: string | undefined;
}
export interface ListenerCtx<C extends Config, O = unknown> extends ActionCtx<C> {
  event: ListenerEvent<O>;
}
/** A cron's handler's ctx: an action's, as the cron's own scope, plus the run. */
export interface CronCtx<C extends Config, S = ScopeOf<C>> extends ActionCtx<C, S> {
  cron: CronRun;
}

/**
 * Who may call a function at all: signed in, admin, staff. Sync, reads only the scope, returns exactly `true` to allow.
 * Write it as a type guard (`(s): s is Admin => ...`) to narrow `ctx.scope` in `handler`.
 * Rules about one record ("only the owner may cancel") go in `handler`, after loading it.
 */
export type Policy<S> = (scope: S) => boolean;
type Guarded<F, S> = F extends (scope: any) => scope is infer G ? G : S;
type CtxOf<C extends Config, K extends Kind, S> = K extends "query"
  ? QueryCtx<C, S>
  : K extends "mutation"
    ? MutationCtx<C, S>
    : ActionCtx<C, S>;

/** What a function without `input` gets: nothing. */
type NoInput = StandardSchemaV1<undefined, undefined>;
type Def<C extends Config, K extends Kind, IS, OS, R, P, A, Id> = {
  /**
   * Stable id, local to its module: in a `notifications` module, `id: "send"` is `notifications.send`. Jobs store it,
   * so set it before you rename the export and queued jobs keep finding this code. Defaults to the export name.
   */
  id?: Id;
  /** What callers pass, validated on every call. Leave it out when the function takes nothing. */
  input?: IS;
  /**
   * Who may call it, on every call. A type guard narrows `ctx.scope` in `handler`. Required to publish it through an
   * adapter: callers outside your server are untrusted. Leave it out when only your own code runs it.
   */
  authorize?: P & ((scope: ScopeOf<C>) => A);
  /**
   * What callers get back, checked before it leaves: unknown fields are stripped, and a published function's client
   * types come from it. Without it, the handler's return type, all of it.
   */
  output?: OS;
  meta?: MetaOf<C>;
  handler: (ctx: CtxOf<C, K, Guarded<P, ScopeOf<C>>>, input: Out<IS>) => Promise<[OS] extends [Schema] ? In<OS> : R>;
};
/**
 * One signature, not overloads, so a mistake gets one error naming the missing field ("Property 'handler' is missing")
 * instead of "No overload matches this call". Keep `output: OS` plain: `OS & Schema` makes TypeScript compare the whole
 * schema type structurally on every definition (about 10x slower to check).
 */
export type Constructor<C extends Config, K extends Kind> = <
  IS extends Schema = NoInput,
  OS extends Schema | undefined = undefined,
  R = unknown,
  P extends Policy<ScopeOf<C>> = Policy<ScopeOf<C>>,
  // `authorize`'s return type, inferred after an inline policy is typed: `never` when there's none. `P` can't tell,
  // since an inline policy takes its default.
  A extends boolean = never,
  const Id extends string | undefined = undefined,
>(
  def: Def<C, K, IS, OS, R, P, A, Id>,
) => Fn<K, In<IS>, [OS] extends [Schema] ? Out<OS> : R, [A] extends [never] ? false : true, C, NoInput extends IS ? undefined : IS, Id>;

type OtherInit = SetupError<"Defined with another init(), so it would run with this registry's scope, not its own. Define it with the init() this createRegistry came from">;
/** `createRegistry`'s modules: a function, listener or cron defined with another `init` is an error, since it would run with this one's scope. Events have no `init`. */
export type OwnModules<C extends Config, Mods> = {
  [M in keyof Mods]: { [N in keyof Mods[M]]: Mods[M][N] extends FromInit<never> ? (Mods[M][N] extends FromInit<C> ? Mods[M][N] : OtherInit) : Mods[M][N] };
};

/* ────────────────────────────────────────────────────────────────────────────
 * Database and jobs adapters
 * ──────────────────────────────────────────────────────────────────────────── */

export interface DatabaseAdapter<Db = unknown, Tx = Db> {
  /** Root handle, used by top-level queries. */
  readonly db: Db;
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  /** An adapter bound to an existing transaction (nested transactions become savepoints). Used by the test helper. */
  nest?(tx: Tx): DatabaseAdapter<Tx, Tx>;
  /** Did this transaction lose a race the database says to retry (deadlock, serialization failure)? */
  retryable?(error: unknown): boolean;
}

/** A database adapter that runs SQL: what `databaseQueue()` and `outbox(queue)` need. */
export interface SqlDatabase<Db = any, Tx = any> extends DatabaseAdapter<Db, Tx> {
  /**
   * One SQL statement (`$1` parameters on Postgres, `?` on SQLite), on the database or on a transaction of it. Resolves
   * the rows it returns. The jobs table runs through it, so any ORM that can run SQL has it.
   */
  query(client: Db | Tx, text: string, params: unknown[]): Promise<Record<string, unknown>[]>;
}

/**
 * `createRegistry({ database })`: the adapter, and how the core uses it. `transactionAttempts`: tries in total for a
 * top-level mutation whose transaction lost a race (`retryable`), each in a fresh one, like Laravel's
 * `DB::transaction(fn, attempts)`. Default 3; 1 turns it off. A job's own tries are its `attempts`.
 */
export interface DatabaseOptions<A extends DatabaseAdapter<any, any> = DatabaseAdapter<unknown, unknown>> {
  adapter: A;
  transactionAttempts?: number;
}

/** Runs one job: resolves when it's done or failed for good (acknowledge it), throws when a retry might help. */
export type RunJob = (job: Job, options?: RunJobOptions) => Promise<JobOutcome>;

export interface RunJobOptions {
  /** 1 on the first try; the adapter counts. */
  attempt?: number;
  /** Called with the error when the job fails for good, before `run` resolves `"failed"`: keep it (a failed row). */
  fail?: (error: unknown) => Promise<void>;
}

/** What a sweep did: done, failed for good, discarded (`jobs.scope.load` returned null), or put back with a backoff. */
export interface SweepResult {
  done: number;
  failed: number;
  discarded: number;
  retrying: number;
}

/** What the registry hands an adapter: run a job here, or report a failure of the adapter's own (a send that failed). */
export interface Runner {
  /** Every failure it meets is already reported to `onError`; a throw means "retry it". */
  run: RunJob;
  report(error: unknown, job: Job, attempt?: number): void;
  /** Registry-bound selection and execution for shared jobs and workflow sweeps. */
  workflowSweep?: WorkflowSweep;
}

export interface JobsAdapter {
  /** How it's set up, for messages: `"databaseQueue()"`. The core names capabilities, the adapter itself. */
  name?: string;
  /** Lets this adapter store workflow runs in the registry's SQL database. Runs use this adapter's lease and retry settings. */
  workflows?: WorkflowCapability;
  /**
   * It can run a job again after a failed try: a queue redelivers it, a table backs off. Without it (`inProcess()`),
   * `createRegistry` refuses `attempts` above 1 rather than ignore them, as it refuses a delay it can't hold.
   */
  retries?: true;
  /**
   * It runs jobs with the same `key` one at a time, in the order they were queued, like an SQS FIFO queue's message
   * groups. Without it, `createRegistry` refuses a listener with a `key`.
   */
  orders?: true;
  /**
   * It writes jobs with SQL in the mutation's transaction, through the registry's database: `createRegistry` refuses a
   * registry whose `database.adapter` doesn't run SQL (`query`), and `connect` gets it as `setup.sql`.
   */
  sql?: true;
  /**
   * It can hold a job until its `runAt` (a listener's `delay`, `ctx.schedule`): `true`, or for at most `max` milliseconds.
   * Without it (`inProcess()`), `createRegistry` refuses delayed listeners and `ctx.schedule` throws, rather than run
   * them early or lose them.
   */
  holds?: true | { max: number };
  /**
   * Can keep one waiting job per key: `enqueue` gets a call with `replace`, and a pending call with the same key
   * (`storedUniqueKey`) that hasn't started is replaced by it; a delivery with `unique` is dropped while one with the
   * same key waits. A queue that already has the message can't. Without it, `ctx.schedule` with `replace` is refused,
   * and so is `unique` on an adapter that holds jobs.
   */
  replaces?: true;
  /**
   * It runs each job right after commit, in this process (`inProcess()`): no job waits with a scope saved, so
   * `createRegistry` doesn't ask for `jobs.scope.load`. Any other adapter must have one.
   */
  runsNow?: true;
  /**
   * It keeps jobs of different queues apart: any name (`true`), or only these (a queue per binding). Without it,
   * `createRegistry` refuses `jobs.queues`; with a list, a declared queue (or `"default"`) it doesn't have.
   */
  queues?: true | readonly string[];
  /**
   * At `createRegistry`, once: take what the adapter needs from the registry (its database, for an adapter that writes
   * jobs in the mutation's transaction), and refuse a setup it can't honour.
   */
  connect?(setup: AdapterSetup): void;
  /** Receives the complete batch before commit. Stored adapters insert ordinary jobs with `tx`. */
  enqueue?(tx: unknown, jobs: Job[]): Promise<void>;
  /** After commit: run them, or hand them to a queue. A throw is reported to `onError`. */
  deliver(jobs: Job[], runner: Runner): Promise<void>;
  /** Run what's due (retries, deliveries whose runner crashed). Only adapters that store deliveries have it. */
  sweep?(runner: Runner, options?: SweepOptions): Promise<SweepResult>;
  /** Put a failed job back in line. `false` when there's no failed job with that id. Only adapters that store them. */
  retry?(id: string): Promise<boolean>;
  /** A page of failed jobs, newest first. Only adapters that store them and can filter them. */
  failed?(options: FailedQuery): Promise<{ rows: FailedRow[]; cursor: string | null }>;
  /** Delete one failed job. `false` when there's no failed job with that id: a waiting or running one is never touched. */
  forget?(id: string): Promise<boolean>;
  /**
   * For an adapter that keeps its jobs as rows and sends a queue only signals: a consumer got this job's
   * message, so run it from the rows (with a `key`, the key's next jobs, in order), recording each outcome itself.
   * `registry.jobs.run` calls it in place of running the message.
   */
  consume?(job: Job, runner: Runner): Promise<void>;
}

/**
 * What `onError` gets with a failure after commit. `job`, `attempt` and `outcome` are set when a job failed: the job
 * itself, like Laravel's `JobFailed` and Oban's exception telemetry.
 */
export interface FailureInfo {
  /** The listener, cron, function or workflow that failed, or the part of the registry (`"(jobs adapter)"`). */
  source: string;
  /** The job that failed, or that the adapter couldn't take (`"(jobs adapter)"`). */
  job?: Job;
  /** The name of the workflow that failed. */
  workflow?: string;
  /** The ID of the workflow run that failed. */
  runId?: string;
  attempt?: number;
  /** `retry`: tries are left and the adapter may run it again. `failed` and `discarded`: it's over. */
  outcome?: "retry" | "failed" | "discarded";
}

/** What `createRegistry` gives an adapter's `connect`. */
export interface AdapterSetup {
  /** The registry's `database.adapter`, when it runs SQL: always set for an adapter that declares `sql: true`. */
  sql: SqlDatabase | undefined;
  /**
   * The loops running jobs in this process (`work()`, through `registry.jobs.attach`): whether one takes `job`, so the
   * request leaves it to them instead of running it, and `wake(count)` once that many are committed.
   */
  workers: { takes(job: Job): boolean; wake(count: number): void };
}

/** What `registry.jobs.sweep` and an adapter's `sweep` take. */
export interface SweepOptions {
  /** At most this many jobs. Default 100. */
  limit?: number;
  /** Only these queues, in this order: each claim takes the first one with a job due. Default: every queue. */
  queues?: readonly string[];
}

/** A loop running jobs in this process: `registry.jobs.attach({ wake, queues })`. */
export interface LocalWorker {
  /** How many jobs just committed for it: claim them now. */
  wake(count: number): void;
  /** The queues it runs. Default: all. */
  queues?: readonly string[];
}

/**
 * A store for failed jobs, apart from the queue that runs them, like Laravel's `failed` driver. `failedJobs()`
 * keeps them in the jobs table. For adapters that keep their own, it isn't needed.
 */
export interface FailedJobs {
  /** For messages: `"failedJobs()"`. */
  name?: string;
  /** Keeps failed jobs with SQL, through the registry's database (`setup.sql`): see `JobsAdapter.sql`. */
  sql?: true;
  /** At `createRegistry`, once: take the registry's database. */
  connect?(setup: AdapterSetup): void;
  /** Keep a job that failed for good. */
  fail(job: StoredJob, error: unknown): Promise<void>;
  /** A page of failed jobs, newest first. */
  failed(query: FailedQuery): Promise<{ rows: FailedRow[]; cursor: string | null }>;
  /** Remove a failed job and return it, for `retry` to hand to the queue again. Undefined when there's none with that id. */
  take(id: string): Promise<StoredJob | undefined>;
  /** Delete a failed job. `false` when there's none with that id. */
  forget(id: string): Promise<boolean>;
}

/** One field of a stored scope a `failed({ scope })` filter matches exactly: `["organization", "id"]` and `"org_1"`. */
export interface ScopeMatch {
  path: string[];
  value: string | number | boolean | null;
}
/** What `registry.jobs.failed` asks an adapter for. The core checks and flattens the filter first. */
export interface FailedQuery {
  /** The listener, cron or function id. */
  source?: string;
  /** Every one must equal the stored scope's field at `path` (the job's `scope`, or its envelope's). */
  scope?: ScopeMatch[];
  limit: number;
  /** From the last page: where to go on. */
  cursor?: string;
}
/** A failed job as an adapter keeps it. */
export interface FailedRow {
  id: string;
  job: StoredJob;
  error: string;
  /** ISO. */
  failedAt: string;
}
/** A failed job, as `registry.jobs.failed` lists it: pass its `id` to `retry` or `forget`. */
export interface FailedJob<Stored = Record<string, unknown>> {
  id: string;
  kind: StoredJob["kind"];
  /** The listener, cron or function that failed, as in `FailureInfo`. */
  source: string;
  /** What `jobs.scope.store` saved with it. Undefined for a cron run: it has none. */
  scope: Stored | undefined;
  /** The last error, with its stack. */
  error: string;
  /** ISO. */
  failedAt: string;
  job: StoredJob;
}
export interface FailedOptions<Stored = Record<string, unknown>> {
  /** Only this listener's, cron's or function's: `"emails.send"`. */
  source?: string;
  /**
   * Only jobs whose stored scope has these values (what `jobs.scope.store` saved): `{ organizationId: "org_1" }`,
   * nested fields too. Never a cron run: it stores none. Values are strings, numbers, booleans or null.
   */
  scope?: DeepPartial<Stored>;
  /** 1 to 1000. Default 100. */
  limit?: number;
  /** The `cursor` of the page before. */
  cursor?: string;
}
export interface FailedPage<Stored = Record<string, unknown>> {
  jobs: FailedJob<Stored>[];
  /** Pass it back for the next page; null on the last one. */
  cursor: string | null;
}

/**
 * Who a job runs as, at rest. `store` picks what's saved with the job (ids, not whole objects); `load` rebuilds the
 * scope when it runs, so policies see today's roles. `load` returning null discards the job (reported to `onError`),
 * a throw retries it. By default the scope is stored as it was at emit. `store` needs `load`: listeners run as a scope,
 * not as what was saved. Every adapter but `inProcess()` keeps jobs to run later, so it needs `load`: `createRegistry` checks.
 */
/** What `jobs.scope.load` gets first: a query's ctx, without a caller yet. */
export interface LoadCtx<Db = any, Cf = any> {
  /** The registry's database, as your queries read it: in `createTestRegistry`, the test's transaction. */
  db: Db;
  config: Cf;
}

export interface JobScope<S = object, T = any, Db = any, Cf = any> {
  /** What a job keeps of the scope it was queued as: ids, as plain JSON. Sync, from the scope only. */
  store?: (scope: S) => T;
  /**
   * The scope a job runs as, rebuilt from what `store` saved with today's roles: `null` discards the job. Read through
   * `ctx.db`, as a query does, so a test's rows are visible. Write `store` first so TypeScript infers `stored`.
   */
  load?: (ctx: LoadCtx<Db, Cf>, stored: T) => S | null | Promise<S | null>;
}

/** `createRegistry({ jobs })`: where background work goes, and what every adapter applies. */
export type JobsOptions<S = object, T = any, Db = any, Cf = any> = {
  /**
   * Where failed jobs are kept when your adapter can't keep them itself (a queue on its own), like Laravel's `failed`
   * driver: `failed: failedJobs()`. `registry.jobs.failed`, `retry` and `forget` then work on it.
   */
  failed?: FailedJobs;
  /**
   * Max chain of listener → mutation → event → listener… before queueing stops, reported. Calls `ctx.schedule` runs
   * right away count too, so a function that schedules itself with no delay stops the same way. Default 8 (real chains
   * are 2 or 3).
   */
  maxEventDepth?: number;
  /**
   * Queues besides `"default"`, for listeners, crons and `ctx.schedule` (`queue: "mail"`): `queues: ["mail", "reports"]`.
   * A worker takes them in the order it lists them (`work(registry, { queues: ["mail", "default"] })`). A name not
   * declared here is refused, at `createRegistry` or at the call.
   */
  queues?: readonly string[];
  /** `inProcess()` (default), or a durable one like `databaseQueue()`. Its own options go in its factory. */
  adapter?: JobsAdapter;
  /**
   * How a job gets its scope, applied in every adapter, `inProcess()` and tests included. Required with an adapter that
   * keeps jobs to run later (`createRegistry` refuses one without `load`): such a job runs as the scope `load` rebuilds,
   * with today's roles.
   */
  scope?: JobScope<S, T, Db, Cf>;
};

export interface Call<M = unknown> {
  id: string;
  kind: Kind | "listener" | "cron";
  /** Set on a job's own run (a listener's, a cron's, a scheduled call's): which job, and which try (1 on the first). */
  job?: { id: string; attempt: number };
  /** The function's, listener's or cron's `meta` (undefined when it has none). */
  meta: M | undefined;
  /** Raw input as received (before validation). */
  input: unknown;
  scope: object;
  depth: number;
}

export interface RegistryOptions<Mods extends Record<string, object>> {
  /** One entry per module: `{ bookings, availability }` with `import * as bookings from "./bookings"`. */
  modules: Mods;
  /** `database: { adapter: drizzleAdapter(db) }`, with `transactionAttempts` when 3 isn't right. */
  database?: DatabaseOptions;
  services?: object;
  /** Settings every function reads as `ctx.config`. Plain data: it's copied and frozen. */
  config?: object;
  /** Background work: `jobs: { adapter: databaseQueue(), scope: { store, load } }`. Default: in-process, scope as-is (nothing waits). */
  jobs?: JobsOptions;
  /** Wraps every call, including ones that fail validation or authorization: logging, tracing, audit. */
  wrap?: (call: Call, next: () => Promise<unknown>) => Promise<unknown>;
  /**
   * Serverless: let listeners finish after the response. Pass the platform's global:
   * `import { waitUntil } from "cloudflare:workers"` or `import { waitUntil } from "@vercel/functions"`.
   * Without it, `run` waits for listeners, unless a worker in this process takes them (`work(registry)` on Node or Bun,
   * with `databaseQueue`): then the request answers at once.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Failures no caller waits for: jobs, and the work after commit that runs them. They never fail the caller. */
  onError?: (error: unknown, info: FailureInfo) => void;
  now?: () => Date;
}

/**
 * What runs any function as a scope: a `Caller`, or the ctx of an action, listener or cron (a mutation's or a query's
 * can't run actions). Integrations take this, so `toAITool(ctx, fn)` works inside an action.
 */
export interface CallerLike<S extends object = object> {
  /** Run any function as this caller: `await caller.run(bookings.cancel, input, { signal: request.signal })`. */
  run: <F extends Fn>(fn: F, ...args: RunArgs<F, S>) => Promise<FnOut<F>>;
}

/** A registry bound to who is calling: `const caller = registry.as(scope)`. */
export interface Caller<S extends object = object, E = AppError> extends CallerLike<S> {
  readonly scope: S;
  /**
   * Run it, and get a refusal back instead of a throw: `{ ok: true, value }` or `{ ok: false, error }`, the error typed
   * by its code (`switch (r.error.code)`). Only expected failures (`AppError`) come back; anything else still throws.
   * Handle what you need, and end with `default: throw r.error`, or a refusal you didn't handle is lost.
   */
  try<F extends Fn>(fn: F, ...args: RunArgs<F, S>): Promise<{ ok: true; value: FnOut<F> } | { ok: false; error: E }>;
}

export interface Registered {
  id: string;
  module: string;
  name: string;
}
export interface RegisteredFn extends Registered {
  fn: Fn;
  kind: Kind;
}

export interface Overrides {
  database?: DatabaseAdapter<unknown, unknown>;
  services?: object;
  /** Merged over the registry's config, section by section. */
  config?: unknown;
  adapter?: JobsAdapter;
  now?: () => Date;
  stubs?: Map<Fn, (ctx: never, input: never) => Promise<unknown>>;
  record?: (envelope: Envelope) => void;
  onError?: (error: unknown, info: FailureInfo) => void;
}

export interface RegisteredEvent extends Registered {
  event: EventDef;
}
export interface RegisteredListener extends Registered {
  listener: Listener;
  event: EventDef;
}
export interface RegisteredError extends Registered {
  error: ErrorDef<any, any, any>;
}
export interface RegisteredCron extends Registered {
  cron: Cron;
}
export interface RegisteredWorkflow extends Registered {
  workflow: WorkflowDef;
}

/**
 * `registry.jobs`: what you call from a queue consumer, a timer, a script or a staff route. Outside your functions, as
 * Laravel's queue commands are: guard the route yourself. A job a user wants again is a mutation that emits again.
 */
export interface Jobs {
  /**
   * Run one job from a queue message (consumers): `await registry.jobs.run(message.body, { attempt: message.attempts })`.
   * Resolves `"done"`, `"failed"` or `"discarded"` (acknowledge all three); throws when a retry might help and the
   * job has tries left. A `failed` job is kept by `jobs.failed`, if you have one. On an adapter that only sends
   * signals, the job runs from its row, which records how it went, and `run` resolves `"done"`.
   */
  run(job: Job, options?: { attempt?: number }): Promise<JobOutcome>;
  /**
   * Run the crons due in `at`'s minute (default now), from a timer or your platform's cron trigger:
   * `await registry.jobs.tick(new Date(controller.scheduledTime))`. Resolves the ids of the crons that were due. Each run
   * goes through your jobs adapter, and with `databaseQueue` or `outbox` a minute that's ticked twice still runs each cron once.
   */
  tick(at?: Date): Promise<string[]>;
  /**
   * Run what your adapter has due, from a cron or an interval: `await registry.jobs.sweep()`. With `databaseQueue()`, that's
   * retries whose backoff is over and jobs whose runner crashed. Adapters that keep nothing resolve zeros.
   */
  sweep(options?: SweepOptions): Promise<SweepResult>;
  /**
   * For a host that runs jobs in this process, like `work()`: requests leave their jobs due now to it (in its `queues`,
   * or all) and answer at once, and `wake(count)` tells it how many just committed, so it claims them right away rather
   * than at its next poll. Returns the detach, for its stop. Throws on a queue `jobs.queues` doesn't declare.
   */
  attach(worker: LocalWorker): () => void;
  /**
   * Put a failed job back in line with a fresh set of attempts. `false` when no failed job has that id (it's pending,
   * running, done, or never existed). Throws when your adapter keeps no jobs, like `inProcess()`.
   */
  retry(id: string): Promise<boolean>;
  /**
   * Failed jobs, newest first, a page at a time: `await registry.jobs.failed({ source: "emails.send", scope: { organizationId } })`.
   * Then `retry` or `forget` each. Pass your stored scope's type to check the filter: `failed<Stored>({ scope })`. Throws
   * when your adapter keeps none (a queue alone without `jobs.failed`).
   */
  failed<Stored = Record<string, unknown>>(options?: FailedOptions<Stored>): Promise<FailedPage<Stored>>;
  /**
   * Delete a failed job, like Laravel's `queue:forget`. `false` when no failed job has that id: a waiting or running one
   * is never touched. Throws when your adapter keeps no jobs.
   */
  forget(id: string): Promise<boolean>;
  /**
   * Run a cron now, outside its schedule, through your jobs adapter like a tick: `await registry.jobs.invoke(orders.sendDigest)`,
   * or its id from a script. `at`: the minute the run is for (`ctx.cron.scheduledAt`), default now, to redo a missed one.
   * Its own job id, so the real tick for that minute still runs. Resolves the id; throws when the hand-off fails.
   */
  invoke(cron: Cron | string, options?: { at?: Date }): Promise<string>;
}

/**
 * What `createRegistry` returns. `Cf` is your config's type, so tests can override parts of it; `Sv` your services',
 * so tests swap them by name.
 */
/** A registry's error type, what `caller.try` gives back: `AppErrorOf<typeof registry>`, for a helper that switches on codes. */
export type AppErrorOf<R> = R extends Registry<any, any, any, any, infer E> ? E : never;
/** A registry's caller type, for code that passes one around: `CallerOf<typeof registry>`. */
export type CallerOf<R> = R extends Registry<infer S, any, any, any, infer E> ? Caller<S, E> : never;
/** Every event a registry knows, `{ name, payload }` by name, to type rows that store what `emit` returned: `EventOf<typeof registry>`. */
export type EventOf<R> = R extends Registry<any, infer Mods, any, any, any> ? EventsOf<Mods>["events"] : never;

export interface Registry<S extends object = object, Mods extends Record<string, object> = Record<string, object>, Cf = unknown, Sv = unknown, E = AppError> {
  /** Bind who is calling, once per request, job or test: `const caller = registry.as(scope)`. */
  as(scope: S): Caller<S, E>;
  /** Everything you registered, with ids. Adapters and plugins read this. */
  readonly definitions: {
    readonly functions: readonly RegisteredFn[];
    readonly events: readonly RegisteredEvent[];
    readonly listeners: readonly RegisteredListener[];
    readonly crons: readonly RegisteredCron[];
    readonly workflows: readonly RegisteredWorkflow[];
    readonly errors: readonly RegisteredError[];
  };
  /** `"bookings.confirm"` for a registered function or event. Throws for anything unregistered. */
  idOf(fnOrEvent: object): string;
  /** The background work your `jobs` adapter holds. */
  readonly jobs: Jobs;
  /** Read, retry, cancel, or prune runs. */
  readonly workflows: Workflows;
  /** @internal used by `logic-sdk/testing` */
  readonly [INTERNAL]: {
    options: RegistryOptions<Mods>;
    derive(more: Overrides): Registry<S, Mods, Cf, Sv, E>;
    /** Type only: the services, so `createTestRegistry` checks the ones a test swaps. */
    readonly services?: Sv;
    /**
     * A listener's job as an emit would make it, for `t.jobs.perform`: as `scope`, or as its own `scope` when it
     * declares one.
     */
    delivery(listener: RegisteredListener, payload: unknown, scope: S | undefined): Delivery;
    /** The cron runs due in a minute, for `t.jobs.tick`; with `only`, that cron's run, due or not (`t.jobs.perform`). */
    due(at: Date, only?: string): CronJob[];
    dueWorkflows?(cutoff: number): Promise<readonly { workflow: string; runId: string; at: string | number; ms: number }[]>;
  };
}

/** The registry's internals, for `logic-sdk/testing`. */
export const INTERNAL: unique symbol = Symbol.for("logic-sdk.internal");
