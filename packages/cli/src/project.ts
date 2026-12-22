import { createJiti } from "jiti";
import type * as Core from "logic-sdk";
// Loads an app built with logic-sdk: its modules through jiti (the real objects), plus what the source says (analyze.ts).
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

import { analyze, type BuiltIn, type DefinerKind, type Edge, type Loc, type WorkflowEdge } from "./analyze.ts";

export interface FnInfo {
  /** The registry's id. A private function has none: `files.(private) record`, its name in traces plus its variable name, or `files.<id>` when it sets `id`. */
  id: string;
  /** Its module's index doesn't export it: only `ctx.run` from that module's own code runs it. */
  private: boolean;
  module: string;
  name: string;
  kind: "fn";
  description: string | null; // the JSDoc above it, first paragraph
  authorize: string | null; // the policy as written in source ("member"), "inline", or null without authorize
  takesInput: boolean; // false: declared without `input`, so it's called as run(fn)
  declaresOutput: boolean; // `output` set; its schema is null when it can't be shown as JSON Schema (a Date, a transform)
  input: JsonSchema | null;
  output: JsonSchema | null;
  meta: unknown;
  at: Loc | null;
  runs: Edge[];
  workflowCalls: WorkflowEdge[];
  emits: Edge[];
  schedules: Edge[];
  fails: Edge[]; // the errors it raises itself (ctx.error); what it runs can raise more
  /** Every code a call to it can fail with: its own errors, then what the functions it runs raise, then its built-ins. */
  failsWith: Failure[];
  checks: string[]; // can*(...) record checks in its body or this module's helpers it calls
  config: string[]; // ctx.config keys it reads ("orders.maxItems"), in its body or this module's helpers it calls
  calledBy: string[];
}
/** One code a call can fail with, and the function it's raised in when that's one it runs (null: its own). */
export interface Failure {
  code: string; // "bookings.notPending", "bookings.confirm.forbidden"
  via: string | null;
  builtIn: boolean; // forbidden, invalidInput or notFound: the library raises it, no error() defines it
}
export interface ListenerInfo {
  id: string;
  module: string;
  /** The export name: how the source refers to it (the id can differ). */
  name: string;
  kind: "listener";
  event: string;
  /** It has a `when`: some events of its kind get no job for it. */
  conditional: boolean;
  description: string | null;
  at: Loc | null;
  runs: Edge[];
  emits: Edge[];
  schedules: Edge[];
  workflowCalls: WorkflowEdge[];
}
export interface CronInfo {
  id: string;
  module: string;
  name: string;
  kind: "cron";
  schedule: string;
  timezone: string;
  description: string | null;
  at: Loc | null;
  /** What its handler runs, read from the source like a listener's. */
  runs: Edge[];
  emits: Edge[];
  schedules: Edge[];
  workflowCalls: WorkflowEdge[];
}
export interface WorkflowInfo {
  id: string;
  module: string;
  name: string;
  kind: "workflow";
  description: string | null;
  at: Loc | null;
  takesInput: boolean;
  input: JsonSchema | null;
  waits: Record<string, JsonSchema | null>;
  runs: Edge[];
}
export interface EventInfo {
  id: string;
  module: string;
  /** The export name: how the source refers to it (the id can differ). */
  name: string;
  emittedBy: string[];
  listeners: string[];
}
/** An error a module defines (`error(...)`): its kind, and what raises it. */
export interface ErrorInfo {
  id: string;
  module: string;
  name: string;
  kind: string; // what it means to a caller: "rejected", "conflict", …
  raisedBy: string[];
}
export type JsonSchema = Record<string, any>;
/**
 * A definition that no module registers or uses.
 */
export interface UnregisteredInfo {
  module: string | null; // null: in no module's folder
  name: string;
  kind: DefinerKind;
  description: string | null;
  at: Loc;
}
export interface Project {
  root: string;
  modules: string[];
  functions: FnInfo[];
  listeners: ListenerInfo[];
  crons: CronInfo[];
  workflows: WorkflowInfo[];
  events: EventInfo[];
  errors: ErrorInfo[];
  unregistered: UnregisteredInfo[];
}

/** An expected failure: printed as a diagnostic, exit code 1 (or 2 for usage). */
export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly fix?: string,
  ) {
    super(message);
  }
}

