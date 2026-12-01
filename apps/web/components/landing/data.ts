// The homepage's content: the hero's two runs, the feature tabs, the platforms, the callers and the CLI.

/** The hero's code. Each line names the step that runs it (0: none). */
export const heroCode: { text: string; step: number }[] = [
  ["export const placeOrder = mutation({", 1],
  ["  input: z.object({ items: z.array(Item).min(1) }),", 1],
  ["  authorize: signedIn,", 2],
  ["", 0],
  ["  async handler(ctx, { items }) {", 0],
  ["    // another module, in the same transaction", 3],
  ["    await ctx.run(inventory.reserve, { items });", 3],
  ["    const [order] = await ctx.db.insert(orders)", 4],
  ["      .values({ customerId: ctx.scope.user.id, items })", 4],
  ["      .returning();", 4],
  ["", 0],
  ["    // delivered only after the commit", 5],
  ["    ctx.emit(orderPlaced, {", 5],
  ["      orderId: order.id,", 5],
  ["      customerId: order.customerId,", 5],
  ["    });", 5],
  ["    return order;", 4],
  ["  },", 0],
  ["});", 0],
  ["", 0],
  ["export const sendReceipt = listener({", 6],
  ["  event: () => orderPlaced,", 6],
  ["  attempts: 3, // tried again if the mailer fails", 6],
  ["  async handler(ctx, { customerId }) {", 6],
  ["    await ctx.services.mailer.send({", 6],
  ["      to: customerId,", 6],
  ["      subject: \"Thanks for your order\",", 6],
  ["      idempotencyKey: `receipt:${ctx.event.id}`,", 6],
  ["    });", 6],
  ["  },", 0],
  ["});", 0],
].map(([text, step]) => ({ text: text as string, step: step as number }));

export type Step = { title: string; sub: string; tag: string; result?: "fail" | "skip" };
export type Run = { label: string; steps: Step[]; captions: string[] };

/** The hero's two runs: the order goes through, or one item is out of stock. */
export const runs: Run[] = [
  {
    label: "Order goes through",
    steps: [
      { title: "caller.run(placeOrder)", sub: "A route, an AI agent or a test runs it", tag: "run" },
      { title: "authorize: signedIn", sub: "The policy runs for every caller", tag: "allowed" },
      { title: "inventory.reserve", sub: "Another module joins the transaction", tag: "reserved" },
      { title: "insert order, commit", sub: "The stock and the order are saved together", tag: "committed" },
      { title: "emit orderPlaced", sub: "Stored with the commit, then delivered", tag: "queued" },
      { title: "sendReceipt", sub: "A job: up to 3 attempts, one email", tag: "sent" },
    ],
    captions: [
      "A route, an AI agent or a test runs placeOrder as the signed-in user.",
      "authorize checks the scope. The same check runs for every caller.",
      "inventory.reserve is in another module. It runs in the same transaction.",
      "The order goes in, and everything commits at once.",
      "The event is stored with the commit. It cannot get lost on the way to the queue.",
      "sendReceipt runs as a job. If the mailer fails, it tries again. The key stops a second email.",
      "Done. You wrote a mutation and a listener. You wrote no queue, worker or outbox.",
    ],
  },
  {
    label: "Out of stock",
    steps: [
      { title: "caller.run(placeOrder)", sub: "A route, an AI agent or a test runs it", tag: "run" },
      { title: "authorize: signedIn", sub: "The policy runs for every caller", tag: "allowed" },
      { title: "inventory.reserve", sub: "Throws ctx.error(outOfStock)", tag: "failed", result: "fail" },
      { title: "insert order, commit", sub: "Rolled back: nothing is saved", tag: "rolled back", result: "skip" },
      { title: "emit orderPlaced", sub: "Dropped with the rollback", tag: "dropped", result: "skip" },
      { title: "sendReceipt", sub: "Does not run. The caller gets inventory.outOfStock", tag: "no email", result: "skip" },
    ],
    captions: [
      "The same call, but one product is out of stock.",
      "The policy passes, as before.",
      "inventory.reserve throws a typed error: inventory.outOfStock.",
      "The transaction rolls back. The stock and the orders table do not change.",
      "The event is dropped with the rollback. Nothing goes to the queue.",
      "No receipt goes out for an order that does not exist. The caller gets the typed error.",
      "You wrote no cleanup code. A failure undoes everything, and no side effect starts.",
    ],
  },
];

