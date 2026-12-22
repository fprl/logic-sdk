import { buildApplication, buildCommand, buildRouteMap, type CommandContext } from "@stricli/core";

import { ParseError } from "./analyze.ts";
import {
  CliError,
  loadProject,
  type CronInfo,
  type FnInfo,
  type ListenerInfo,
  type Project,
  type WorkflowInfo,
} from "./project.ts";
import { bold, dim, kind, paint, shape, table, where } from "./render.ts";

export interface Context extends CommandContext {
  readonly process: NodeJS.Process;
  readonly cwd: string;
}

const json = { kind: "boolean", brief: "Print JSON (for scripts and agents)", optional: true } as const;
const envFile = {
  kind: "parsed",
  parse: String,
  variadic: true,
  optional: true,
  placeholder: "path",
  brief: "Load this env file too, after .env and .env.local (repeatable)",
} as const;

/** Codes for a mistake in the command itself: exit 2. */
const USAGE = new Set(["unknown-name", "env-file-not-found"]);
const out = (ctx: Context, text: string) => ctx.process.stdout.write(text + "\n");
const print = (ctx: Context, value: unknown) => out(ctx, JSON.stringify(value, null, 2));

/** Expected failures become a diagnostic (or a JSON error with --json) and exit code 1, or 2 for bad input. */
function guarded<F extends object, A extends unknown[]>(
  func: (this: Context, flags: F, ...args: A) => Promise<unknown>,
) {
  return async function (this: Context, flags: F, ...args: A): Promise<void> {
    try {
      await func.call(this, flags, ...args);
    } catch (error) {
      const known = error instanceof ParseError ? new CliError("unreadable-registry", error.message) : error;
      if (!(known instanceof CliError)) throw error;

      this.process.exitCode = USAGE.has(known.code) ? 2 : 1;
      if ("json" in flags && flags.json) {
        print(this, { error: { code: known.code, message: known.message, fix: known.fix ?? null } });
        return;
      }

      this.process.stderr.write(
        `${paint(["red", "bold"], "✗", this.process.stderr)} ${bold(known.code)}\n  ${known.message}\n${known.fix ? `  ${paint("green", "fix:", this.process.stderr)} ${known.fix}\n` : ""}`,
      );
    }
  };
}

/** The policy as written ("member", "inline"), or "none". */
const policy = (f: { authorize: string | null }) => f.authorize ?? dim("none");
/** "tasks.assign (scope: actor)": the run, and the scope keys it changes on purpose. */
const runLabel = (e: { to: string; scope?: string[] }) => (e.scope ? `${e.to} (scope: ${e.scope.join(", ")})` : e.to);
const plainRuns = (runs: { to: string; scope?: string[] }[]) => ({
  runs: runs.map((e) => e.to),
  scopeChanges: runs.flatMap((e) => (e.scope ? [{ run: e.to, keys: e.scope }] : [])),
});

const plainCalls = (f: FnInfo | ListenerInfo | CronInfo) => ({
  emits: f.emits.map((e) => e.to),
  schedules: f.schedules.map((e) => e.to),
  workflowCalls: f.workflowCalls,
});

const plainFn = (f: FnInfo) => ({ ...f, ...plainRuns(f.runs), ...plainCalls(f), fails: f.fails.map((e) => e.to) });
/** Format runs for `show --json`. */
const plainJob = (x: ListenerInfo | CronInfo | WorkflowInfo) => ({
  ...x,
  ...plainRuns(x.runs),
  ...("emits" in x ? plainCalls(x) : {}),
});

/** The listeners an event triggers, by id. */
const listenersOf = (p: Project, eventId: string) => p.listeners.filter((l) => l.event === eventId).map((l) => l.id);