const DEFAULT_REGISTRY = "src/logic/registry.ts";

/** `src/logic/registry.ts`, unless package.json says otherwise: `"logic-sdk": { "registry": "lib/registry.ts" }`. */
function registryPath(root: string) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    return pkg["logic-sdk"]?.registry ?? DEFAULT_REGISTRY;
  } catch {
    return DEFAULT_REGISTRY;
  }
}

function jsonSchemaOf(schema: any, direction: "input" | "output"): JsonSchema | null {
  try {
    return schema?.["~standard"]?.jsonSchema?.[direction]({ target: "draft-2020-12" }) ?? null;
  } catch {
    return null; // a schema that can't be expressed as JSON Schema (e.g. a transform): shown as unknown
  }
}

/**
 * The app's env files, as Vite and `node --env-file` read them: `.env`, `.env.local`, then each `--env-file`, a later
 * file winning. A variable already set (the shell, CI) wins over all of them. Returns the files read, as given.
 */
function loadEnv(root: string, extra: readonly string[]): string[] {
  const missing = extra.find((f) => !existsSync(resolve(root, f)));
  if (missing) {
    throw new CliError(
      "env-file-not-found",
      `No env file at ${missing}.`,
      "Check the path: --env-file is read from where you run logic-sdk.",
    );
  }

  const files = [...[".env", ".env.local"].filter((f) => existsSync(join(root, f))), ...extra];
  const values: Record<string, string | undefined> = {};
  for (const f of files) Object.assign(values, parseEnv(readFileSync(resolve(root, f), "utf8")));
  for (const [key, value] of Object.entries(values)) {
    if (process.env[key] === undefined && value !== undefined) process.env[key] = value;
  }

  return files;
}