export const byHand = [
  { what: "A transaction that every write uses", why: "Without it, the stock and the order disagree after a crash." },
  { what: "An outbox table", why: "Without it, the email gets lost between the commit and the queue." },
  { what: "A worker with retries and backoff", why: "Without it, one bad minute at the mail provider drops receipts." },
  { what: "An idempotency key for each message", why: "Without it, a retry sends the receipt twice." },
  { what: "The same permission check in three places", why: "The route, the AI tool and the job each need it." },
  { what: "Error types that the frontend can switch on", why: "Without them, every failure is a 500 with a string." },
  { what: "Test setup that resets the database", why: "Without it, tests leak data into each other." },
];

export const writeCode = [
  "// in the mutation",
  "ctx.emit(orderPlaced, { orderId, customerId });",
  "",
  "// in its own file",
  "export const sendReceipt = listener({",
  "  event: () => orderPlaced,",
  "  async handler(ctx, { customerId }) { ... },",
  "});",
];

export const builtIn = ["Transactions", "Events after commit", "Retries and backoff", "Policies on every call", "Typed errors", "Tests that roll back"];

export type Tone = "accent" | "good" | undefined;

export const features: {
  label: string;
  title: string;
  blurb: string;
  steps: { title: string; sub: string; tone?: Tone }[];
  points: string[];
  code: string[];
}[] = [
  {
    label: "Policies",
    title: "authorize: staff",
    blurb: "A policy is a plain function of your own scope type. It runs on every call: a route, an AI agent, a job or a nested call.",
    steps: [
      { title: "caller", sub: "A route, an agent, a job or a test" },
      { title: "authorize", sub: "staff(scope)", tone: "accent" },
      { title: "handler", sub: "Runs only if allowed", tone: "good" },
    ],
    points: ["The handler gets the narrowed scope type", "A refusal is a typed forbidden error", "No second check in the AI tool or the job"],
    code: [
      "export const staff = (scope: Scope): scope is Staff =>",
      "  scope.user?.role === \"staff\";",
      "",
      "export const shipOrder = mutation({",
      "  input: z.object({ orderId: z.uuid() }),",
      "  authorize: staff,",
      "",
      "  async handler(ctx, { orderId }) {",
      "    // only staff get here, whoever the caller is",
      "    const [order] = await ctx.db.update(orders)",
      "      .set({ status: \"shipped\" })",
      "      .where(eq(orders.id, orderId))",
      "      .returning();",
      "    return order;",
      "  },",
      "});",
    ],
  },
  {
    label: "Errors",
    title: "ctx.error(outOfStock, { sku })",
    blurb: "Declare each error once, with a kind, a message and typed details. A caller tries the call, then switches on the code.",
    steps: [
      { title: "ctx.error", sub: "Typed details", tone: "accent" },
      { title: "caller.try", sub: "A result, not a throw" },
      { title: "switch (code)", sub: "Each case is typed", tone: "good" },
    ],
    points: ["TypeScript checks codes like inventory.outOfStock", "Each case narrows its details", "Built-in codes too: forbidden, invalidInput, notFound"],
    code: [
      "export const outOfStock = error({",
      "  kind: \"conflict\",",
      "  details: z.object({ sku: z.string() }),",
      "  message: \"$sku is out of stock\",",
      "});",
      "",
      "// a caller tries, then switches on the code",
      "const placed = await caller.try(placeOrder, input);",
      "if (!placed.ok) switch (placed.error.code) {",
      "  case \"inventory.outOfStock\":",
      "    return `${placed.error.details.sku} is sold out`;",
      "  case \"orders.placeOrder.invalidInput\":",
      "    return placed.error.details.issues;",
      "  default:",
      "    throw placed.error;",
      "}",
    ],
  },
  {
    label: "Crons",
    title: "cron({ schedule, timezone })",
    blurb: "Schedules live in code, next to the logic. A cron runs as the system, and policies still apply.",
    steps: [
      { title: "schedule", sub: "Weekdays at 08:00, Madrid", tone: "accent" },
      { title: "asSystem", sub: "A named scope" },
      { title: "ctx.run(toShip)", sub: "Its policy checks it", tone: "good" },
    ],
    points: ["Time zones, not UTC math", "The same cron on Node, Workers and Vercel", "Jobs wait in a table or a queue"],
    code: [
      "/** Weekday mornings, tell staff what waits to ship */",
      "export const sendDigest = cron({",
      "  schedule: \"0 8 * * 1-5\",",
      "  timezone: \"Europe/Madrid\",",
      "  scope: asSystem(\"orders.sendDigest\"),",
      "",
      "  async handler(ctx) {",
      "    const waiting = await ctx.run(toShip);",
      "    if (waiting > 0) {",
      "      await ctx.services.mailer.send({",
      "        to: \"staff\",",
      "        subject: `${waiting} orders to ship`,",
      "      });",
      "    }",
      "  },",
      "});",
    ],
  },
  {
    label: "Tests",
    title: "createTestRegistry(registry)",
    blurb: "Each test runs on a real database, in a transaction that rolls back. You fake only the services.",
    steps: [
      { title: "t.begin()", sub: "Opens a transaction", tone: "accent" },
      { title: "t.as(scope)", sub: "A caller for the real function" },
      { title: "t.rollback()", sub: "The next test starts clean", tone: "good" },
    ],
    points: ["No mocks for your own code", "A fixed clock with now", "Run jobs and crons up to a date"],
    code: [
      "const t = createTestRegistry(registry, {",
      "  services: { mailer },",
      "  now: \"2026-07-01T10:00:00Z\",",
      "});",
      "beforeEach(() => t.begin());",
      "afterEach(() => t.rollback());",
      "",
      "test(\"an order sends one receipt\", async () => {",
      "  const ana = t.as({ user: { id: \"ana\" } });",
      "  await ana.run(placeOrder, {",
      "    items: [{ sku: \"mug\", quantity: 1 }],",
      "  });",
      "  await t.jobs.drain();",
      "",
      "  expect(mailer.sent).toHaveLength(1);",
      "});",
    ],
  },
];