// ── list ─────────────────────────────────────────────────────────────────────
const list = buildCommand({
  docs: { brief: "List functions, listeners, crons, workflows and errors" },
  parameters: {
    flags: {
      module: { kind: "parsed", parse: String, brief: "Only this module", optional: true },
      kind: {
        kind: "enum",
        values: ["fn", "listener", "cron", "workflow", "event", "error"],
        brief: "Only this kind",
        optional: true,
      },
      json,
      envFile,
    },
  },
  func: guarded(async function (
    this: Context,
    flags: {
      module?: string;
      kind?: FnInfo["kind"] | "listener" | "cron" | "workflow" | "event" | "error";
      json?: boolean;
      envFile?: string[];
    },
  ) {
    const p = await loadProject(this.cwd, { envFiles: flags.envFile });
    const rows = [
      ...p.functions.map((f) => plainFn(f)),
      ...p.listeners.map((l) => ({
        id: l.id,
        module: l.module,
        kind: l.kind,
        authorize: null,
        description: l.description ?? `on ${l.event}`,
        event: l.event,
        ...plainCalls(l),
      })),
      ...p.crons.map((c) => ({
        ...c,
        ...plainCalls(c),
        authorize: null,
        description: [`${c.schedule} ${c.timezone}`, c.description].filter(Boolean).join(" · "),
      })),
      ...p.workflows.map((w) => {
        const names = Object.keys(w.waits);
        return {
          ...plainJob(w),
          authorize: null,
          description: [names.length && `waits for ${names.join(", ")}`, w.description].filter(Boolean).join(" · "),
        };
      }),
      ...p.errors.map((e) => ({
        id: e.id,
        module: e.module,
        kind: "error" as const,
        authorize: null,
        description: `${e.kind} · raised by ${e.raisedBy.join(", ") || "nothing"}`,
      })),
    ].filter((r) => (!flags.module || r.module === flags.module) && (!flags.kind || r.kind === flags.kind));

    const unregistered = p.unregistered.filter(
      (u) => (!flags.module || u.module === flags.module) && (!flags.kind || u.kind === flags.kind),
    );

    if (flags.json) return print(this, [...rows, ...unregistered.map((u) => ({ id: null, ...u, unregistered: true }))]);

    out(
      this,
      table(
        ["NAME", "KIND", "POLICY", "DESCRIPTION"],
        rows.map((r) => [
          bold(r.id),
          "private" in r && r.private ? `${kind(r.kind)} ${dim("private")}` : kind(r.kind),
          r.kind === "listener" || r.kind === "cron" || r.kind === "workflow" || r.kind === "error"
            ? dim("-")
            : policy(r),
          r.description ?? "",
        ]),
      ),
    );

    out(
      this,
      dim(
        `\n${rows.length} of ${p.functions.length + p.listeners.length + p.crons.length + p.workflows.length + p.errors.length} · logic-sdk show <name> for details`,
      ),
    );

    if (unregistered.length) {
      out(
        this,
        `\n${paint("yellow", "Not registered", this.process.stdout)}: no index exports ${unregistered.length === 1 ? "it, so it never runs" : "them, so they never run"}\n` +
          table(
            ["NAME", "KIND", "WHERE"],
            unregistered.map((u) => [bold(u.module ? `${u.module}.${u.name}` : u.name), kind(u.kind), where(u.at)]),
          ),
      );
    }
  }),
});