export async function loadProject(root: string, options: { envFiles?: readonly string[] } = {}): Promise<Project> {
  const registry = registryPath(root);
  const registryFile = join(root, registry);
  if (!existsSync(registryFile)) {
    throw new CliError(
      "no-registry",
      `No ${registry} in ${root}.`,
      `Run logic-sdk from your app's root. If your registry lives elsewhere, point to it in package.json: "logic-sdk": { "registry": "lib/registry.ts" }.`,
    );
  }

  const envFiles = loadEnv(root, options.envFiles ?? []);
  const source = analyze(root, registryFile);
  const jiti = createJiti(pathToFileURL(registryFile).href, { interopDefault: true, tsconfigPaths: true });

  /** Importing the app runs its top-level code: when that throws, say where, not a raw stack trace. */
  const load = async (spec: string) => {
    try {
      return await jiti.import<Record<string, any>>(spec);
    } catch (error) {
      const e = error instanceof Error ? error : new Error(String(error)); // top-level code can throw anything
      const frame = e.stack?.split("\n").find((l) => l.includes(root) && !l.includes("node_modules"));
      const where = frame?.match(/(\/[^():\s]+):(\d+):(\d+)/);
      throw new CliError(
        "app-load-failed",
        `Loading your app failed: ${e.message}${where ? ` (${relative(root, where[1]!)}:${where[2]}:${where[3]})` : ""}`,
        "Fix that error first. The CLI imports your modules the same way your app does, without connecting to anything. " +
          (envFiles.length ? `It loaded ${envFiles.join(", ")}` : "It found no .env or .env.local here") +
          "; for the variables your app reads from another file, pass --env-file <path>.",
      );
    }
  };

  // The app's own logic-sdk, so the CLI reads modules with the version the app runs.
  const core = (await load("logic-sdk")) as typeof Core; // SAFETY: the peer range pins the app's logic-sdk to this CLI's

  const modules: Record<string, object> = {};
  for (const [key, { entry }] of Object.entries(source.modules)) modules[key] = await load(entry);
  const described = core.describeModules(modules);

  // Source is keyed by `<module>.<export>`; ids can differ when a definition sets its own `id`.
  const workflowDefs = described.workflows;
  const errorDefs = described.errors;
  const idByExport = new Map<string, string>();
  for (const d of [
    ...described.functions,
    ...described.events,
    ...described.listeners,
    ...described.crons,
    ...workflowDefs,
    ...errorDefs,
  ]) {
    idByExport.set(`${d.module}.${d.name}`, d.id);
  }

  const real = <E extends { to: string }>(edges: E[]) => edges.map((e) => ({ ...e, to: idByExport.get(e.to) ?? e.to }));
  const src = (d: { module: string; name: string }) => source.fns.get(`${d.module}.${d.name}`);
  const builtIns = new Map<string, BuiltIn[]>(); // a function's id → the ctx.error.notFound() and deny() it calls
  const functions: FnInfo[] = described.functions.map((f) => {
    const s = src(f);
    builtIns.set(f.id, s?.builtIns ?? []);
    return {
      id: f.id,
      private: false,
      module: f.module,
      name: f.name,
      kind: "fn",
      description: s?.doc ?? null,
      // the name as written in source; else the function's own name (`const member = …` names it), else "inline"
      authorize: f.fn.authorize ? (s?.authorize ?? (f.fn.authorize.name || "inline")) : null,
      takesInput: f.fn.input !== undefined,
      declaresOutput: f.fn.output !== undefined,
      input: f.fn.input ? jsonSchemaOf(f.fn.input, "input") : null,
      output: f.fn.output ? jsonSchemaOf(f.fn.output, "output") : null,
      meta: f.fn.meta ?? null,
      at: s?.at ?? null,
      runs: real(s?.runs ?? []),
      workflowCalls: real(s?.workflowCalls ?? []),
      emits: real(s?.emits ?? []),
      schedules: real(s?.schedules ?? []),
      fails: real(s?.fails ?? []),
      failsWith: [],
      checks: s?.checks ?? [],
      config: s?.config ?? [],
      calledBy: [],
    };
  });

  // private functions: only what the source says (their schemas would need the file loaded, and one may not be exported from it)
  for (const p of source.privates) {
    builtIns.set(p.key, p.builtIns);
    functions.push({
      id: p.key,
      private: true,
      module: p.module,
      name: p.name,
      kind: "fn",
      description: p.doc ?? null,
      authorize: p.authorize ?? null,
      takesInput: p.takesInput,
      declaresOutput: p.declaresOutput,
      input: null,
      output: null,
      meta: null,
      at: p.at,
      runs: real(p.runs),
      workflowCalls: real(p.workflowCalls),
      emits: real(p.emits),
      schedules: real(p.schedules),
      fails: real(p.fails),
      failsWith: [],
      checks: p.checks,
      config: p.config,
      calledBy: [],
    });
  }

  const unregistered: UnregisteredInfo[] = source.unregistered.map((u) => ({
    module: u.module,
    name: u.name,
    kind: u.kind,
    description: u.doc ?? null,
    at: u.at,
  }));

  const listeners: ListenerInfo[] = described.listeners.map((l) => ({
    id: l.id,
    module: l.module,
    name: l.name,
    event: described.ids.get(l.event) ?? "(unknown)",
    conditional: l.listener.when !== undefined,
    description: src(l)?.doc ?? null,
    at: src(l)?.at ?? null,
    runs: real(src(l)?.runs ?? []),
    emits: real(src(l)?.emits ?? []),
    schedules: real(src(l)?.schedules ?? []),
    workflowCalls: real(src(l)?.workflowCalls ?? []),
    kind: "listener",
  }));

  const crons: CronInfo[] = described.crons.map((c) => ({
    id: c.id,
    module: c.module,
    name: c.name,
    schedule: c.cron.schedule,
    timezone: c.cron.timezone ?? "UTC",
    description: src(c)?.doc ?? null,
    at: src(c)?.at ?? null,
    runs: real(src(c)?.runs ?? []),
    emits: real(src(c)?.emits ?? []),
    schedules: real(src(c)?.schedules ?? []),
    workflowCalls: real(src(c)?.workflowCalls ?? []),
    kind: "cron", // last: `list --json` prints a cron's keys in this order
  }));

  const workflows: WorkflowInfo[] = workflowDefs.map((d) => ({
    id: d.id,
    module: d.module,
    name: d.name,
    description: src(d)?.doc ?? null,
    at: src(d)?.at ?? null,
    takesInput: d.workflow.input !== undefined,
    input: jsonSchemaOf(d.workflow.input, "input"),
    waits: Object.fromEntries(
      Object.entries(d.workflow.waits ?? {}).map(([name, schema]) => [name, jsonSchemaOf(schema, "input")]),
    ),
    runs: real(src(d)?.runs ?? []),
    kind: "workflow",
  }));

  const byId = new Map(functions.map((f) => [f.id, f]));
  const callers = [...functions, ...listeners, ...crons];
  for (const caller of [...callers, ...workflows]) {
    for (const edge of [...caller.runs, ...("schedules" in caller ? caller.schedules : [])]) {
      const callee = byId.get(edge.to);
      if (callee && !callee.calledBy.includes(caller.id)) callee.calledBy.push(caller.id);
    }
  }

  for (const f of functions) f.failsWith = failuresOf(f, byId, builtIns);

  const events: EventInfo[] = described.events.map((e) => ({
    id: e.id,
    module: e.module,
    name: e.name,
    emittedBy: callers.filter((f) => f.emits.some((x) => x.to === e.id)).map((f) => f.id),
    listeners: listeners.filter((l) => l.event === e.id).map((l) => l.id),
  }));

  const raisers = [
    ...functions.map((f) => ({ id: f.id, fails: f.fails })),
    ...[...described.listeners, ...described.crons, ...workflowDefs].map((x) => ({
      id: x.id,
      fails: real(src(x)?.fails ?? []),
    })),
  ];

  const errors: ErrorInfo[] = errorDefs.map((e) => ({
    id: e.id,
    module: e.module,
    name: e.name,
    kind: e.error.errorKind,
    raisedBy: raisers.filter((r) => r.fails.some((x) => x.to === e.id)).map((r) => r.id),
  }));

  return {
    root,
    modules: Object.keys(modules),
    functions,
    listeners,
    crons,
    workflows,
    events,
    errors,
    unregistered,
  };
}

