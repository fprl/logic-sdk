import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The real entry point: the `logic-sdk` command from the main package, which loads this CLI.
const bin = fileURLToPath(new URL("../../logic-sdk/bin/logic-sdk.js", import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const app = fixture("app"); // policies, a run across modules, an event with emitters and listeners, a cron

/** Runs the built CLI with Node, piped, the way a script or an agent would. */
function cli(cwd: string, ...args: string[]) {
  const r = spawnSync("node", [bin, ...args], { cwd, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
}

test("list: definitions with kind and policy", () => {
  const rows = cli(app, "list", "--json").json();
  expect(rows).toContainEqual(expect.objectContaining({ id: "orders.confirm", kind: "fn", authorize: "staff" }));
  expect(rows).toContainEqual(expect.objectContaining({ id: "stock.hold", kind: "fn", authorize: null }));
  expect(rows).toContainEqual(
    expect.objectContaining({ id: "mail.sendReceipt", kind: "listener", event: "orders.confirmed" }),
  );
});

test("list finds unregistered definitions beside an imported modules list", () => {
  const rows = cli(fixture("app-without-mail"), "list", "--kind", "listener", "--json").json();
  expect(rows).toContainEqual(expect.objectContaining({ name: "sendReceipt", kind: "listener", unregistered: true }));
});

test("descriptions come from the JSDoc above each export: its first paragraph, on one line", () => {
  const rows: { id: string; description: string | null }[] = cli(app, "list", "--json").json();
  const of = (id: string) => rows.find((r) => r.id === id)?.description;
  expect(of("stock.hold")).toEqual("Hold stock for an order"); // not the "Internal…" paragraph below it
  expect(of("mail.sendReceipt")).toEqual("Email the customer a receipt when their order is confirmed"); // listeners too
  expect(cli(app, "show", "stock.hold", "--json").json().description).toEqual("Hold stock for an order");
  expect(cli(app, "show", "mail.sendReceipt").out).toContain(
    "Email the customer a receipt when their order is confirmed",
  );
});

test("list filters by module and kind", () => {
  const ids = cli(app, "list", "--module", "orders", "--kind", "fn", "--json")
    .json()
    .map((r: { id: string }) => r.id);

  expect(ids.sort()).toEqual([
    "orders.(private) confirmPaid",
    "orders.cancelPayment",
    "orders.checkout",
    "orders.confirm",
    "orders.recordPayment",
    "orders.startPayment",
    "orders.toShip",
  ]);
});

test("show: schemas from the registry, edges from the source (through this module's helpers too)", () => {
  const fn = cli(app, "show", "orders.confirm", "--json").json();
  expect(fn.input.properties.orderId).toMatchObject({ type: "string", format: "uuid" });
  expect(fn.output.properties).not.toHaveProperty("accountId");
  expect(fn.runs).toEqual(["stock.hold"]); // in confirmOrder(ctx, db, id), a data.ts helper
  expect(fn.emits).toEqual(["orders.confirmed"]);
  expect(fn.calledBy).toEqual(["orders.awaitPayment"]);
  expect(fn.failsWith).toContainEqual({ code: "orders.notFound", via: null, builtIn: true });
  expect(cli(app, "show", "orders.startPayment", "--json").json()).toMatchObject({
    runs: ["stock.hold"],
    workflowCalls: [{ to: "orders.awaitPayment", type: "starts" }],
  });

  expect(cli(app, "show", "orders.(private) confirmPaid", "--json").json()).toMatchObject({
    private: true,
    calledBy: ["orders.checkout"],
  });

  expect(fn.at).toMatchObject({ file: "src/orders/mutations.ts" });
});

test("show an event: who emits it and who listens", () => {
  expect(cli(app, "show", "orders.confirmed", "--json").json()).toEqual({
    id: "orders.confirmed",
    module: "orders",
    name: "confirmed",
    emittedBy: ["orders.confirm", "orders.(private) confirmPaid"],
    listeners: ["mail.alertStaff", "mail.sendReceipt"],
  });
});

test("graph: runs, emits and triggers, as JSON or Mermaid", () => {
  const { edges } = cli(app, "graph", "--format", "json").json();
  expect(edges).toContainEqual({ from: "orders.checkout", to: "orders.(private) confirmPaid", type: "runs" });
  expect(edges).toContainEqual({ from: "orders.confirm", to: "orders.confirmed", type: "emits" });
  expect(edges).toContainEqual({ from: "orders.startPayment", to: "stock.hold", type: "runs" });
  expect(edges).toContainEqual({ from: "orders.confirmed", to: "mail.sendReceipt", type: "triggers" });
  const mermaid = cli(app, "graph", "--format", "mermaid").out;
  expect(mermaid.startsWith("flowchart LR")).toBe(true);
  expect(mermaid).toContain("orders_confirm -. orders.confirmed .-> mail_sendReceipt");
});

test("list: a workflow row names its waits and the kind filter selects it", () => {
  const rows = cli(app, "list", "--kind", "workflow", "--json").json();
  expect(rows).toEqual([expect.objectContaining({ id: "orders.awaitPayment", kind: "workflow", authorize: null })]);
  const output = cli(app, "list", "--kind", "workflow").out;
  expect(output).toContain("waits for paid");
  expect(output).toContain("Confirm an order when its payment arrives");
});

test("show: a workflow has a source, input, wait schemas and step targets", () => {
  const wf = cli(app, "show", "orders.awaitPayment", "--json").json();
  expect(wf).toMatchObject({
    kind: "workflow",
    module: "orders",
    at: { file: "src/orders/workflows.ts" },
    input: { properties: { orderId: { type: "string", format: "uuid" } } },
    waits: { paid: { properties: { chargeId: { type: "string" } } } },
    runs: ["orders.confirm"],
  });

  const output = cli(app, "show", "orders.awaitPayment").out;
  for (const part of ["src/orders/workflows.ts", "orderId", "paid", "chargeId", "orders.confirm"]) {
    expect(output).toContain(part);
  }
});

test("graph: workflow steps and callers appear in text, JSON and Mermaid", () => {
  const id = "orders.awaitPayment";
  const { nodes, edges } = cli(app, "graph", "--module", "orders", "--format", "json").json();
  expect(nodes).toContainEqual({ id, kind: "workflow" });
  expect(edges).toEqual(
    expect.arrayContaining([
      { from: id, to: "orders.confirm", type: "runs" },
      { from: "orders.startPayment", to: id, type: "starts" },
      { from: "orders.recordPayment", to: id, type: "resumes" },
      { from: "orders.cancelPayment", to: id, type: "cancels" },
    ]),
  );

  const plain = cli(app, "graph", "--module", "orders").out;
  const mermaid = cli(app, "graph", "--module", "orders", "--format", "mermaid").out;
  for (const [caller, verb] of [
    ["startPayment", "starts"],
    ["recordPayment", "resumes"],
    ["cancelPayment", "cancels"],
  ]) {
    expect(plain).toContain(verb + " " + id);
    expect(mermaid).toContain(`orders_${caller} -->|${verb}| orders_awaitPayment`);
  }

  expect(plain).toContain("runs orders.confirm");
  expect(mermaid).toContain("orders_awaitPayment --> orders_confirm");
});

test("mistakes are usage errors (exit 2) with a suggestion", () => {
  const r = cli(app, "show", "confirm", "--json");
  expect(r.code).toBe(2);
  expect(r.json().error).toMatchObject({ code: "unknown-name", fix: expect.stringContaining("orders.confirm") });
  expect(cli(app, "list", "--nope").code).toBe(2);
});

test("outside an app: a clear error, exit 1", () => {
  const r = cli("/", "list");
  expect(r.code).toBe(1);
  expect(r.err).toContain("no-registry");
  expect(r.err).toContain("No src/logic/registry.ts");
});

test("piped output has no color codes", () => {
  expect(cli(app, "list").out).not.toContain("\x1b[");
});

test("a module can be a single file, definers can have any name, and explicit ids are what the CLI shows and links", () => {
  // found in source by export name, reported by id
  expect(cli(fixture("files"), "show", "stock.hold", "--json").json()).toMatchObject({
    description: "Reserve stock",
    at: { file: "src/stock.ts" },
  });

  expect(cli(fixture("files"), "show", "orders.place", "--json").json()).toMatchObject({
    runs: ["stock.hold"],
    emits: ["orders.created"],
  });

  expect(cli(fixture("files"), "show", "orders.created", "--json").json()).toMatchObject({
    emittedBy: ["orders.place"],
    listeners: ["orders.email"],
  });

  expect(cli(fixture("files"), "show", "orders.email", "--json").json()).toMatchObject({ conditional: true });
  expect(cli(fixture("files"), "show", "orders.email").out).toContain("only events its condition lets through");
});

test("any layout: each module is what its entry exports, followed through re-exports and imports, renames included", () => {
  const app = fixture("layouts"); // files.ts beside files/, `export { purge as purgeStored }`, an import into stock's own file
  expect(cli(app, "show", "files.remove", "--json").json()).toMatchObject({
    at: { file: "src/files/mutations.ts" },
    runs: ["stock.reserve"],
    schedules: ["files.purgeStored"],
  });

  expect(cli(app, "show", "files.clear", "--json").json()).toMatchObject({ schedules: ["files.purgeStored"] }); // through a helper's file
  expect(cli(app, "show", "files.purgeStored", "--json").json()).toMatchObject({
    description: "Delete what's stored",
    calledBy: ["files.clear", "files.remove"],
  });

  expect(cli(app, "graph", "--module", "files").out).toContain("schedules files.purgeStored");
  // a declared output JSON Schema can't express is said so, not "not declared"
  expect(cli(app, "show", "files.purgeStored", "--json").json()).toMatchObject({ declaresOutput: true, output: null });
  expect(cli(app, "show", "files.purgeStored").out).toContain("declared, but not expressible as JSON Schema");
});

test("private functions: what no index exports, found by the definer that made it (aliases too), named as the runtime names it", () => {
  const app = fixture("layouts");
  expect(cli(app, "show", "files.upload", "--json").json().runs).toEqual(["files.(private) record", "files.tidy"]);
  const rows: { id?: string; name?: string; kind: string; private?: boolean; unregistered?: boolean }[] = cli(
    app,
    "list",
    "--module",
    "files",
    "--json",
  ).json();

  expect(rows).toContainEqual(
    expect.objectContaining({ id: "files.(private) record", kind: "fn", private: true, calledBy: ["files.upload"] }),
  );

  expect(rows).toContainEqual(expect.objectContaining({ id: "files.tidy", private: true }));
  expect(rows).toContainEqual(expect.objectContaining({ name: "onStored", kind: "listener", unregistered: true }));
  expect(rows).toContainEqual(expect.objectContaining({ name: "stored", kind: "event", unregistered: true })); // unexported in its file too
  expect(cli(app, "list", "--module", "files").out).toContain("Not registered");
});

test("files no module reaches: what they define is listed as never running, tests aside", () => {
  const rows: { name?: string; module?: string | null; unregistered?: boolean }[] = cli(
    fixture("layouts"),
    "list",
    "--json",
  ).json();

  const stray = rows.filter((r) => r.unregistered).map((r) => `${r.module}.${r.name}`);
  expect(stray).toEqual(
    expect.arrayContaining(["files.onRemoved", "files.onRemovedToo", "files.removed", "null.sweep"]),
  );

  expect(stray).not.toContain("files.scratch"); // defined in a test file
});

test("a private function in a file two modules import is each one's, as at runtime; a forgotten listener there is listed once", () => {
  const app = fixture("layouts");
  expect(cli(app, "show", "files.clear", "--json").json().runs).toEqual(["files.(private) log"]);
  expect(cli(app, "show", "stock.reserve", "--json").json().runs).toEqual(["stock.(private) log"]);
  const rows: { id: string | null; name: string; unregistered?: boolean }[] = cli(app, "list", "--json").json();
  expect(
    rows
      .filter((r) => r.name === "log")
      .map((r) => r.id)
      .sort(),
  ).toEqual(["files.(private) log", "stock.(private) log"]);

  expect(rows.filter((r) => r.name === "onAudited")).toHaveLength(1);
});

test("a monorepo: a module in a workspace package is read from its real path", () => {
  const app = fixture("monorepo/apps/api");
  // what a workspace install makes: the package linked into the app's node_modules (ignored by git, so made here)
  const link = `${app}/node_modules/@acme/logic`;
  if (!existsSync(link)) {
    mkdirSync(`${app}/node_modules/@acme`, { recursive: true });
    symlinkSync("../../../../packages/logic", link);
  }

  expect(cli(app, "show", "bookings.pay", "--json").json()).toMatchObject({
    description: "Take the payment",
    at: { file: "../../packages/logic/src/bookings/mutations.ts" },
    runs: ["bookings.(private) record", "bookings.confirm"],
  });
});

test("an app that throws while loading gets a diagnostic with the location, not a stack trace", () => {
  const r = cli(fixture("crash"), "list");
  expect(r.code).toBe(1);
  expect(r.err).toContain("app-load-failed");
  expect(r.err).toContain("ORDERS_API_URL is not set (src/orders/index.ts:3");
  expect(r.err).not.toContain("    at ");
  expect(r.err).toContain("Fix that error first");
});

test("an app that throws something that isn't an Error still gets the diagnostic", () => {
  const r = cli(fixture("crash-string"), "list");
  expect(r.code).toBe(1);
  expect(r.err).toContain("app-load-failed");
  expect(r.err).toContain("orders failed to load");
});

test("modules can live anywhere, and package.json can point to the registry", () => {
  const app = fixture("custom"); // registry in lib/, modules in lib/domains/
  expect(cli(app, "show", "orders.place", "--json").json()).toMatchObject({
    runs: ["stock.reserve"],
    at: { file: "lib/domains/orders/index.ts" },
  });
});

test("without @logic-sdk/cli installed, the command says how to add it", async () => {
  const { mkdtempSync, copyFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "logic-sdk-"));
  copyFileSync(bin, join(dir, "logic-sdk.js")); // outside the repo: @logic-sdk/cli can't be resolved
  const r = spawnSync("node", [join(dir, "logic-sdk.js"), "list"], { encoding: "utf8" });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("npm i -D @logic-sdk/cli");
});

// ── 0.2: authorize and record checks ────────────────────────────────────────

const policies = fixture("policies");

test("list and show: the policy as written, or inline", () => {
  const rows = cli(policies, "list", "--json").json();
  expect(rows).toContainEqual(expect.objectContaining({ id: "orders.cancel", authorize: "member" }));
  expect(rows).toContainEqual(expect.objectContaining({ id: "orders.refund", authorize: "inline" }));
  expect(rows).toContainEqual(expect.objectContaining({ id: "stock.release", authorize: null }));
  const text = cli(policies, "show", "orders.cancel").out;
  expect(text).toMatch(/policy\s+member/);
  expect(text).not.toContain("\u2014"); // no em dashes in output
  const { nodes } = cli(policies, "graph", "--format", "json").json();
  expect(nodes).toContainEqual({ id: "orders.cancel", kind: "fn", authorize: "member" });
});

test("show lists record checks, in the body or through this module's helpers", () => {
  expect(cli(policies, "show", "orders.cancel", "--json").json().checks).toEqual(["canCancel"]); // via loadForCancel
  expect(cli(policies, "show", "orders.refund", "--json").json().checks).toEqual(["canRefund"]);
  expect(cli(policies, "show", "stock.release", "--json").json().checks).toEqual([]);
});

test("runs count only on ctx: ctx.run, a destructured run; never db.run. Scope changes are shown", () => {
  const cancel = cli(policies, "show", "orders.cancel", "--json").json();
  expect(cancel.runs).toEqual(["stock.release"]);
  expect(cancel.scopeChanges).toEqual([{ run: "stock.release", keys: ["accountId"] }]);
  expect(cli(policies, "show", "orders.cancel").out).toContain("stock.release (scope: accountId)");
  expect(cli(policies, "show", "orders.refund", "--json").json().runs).toEqual(["stock.release"]);
});

// ctx.config: show lists the keys a function reads
const configApp = fixture("config");

test("errors: show lists what a function fails with, list and show the errors and what raises them", () => {
  expect(cli(configApp, "show", "orders.place", "--json").json().fails).toEqual(["orders.tooManyItems"]);
  expect(cli(configApp, "show", "orders.place").out).toContain("orders.tooManyItems");
  expect(cli(configApp, "list", "--kind", "error", "--json").json()).toEqual([
    expect.objectContaining({
      id: "orders.tooManyItems",
      kind: "error",
      description: "rejected · raised by orders.place",
    }),
  ]);

  expect(cli(configApp, "show", "orders.tooManyItems", "--json").json()).toMatchObject({
    kind: "rejected",
    raisedBy: ["orders.place"],
  });
});

test("show: config keys a function reads, through this module's helpers too", () => {
  expect(cli(configApp, "show", "orders.place", "--json").json().config).toEqual(["app.url", "orders.maxItems"]); // app.url via orderLink(ctx)
  expect(cli(configApp, "show", "orders.quote", "--json").json().config).toEqual(["orders.currency"]);
  expect(cli(configApp, "show", "orders.place").out).toContain("app.url, orders.maxItems");
  const keys = (id: string) => cli(configApp, "show", id, "--json").json().config;
  expect(keys("orders.aliased")).toEqual(["orders.currency", "orders.maxItems"]); // const orders = ctx.config.orders
  expect(keys("orders.destructured")).toEqual(["app.url"]); // { config: { app: { url } } }
  expect(keys("orders.methods")).toEqual(["app.url", "orders.tags"]); // not url.startsWith, not tags.length
  expect(keys("orders.whole")).toEqual(["*"]); // passed on whole: any key
  expect(cli(configApp, "show", "orders.whole").out).toContain("all of it (passed on whole)");
});

test("crons: list shows the schedule; show what its handler runs; the function lists the cron as its caller", () => {
  expect(cli(app, "list", "--kind", "cron", "--json").json()).toEqual([
    expect.objectContaining({
      id: "orders.sendDigest",
      kind: "cron",
      schedule: "0 8 * * 1-5",
      timezone: "Europe/Madrid",
    }),
  ]);

  const shown = cli(app, "show", "orders.sendDigest").out;
  expect(shown).toContain("0 8 * * 1-5");
  expect(shown).toMatch(/runs\s+orders\.toShip/);
  expect(cli(app, "show", "orders.sendDigest", "--json").json().runs).toEqual(["orders.toShip"]);
  expect(cli(app, "show", "orders.toShip", "--json").json().calledBy).toContain("orders.sendDigest");
  expect(cli(app, "graph").out).toMatch(/sendDigest\s+cron\s+at 0 8 \* \* 1-5/);
  expect(cli(app, "graph", "--format", "json").json().edges).toContainEqual({
    from: "orders.sendDigest",
    to: "orders.toShip",
    type: "runs",
  });
});

// ── env files ────────────────────────────────────────────────────────────────

const envApp = fixture("env"); // its index throws without ORDERS_API_URL, like an app's env.ts
/** `.env*` is gitignored, so the test writes the app's own env files. */
function writeEnvFiles() {
  writeFileSync(`${envApp}/.env`, "ORDERS_API_URL=from-env\nREGION=env\nMODE=env\n");
  writeFileSync(`${envApp}/.env.local`, "REGION=local\n");
}

/** The env the app loaded with, from its function's meta. */
const envSeen = (r: ReturnType<typeof cli>) => r.json().meta;

test("env files: .env and .env.local load before the app, .env.local winning, never over a variable already set", () => {
  writeEnvFiles();
  expect(envSeen(cli(envApp, "show", "orders.settings", "--json"))).toEqual({
    url: "from-env",
    region: "local",
    mode: "env",
  });

  const shell = spawnSync("node", [bin, "show", "orders.settings", "--json"], {
    cwd: envApp,
    encoding: "utf8",
    env: { ...process.env, REGION: "shell" },
  });

  expect(JSON.parse(shell.stdout).meta.region).toBe("shell");
});

test("--env-file loads another file after them, on every command, the last one winning", () => {
  writeEnvFiles();
  expect(envSeen(cli(envApp, "show", "orders.settings", "--json", "--env-file", "extra.env"))).toMatchObject({
    mode: "extra",
    region: "local",
  });

  expect(
    envSeen(cli(envApp, "show", "orders.settings", "--json", "--env-file", "extra.env", "--env-file", "later.env")),
  ).toMatchObject({ mode: "later" });

  expect(cli(envApp, "list", "--env-file", "extra.env").code).toBe(0);
  expect(cli(envApp, "graph", "--env-file", "extra.env").code).toBe(0);
});

test("a missing --env-file is a usage error", () => {
  // run with Bun: Node checks a missing --env-file anywhere in argv itself, before the CLI starts
  const r = spawnSync(process.execPath, [bin, "list", "--env-file", "nope.env", "--json"], {
    cwd: envApp,
    encoding: "utf8",
  });

  expect(r.status).toBe(2);
  expect(JSON.parse(r.stdout).error).toMatchObject({ code: "env-file-not-found" });
});

test("when loading still fails, the fix names the env files it loaded, or that there were none, and --env-file", () => {
  const loaded = cli(fixture("crash"), "list", "--env-file", "../env/extra.env");
  expect(loaded.err).toContain("It loaded ../env/extra.env");
  expect(loaded.err).toContain("pass --env-file <path>");
  expect(cli(fixture("crash-string"), "list").err).toContain("It found no .env or .env.local here");
});

// ── every error a function can fail with ─────────────────────────────────────

const errorsApp = fixture("errors");
const failsWith = (id: string) => cli(errorsApp, "show", id, "--json").json().failsWith;

test("show: an error with an explicit ID names the workflow that raises it", () => {
  expect(cli(errorsApp, "show", "orders.timeout", "--json").json().raisedBy).toEqual(["orders.followUp"]);
});

test("show: its own errors, then what the functions it runs raise (transitively, via the one raising it), then its built-ins", () => {
  expect(failsWith("orders.place")).toEqual([
    { code: "orders.empty", via: null, builtIn: false },
    { code: "stock.outOfStock", via: "stock.reserve", builtIn: false },
    { code: "orders.forbidden", via: "orders.(private) audit", builtIn: true }, // an unnamed private function's policy
    { code: "stock.recount.forbidden", via: "stock.recount", builtIn: true }, // two runs deep
    { code: "stock.notFound", via: "stock.recount", builtIn: true },
    { code: "orders.place.forbidden", via: null, builtIn: true },
    { code: "orders.place.invalidInput", via: null, builtIn: true },
    { code: "orders.notFound", via: null, builtIn: true }, // ctx.error.notFound() in a helper
  ]);

  expect(cli(errorsApp, "show", "orders.place", "--json").json().fails).toEqual(["orders.empty"]); // unchanged: its own
  const text = cli(errorsApp, "show", "orders.place").out;
  expect(text).toMatch(/fails with\s+orders\.empty\n\s+stock\.outOfStock {2}via stock\.reserve\n/);
  expect(text).toContain("orders.place.forbidden, orders.place.invalidInput, orders.notFound");
});

test("show: a nested call's bad input isn't listed, nor the policy of a function without one; a cycle ends", () => {
  const codes = (id: string) => failsWith(id).map((x: { code: string }) => x.code);
  expect(codes("orders.place")).not.toContain("stock.reserve.invalidInput");
  expect(codes("orders.place")).not.toContain("stock.reserve.forbidden");
  expect(codes("stock.reserve")).toEqual([
    "stock.outOfStock",
    "stock.recount.forbidden",
    "stock.notFound",
    "stock.reserve.invalidInput",
  ]); // recount runs it back

  expect(codes("orders.refund")).toEqual(["orders.refund.forbidden"]); // a deny, no policy, no input
});

test("listeners and crons show their direct event, scheduled and workflow calls", () => {
  const { edges } = cli(app, "graph", "--format", "json").json();
  const text = cli(app, "graph").out;
  const mermaid = cli(app, "graph", "--format", "mermaid").out;
  const listed = cli(app, "list", "--json").json();
  for (const [from, verb] of [
    ["mail.sendReceipt", "starts"],
    ["orders.sendDigest", "cancels"],
  ]) {
    const calls = {
      emits: ["orders.reported"],
      schedules: ["orders.toShip"],
      workflowCalls: [expect.objectContaining({ to: "orders.awaitPayment", type: verb })],
    };

    expect(cli(app, "show", from!, "--json").json()).toMatchObject(calls);
    expect(listed.find((row: { id: string }) => row.id === from)).toMatchObject(calls);
    const shown = cli(app, "show", from!).out;
    for (const [type, to] of [
      ["emits", "orders.reported"],
      ["schedules", "orders.toShip"],
      [verb, "orders.awaitPayment"],
    ]) {
      expect(edges).toContainEqual({ from, to, type });
      expect(shown).toMatch(new RegExp(type + "\\s+" + to));
      expect(text).toContain(type + " " + to);
    }

    const node = from!.replace(".", "_");
    expect(mermaid).toContain(node + " -. orders.reported .-> mail_report");
    expect(mermaid).toContain(node + " -->|schedules| orders_toShip");
    expect(mermaid).toContain(node + " -->|" + verb + "| orders_awaitPayment");
  }

  expect(cli(app, "show", "orders.reported", "--json").json().emittedBy).toEqual([
    "mail.sendReceipt",
    "orders.sendDigest",
  ]);

  // `report` schedules it from `failed`
  expect(cli(app, "show", "orders.toShip", "--json").json().calledBy).toEqual(
    expect.arrayContaining(["mail.sendReceipt", "mail.report"]),
  );
});