// ── show ─────────────────────────────────────────────────────────────────────
const show = buildCommand<{ json?: boolean; envFile?: string[] }, [string], Context>({
  docs: { brief: "Show one function, listener, cron, workflow, event or error" },
  parameters: {
    positional: { kind: "tuple", parameters: [{ brief: "e.g. bookings.confirm", parse: String, placeholder: "name" }] },
    flags: { json, envFile },
  },
  func: guarded(async function (this: Context, flags: { json?: boolean; envFile?: string[] }, name: string) {
    const p = await loadProject(this.cwd, { envFiles: flags.envFile });
    const fn = p.functions.find((f) => f.id === name);
    const listener = p.listeners.find((l) => l.id === name);
    const cron = p.crons.find((c) => c.id === name);
    const workflow = p.workflows.find((w) => w.id === name);
    const event = p.events.find((e) => e.id === name);
    const error = p.errors.find((e) => e.id === name);
    if (!fn && !listener && !cron && !workflow && !event && !error) throw unknownName(p, name);

    if (flags.json) {
      if (fn) return print(this, plainFn(fn));

      const job = listener ?? cron ?? workflow;
      if (job) return print(this, plainJob(job));

      return print(this, event ?? error);
    }

    const lines: string[] = [];
    const row = (label: string, value: string) => lines.push(`${dim(label.padEnd(12))}${value}`);

    if (fn) {
      lines.push(
        `${bold(fn.id)}  ${kind(fn.kind)}${fn.private ? `  ${dim("private: only its module's own code runs it")}` : ""}`,
      );

      lines.push(...(fn.description ? [fn.description] : []), dim(where(fn.at)), "");
      row("policy", fn.authorize ?? dim("none (no authorize)"));
      if (fn.private) row("schemas", dim("not read for a private function (the CLI only reads its source)"));
      else {
        // declared, but zod can't say it as JSON Schema: a Date, a transform
        const unshown = dim("declared, but not expressible as JSON Schema (a Date or a transform in it)");
        if (!fn.takesInput) row("input", dim("none"));
        else row("input", fn.input ? shape(fn.input) : unshown);
        if (!fn.declaresOutput) row("output", dim("not declared (the handler's type)"));
        else row("output", fn.output ? shape(fn.output) : unshown);
      }

      if (fn.checks.length) row("checks", fn.checks.join(", "));
      if (fn.config.length) row("config", fn.config[0] === "*" ? "all of it (passed on whole)" : fn.config.join(", "));
      if (fn.runs.length) row("runs", fn.runs.map(runLabel).join(", "));

      for (const e of fn.emits) {
        row("emits", `${e.to} ${dim("→")} ${listenersOf(p, e.to).join(", ") || dim("no listeners")}`);
      }

      if (fn.schedules.length) row("schedules", fn.schedules.map((e) => e.to).join(", "));

      // its own errors, then what the functions it runs raise, one a line, then its built-ins
      const own = fn.failsWith.filter((x) => !x.via && !x.builtIn).map((x) => x.code);
      const builtIn = fn.failsWith.filter((x) => !x.via && x.builtIn).map((x) => x.code);
      const fails = [
        ...(own.length ? [own.join(", ")] : []),
        ...fn.failsWith.filter((x) => x.via).map((x) => `${x.code}  ${dim("via")} ${x.via}`),
        ...(builtIn.length ? [builtIn.join(", ")] : []),
      ];

      fails.forEach((line, i) => (i ? lines.push(" ".repeat(12) + line) : row("fails with", line)));
      row("called by", fn.calledBy.join(", ") || dim("nothing in this app (an entry point)"));
      if (fn.meta) row("meta", JSON.stringify(fn.meta));
    } else if (listener) {
      lines.push(
        `${bold(listener.id)}  ${kind("listener")}`,
        ...(listener.description ? [listener.description] : []),
        dim(where(listener.at)),
        "",
      );

      row("on", listener.event);
      if (listener.conditional) row("when", "only events its condition lets through");
      if (listener.runs.length) row("runs", listener.runs.map(runLabel).join(", "));
    } else if (cron) {
      lines.push(
        `${bold(cron.id)}  ${kind("cron")}`,
        ...(cron.description ? [cron.description] : []),
        dim(where(cron.at)),
        "",
      );

      row("schedule", `${cron.schedule} ${dim(cron.timezone)}`);
      if (cron.runs.length) row("runs", cron.runs.map(runLabel).join(", "));
    } else if (workflow) {
      lines.push(
        `${bold(workflow.id)}  ${kind("workflow")}`,
        ...(workflow.description ? [workflow.description] : []),
        dim(where(workflow.at)),
        "",
      );

      row("module", workflow.module);
      if (!workflow.takesInput) row("input", dim("none"));
      else row("input", workflow.input ? shape(workflow.input) : dim("No JSON Schema"));

      const waits = Object.entries(workflow.waits);
      if (!waits.length) row("waits", dim("none"));

      for (const [name, schema] of waits) row("wait", `${name} ${schema ? shape(schema) : dim("No JSON Schema")}`);
      if (workflow.runs.length) row("runs", workflow.runs.map((edge) => edge.to).join(", "));
    } else if (event) {
      lines.push(`${bold(event.id)}  ${dim("event")}`, "");
      row("emitted by", event.emittedBy.join(", ") || dim("nothing"));
      row("listeners", event.listeners.join(", ") || dim("none"));
    } else if (error) {
      lines.push(`${bold(error.id)}  ${kind("error")}`, "");
      row("kind", error.kind);
      row("raised by", error.raisedBy.join(", ") || dim("nothing"));
    }

    const job = listener ?? cron;
    if (job) {
      for (const e of job.emits) {
        row("emits", `${e.to} ${dim("→")} ${listenersOf(p, e.to).join(", ") || dim("no listeners")}`);
      }

      if (job.schedules.length) row("schedules", job.schedules.map((e) => e.to).join(", "));

      for (const e of job.workflowCalls) row(e.type, e.to);
    }

    out(this, lines.join("\n"));
  }),
});