/** What a refused policy or `ctx.error.deny()` raises, as the library names it: `files.forbidden` for an unnamed private function. */
const forbiddenOf = (f: FnInfo) =>
  f.private && f.id.startsWith(`${f.module}.(private) `) ? `${f.module}.forbidden` : `${f.id}.forbidden`;

/**
 * Every code a call to `f` can fail with. Errors cross `ctx.run`, so what the functions it runs raise (transitively)
 * is listed `via` the one that raises it. A nested call's bad input isn't: it's a bug in our own code (a plain Error),
 * not a refusal; nor a private function's own, since only nested calls reach it.
 */
function failuresOf(f: FnInfo, byId: Map<string, FnInfo>, builtIns: Map<string, BuiltIn[]>): Failure[] {
  /** The built-ins a call meets in order: its policy (or a deny), its input, then a notFound in its handler. */
  const ownBuiltIns = (g: FnInfo, input: boolean) => [
    ...(g.authorize || builtIns.get(g.id)?.includes("deny") ? [forbiddenOf(g)] : []),
    ...(input && g.takesInput && !g.private ? [`${g.id}.invalidInput`] : []),
    ...(builtIns.get(g.id)?.includes("notFound") ? [`${g.module}.notFound`] : []),
  ];

  const own: Failure[] = [...new Set(f.fails.map((e) => e.to))].map((code) => ({ code, via: null, builtIn: false }));
  const last: Failure[] = ownBuiltIns(f, true).map((code) => ({ code, via: null, builtIn: true }));
  const listed = new Set([...own, ...last].map((x) => x.code));
  const nested: Failure[] = [];
  const add = (code: string, via: string, builtIn: boolean) => {
    if (code === "(dynamic)" || listed.has(code)) return;
    listed.add(code);
    nested.push({ code, via, builtIn });
  };

  // breadth first, so a code shows via the nearest function that raises it; `seen` guards against cycles
  const seen = new Set([f.id]);
  const queue = f.runs.map((e) => e.to);
  while (queue.length) {
    const id = queue.shift()!;
    const g = byId.get(id);
    if (seen.has(id) || !g) continue;
    seen.add(id);
    for (const e of g.fails) add(e.to, g.id, false);
    for (const code of ownBuiltIns(g, false)) add(code, g.id, true);
    queue.push(...g.runs.map((e) => e.to));
  }

  return [...own, ...nested, ...last];
}