export const platforms = [
  {
    label: "Node",
    file: "src/node.ts",
    code: [
      "const client = postgres(process.env.DATABASE_URL);",
      "const shop = createShop({",
      "  database: drizzleAdapter(drizzle({ client })),",
      "  settings: settingsFrom(process.env),",
      "});",
      "",
      "// the same routes on every platform",
      "serve({ fetch: api(shop).fetch, port: 3000 });",
      "",
      "// jobs, retries and crons run in this process",
      "const stop = work(shop);",
      "process.on(\"SIGTERM\", async () => {",
      "  await stop();",
      "  process.exit(0);",
      "});",
    ],
  },
  {
    label: "Cloudflare",
    file: "src/worker.ts",
    code: [
      "const shopFor = (env: Env, ctx: ExecutionContext) => {",
      "  const client = postgres(env.HYPERDRIVE.connectionString);",
      "  return createShop({",
      "    database: drizzleAdapter(drizzle({ client })),",
      "    settings: settingsFrom(env),",
      "    jobs: outbox(cloudflareQueue(env.JOBS)),",
      "    waitUntil: (promise) => ctx.waitUntil(promise),",
      "  });",
      "};",
      "",
      "export default {",
      "  fetch: (req, env, ctx) => api(shopFor(env, ctx)).fetch(req),",
      "  queue: (batch, env, ctx) => handleQueue(shopFor(env, ctx), batch),",
      "  scheduled: (ctl, env, ctx) => handleScheduled(shopFor(env, ctx), ctl),",
      "};",
    ],
  },
  {
    label: "Vercel",
    file: "src/app/shop.ts",
    code: [
      "const client = postgres(process.env.DATABASE_URL);",
      "export const shop = createShop({",
      "  database: drizzleAdapter(drizzle({ client })),",
      "  settings: settingsFrom(process.env),",
      "  // listeners run after the response",
      "  waitUntil: (promise) => after(() => promise),",
      "});",
      "",
      "// src/app/tick/route.ts: Vercel runs it every minute",
      "export async function POST() {",
      "  await shop.jobs.tick();",
      "  await shop.jobs.sweep();",
      "  return new Response(null, { status: 204 });",
      "}",
    ],
  },
];