// ── graph ────────────────────────────────────────────────────────────────────
type GraphFormat = "text" | "mermaid" | "json";
type GraphEdge = {
  from: string;
  to: string;
  type: "runs" | "triggers" | "emits" | "schedules" | "starts" | "resumes" | "cancels";
};
/** What `--module` keeps: every edge touching the module, and whether an id is in it (everything without the flag). */
type GraphView = { module?: string; touches: (id: string) => boolean; shown: GraphEdge[] };

const graph = buildCommand<{ module?: string; format: GraphFormat; envFile?: string[] }, [], Context>({
  docs: { brief: "Show function, event and workflow links" },
  parameters: {
    flags: {
      module: { kind: "parsed", parse: String, brief: "Only this module and what it touches", optional: true },
      format: { kind: "enum", values: ["text", "mermaid", "json"], brief: "Output format", default: "text" },
      envFile,
    },
  },
  func: guarded(async function (this: Context, flags: { module?: string; format: GraphFormat; envFile?: string[] }) {
    const p = await loadProject(this.cwd, { envFiles: flags.envFile });
    const touches = (id: string) => !flags.module || id.startsWith(flags.module + ".");
    const view: GraphView = {
      module: flags.module,
      touches,
      shown: edgesOf(p).filter((e) => touches(e.from) || touches(e.to)),
    };

    if (flags.format === "json") return print(this, graphJson(p, view));

    out(this, flags.format === "mermaid" ? graphMermaid(p, view) : graphText(p, view));
  }),
});

function edgesOf(p: Project): GraphEdge[] {
  const callers = [...p.functions, ...p.listeners, ...p.crons];
  return [
    ...[...callers, ...p.workflows].flatMap((f) =>
      f.runs.map((e) => ({ from: f.id, to: e.to, type: "runs" as const })),
    ),
    ...p.listeners.map((l) => ({ from: l.event, to: l.id, type: "triggers" as const })),
    ...callers.flatMap((f) => [
      ...f.emits.map((e) => ({ from: f.id, to: e.to, type: "emits" as const })),
      ...f.schedules.map((e) => ({ from: f.id, to: e.to, type: "schedules" as const })),
      ...f.workflowCalls.map(({ to, type }) => ({ from: f.id, to, type })),
    ]),
  ];
}

function graphJson(p: Project, { touches, shown }: GraphView) {
  return {
    nodes: [
      ...p.functions.map((f) => ({ id: f.id, kind: f.kind, authorize: f.authorize })),
      ...p.listeners.map((l) => ({ id: l.id, kind: l.kind })),
      ...p.crons.map((c) => ({ id: c.id, kind: c.kind, schedule: c.schedule, timezone: c.timezone })),
      ...p.events.map((e) => ({ id: e.id, kind: "event" })),
      ...p.workflows.map((w) => ({ id: w.id, kind: w.kind })),
    ].filter((n) => touches(n.id) || shown.some((e) => e.from === n.id || e.to === n.id)),
    edges: shown,
  };
}

function graphMermaid(p: Project, { module, touches, shown }: GraphView): string {
  const id = (s: string) => s.replace(/[^\w]/g, "_");
  const lines = ["flowchart LR"];
  for (const m of p.modules.filter(
    (m) => !module || m === module || shown.some((e) => e.from.startsWith(m + ".") || e.to.startsWith(m + ".")),
  )) {
    lines.push(`  subgraph ${m}`);
    for (const f of p.functions.filter((f) => f.module === m)) lines.push(`    ${id(f.id)}["${f.name}"]`);
    for (const l of p.listeners.filter((l) => l.module === m)) lines.push(`    ${id(l.id)}(["${l.id.split(".")[1]}"])`);
    for (const c of p.crons.filter((c) => c.module === m)) lines.push(`    ${id(c.id)}{{"${c.name} · ${c.schedule}"}}`);
    for (const w of p.workflows.filter((w) => w.module === m)) lines.push(`    ${id(w.id)}{{"${w.name}"}}`);
    lines.push("  end");
  }

  for (const e of shown.filter((e) => e.type === "runs")) lines.push(`  ${id(e.from)} --> ${id(e.to)}`);
  for (const e of shown.filter((e) => e.type !== "runs" && e.type !== "emits" && e.type !== "triggers")) {
    lines.push(`  ${id(e.from)} -->|${e.type}| ${id(e.to)}`);
  }

  for (const f of [...p.functions, ...p.listeners, ...p.crons]) {
    for (const ev of f.emits) {
      for (const l of p.listeners.filter((l) => l.event === ev.to)) {
        if (touches(f.id) || touches(l.id)) lines.push(`  ${id(f.id)} -. ${ev.to} .-> ${id(l.id)}`);
      }
    }
  }

  return lines.join("\n");
}

/** Show each module and its edges as a tree. */
function graphText(p: Project, { module }: GraphView): string {
  const blocks: string[] = [];
  for (const m of p.modules.filter((m) => !module || m === module)) {
    const members: (FnInfo | ListenerInfo | CronInfo | WorkflowInfo)[] = [
      ...p.functions.filter((f) => f.module === m),
      ...p.listeners.filter((l) => l.module === m),
      ...p.crons.filter((c) => c.module === m),
      ...p.workflows.filter((w) => w.module === m),
    ];

    const width = Math.max(...members.map((f) => f.id.length - m.length - 1));
    const kindWidth = Math.max(...members.map((f) => f.kind.length));
    const lines = [bold(m)];
    members.forEach((f, i) => {
      const last = i === members.length - 1;
      const branch = dim(last ? "└─ " : "├─ ");
      const rest = dim(last ? "   " : "│  ");
      const head = `${f.id.slice(m.length + 1).padEnd(width)}  ${kind(f.kind)}${" ".repeat(kindWidth - f.kind.length)}`;
      const details: string[] = [];
      if (f.kind === "listener") details.push(`${dim("on")} ${f.event}`);
      if (f.kind === "cron") details.push(`${dim("at")} ${f.schedule} ${dim(f.timezone)}`);
      if (f.runs.length) details.push(`${dim("runs")} ${f.runs.map(runLabel).join(", ")}`);
      if ("workflowCalls" in f) {
        for (const e of f.emits) {
          details.push(`${dim("emits")} ${e.to} ${dim("→")} ${listenersOf(p, e.to).join(", ") || dim("no listeners")}`);
        }

        for (const e of f.workflowCalls) details.push(`${dim(e.type)} ${e.to}`);
        if (f.schedules.length) details.push(`${dim("schedules")} ${f.schedules.map((e) => e.to).join(", ")}`);
      }

      lines.push(`${branch}${head}${details.length ? "  " + details[0] : ""}`.trimEnd());
      for (const d of details.slice(1)) lines.push(`${rest}${" ".repeat(width + kindWidth + 4)}${d}`);
    });

    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n\n");
}

function unknownName(p: Project, name: string) {
  const names = [
    ...p.functions.map((f) => f.id),
    ...p.listeners.map((l) => l.id),
    ...p.crons.map((c) => c.id),
    ...p.workflows.map((w) => w.id),
    ...p.events.map((e) => e.id),
    ...p.errors.map((e) => e.id),
  ];

  const close = names.filter((n) => n.includes(name) || name.includes(n.split(".")[1] ?? "")).slice(0, 3);
  return new CliError(
    "unknown-name",
    `No definition has the name "${name}".`,
    close.length ? `Did you mean ${close.join(", ")}?` : "Run logic-sdk list to see every name.",
  );
}

export const app = buildApplication(
  buildRouteMap({
    routes: { list, show, graph },
    docs: { brief: "List, inspect and graph an app built with logic-sdk" },
  }),
  { name: "logic-sdk", scanner: { caseStyle: "allow-kebab-for-camel" } },
);