export const callers = [
  {
    label: "A route",
    pkg: "logic-sdk/fetch",
    blurb: "Errors become their HTTP status",
    code: ["app.post(\"/orders\", async (c) => {", "  const input = await c.req.json();", "  const order = await c.var.caller", "    .run(placeOrder, input);", "  return c.json(order, 201);", "});"],
  },
  {
    label: "An AI agent",
    pkg: "logic-sdk/ai",
    blurb: "Bad input is refused before approval",
    code: ["const caller = registry.as(scope);", "await generateText({", "  model,", "  tools: {", "    placeOrder: toAITool(caller, placeOrder),", "  },", "});"],
  },
  {
    label: "Your frontend",
    pkg: "logic-sdk/orpc",
    blurb: "A typed client from your functions",
    code: ["export const router = {", "  orders: {", "    place: toORPCProcedure(placeOrder),", "  },", "};"],
  },
  {
    label: "Another module",
    pkg: "ctx.run",
    blurb: "In the same transaction",
    code: ["// inside placeOrder", "await ctx.run(inventory.reserve, { items });"],
  },
  {
    label: "A test",
    pkg: "logic-sdk/testing",
    blurb: "The real function, on a real database",
    code: ["const ana = t.as({ user: { id: \"ana\" } });", "await ana.run(placeOrder, {", "  items: [{ sku: \"mug\", quantity: 1 }],", "});"],
  },
];

export const skillExcerpt = [
  "# Business logic with logic-sdk",
  "Follow this exactly. Every module looks the same.",
  "",
  "<module>/",
  "  queries.ts    query({...})     reads",
  "  mutations.ts  mutation({...})  writes",
  "  actions.ts    action({...})    network calls",
  "  events.ts     event({...})     things that happened",
  "  listeners.ts  listener({...})  reacting to events",
].join("\n");

export const typedPoints = [
  "Error codes like inventory.outOfStock are a union, checked at every caller",
  "Queries get a read-only database: a write does not compile",
  "Schemas type the inputs, the outputs and the event payloads",
];

export const cli = [
  {
    label: "list",
    cmd: "npx logic-sdk list",
    note: "Every function with its kind, policy and description. An excerpt of the real output.",
    out: [
      "NAME                     KIND       POLICY   DESCRIPTION",
      "properties.get           query      anyone   Get a property by id",
      "properties.create        mutation   owner    Add a property to the account",
      "availability.hold        mutation   none     Reserve a date range on a property’s calendar",
      "enquiries.list           query      agent    Enquiries for the account, newest first",
      "bookings.get             query      staff    Get a booking",
      "bookings.cancel          mutation   staff    Cancel a booking and free its dates",
      "tasks.create             mutation   none     Create an operations task",
      "",
      "26 of 26 · logic-sdk show <name> for details",
    ].join("\n"),
  },
  {
    label: "show",
    cmd: "npx logic-sdk show bookings.confirm",
    note: "What one function takes, runs, emits and can fail with. An excerpt of the real output.",
    out: [
      "bookings.confirm  mutation",
      "Confirm a pending booking: holds its dates and tells the other modules",
      "src/bookings/mutations.ts:37:14",
      "",
      "policy      staff",
      "input       { bookingId: uuid }",
      "runs        availability.hold",
      "emits       bookings.confirmed → enquiries.winOnBooking, tasks.prepareStay",
      "fails with  bookings.notPending",
      "            availability.datesUnavailable  via availability.hold",
      "            bookings.confirm.forbidden, bookings.confirm.invalidInput",
      "called by   nothing in this app (an entry point)",
    ].join("\n"),
  },
  {
    label: "graph",
    cmd: "npx logic-sdk graph",
    note: "Which module runs what, and which listeners each event reaches. An excerpt of the real output.",
    out: [
      "pricing",
      "└─ priceStay  query  runs properties.get",
      "",
      "enquiries",
      "├─ create        mutation",
      "└─ winOnBooking  listener  on bookings.confirmed",
      "                           runs enquiries.markWon",
      "",
      "bookings",
      "├─ cancel   mutation  runs availability.release",
      "├─ confirm  mutation  runs availability.hold",
      "│                    emits bookings.confirmed → enquiries.winOnBooking, tasks.prepareStay",
      "└─ request  mutation  runs availability.check, pricing.priceStay",
      "",
      "tasks",
      "└─ prepareStay  listener  on bookings.confirmed",
      "                          runs tasks.create",
    ].join("\n"),
  },
];
