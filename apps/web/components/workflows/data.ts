import type { Step } from "../landing/data";

export const examples = [
  {
    label: "AI agents",
    file: "src/research/workflows.ts",
    note: "Actions as steps",
    code: [
      "export const research = workflow({",
      "  input: z.object({ question: z.string() }),",
      "  async handler(ctx, { question }) {",
      "    // an action step: retried, and recorded once it succeeds",
      "    const draft = await ctx.run(draftAnswer, { question }, { attempts: 3 });",
      "    const sources = await ctx.run(findSources, { draft }, { attempts: 3 });",
      "    const answer = await ctx.run(checkFacts, { draft, sources });",
      "",
      "    // a mutation step: its write and its record commit together",
      "    await ctx.run(saveAnswer, { question, answer, sources });",
      "    return { answer, sources };",
      "  },",
      "});",
    ],
  },
  {
    label: "Payments",
    file: "src/bookings/workflows.ts",
    note: "Sleep and wait",
    code: [
      "export const awaitPayment = workflow({",
      "  input: bookingInput,",
      '  waits: { paid: z.object({ chargeId: z.string() }) },',
      "  async handler(ctx, { bookingId }) {",
      "    await ctx.sleep({ delay: 12 * 60 * 60 * 1000 });",
      "    await ctx.run(remindToPay, { bookingId });",
      "",
      '    const paid = await ctx.wait("paid", { timeout: 12 * 60 * 60 * 1000 });',
      "    if (paid === null) await ctx.run(expire, { bookingId });",
      "  },",
      "});",
    ],
  },
  {
    label: "Approvals",
    file: "src/requests/workflows.ts",
    note: "Wait for a person",
    code: [
      "const DAY = 24 * 60 * 60 * 1000;",
      "",
      "export const askOwner = workflow({",
      "  input: z.object({ requestId: z.string() }),",
      "  waits: { decided: z.object({ approved: z.boolean() }) },",
      "  async handler(ctx, { requestId }) {",
      "    for (let reminder = 0; reminder < 3; reminder++) {",
      "      await ctx.run(askForDecision, { requestId, reminder });",
      '      const decision = await ctx.wait("decided", { timeout: 2 * DAY });',
      "      if (decision) return ctx.run(settle, { requestId, ...decision });",
      "    }",
      "    await ctx.run(handToTeam, { requestId });",
      "  },",
      "});",
      "",
      "// the owner portal's mutation",
      'await ctx.resume(askOwner, requestId, { wait: "decided", value: { approved: true } });',
    ],
  },
  {
    label: "Onboarding",
    file: "src/accounts/workflows.ts",
    note: "Query steps",
    code: [
      "const DAY = 24 * 60 * 60 * 1000;",
      "",
      "export const onboarding = workflow({",
      "  input: z.object({ accountId: z.string() }),",
      "  async handler(ctx, { accountId }) {",
      "    await ctx.run(sendWelcome, { accountId });",
      "    await ctx.sleep({ delay: 3 * DAY });",
      "",
      "    // a query step reads live data, then the run branches on it",
      "    const { active } = await ctx.run(activity, { accountId });",
      "    if (!active) await ctx.run(sendTips, { accountId });",
      "",
      "    await ctx.sleep({ delay: 11 * DAY });",
      "    await ctx.run(sendTrialEnding, { accountId });",
      "  },",
      "});",
    ],
  },
];

const opening: Step[] = [
  { title: "ctx.start(awaitPayment)", sub: "Starts in the booking's transaction", tag: "started" },
  { title: "ctx.sleep(12 hours)", sub: "Nothing runs and nothing polls", tag: "slept" },
  { title: "remindToPay", sub: "Sends the reminder, and the journal records it", tag: "done" },
];

export const scenarios: { label: string; steps: Step[] }[] = [
  {
    label: "Guest pays",
    steps: [
      ...opening,
      { title: 'ctx.wait("paid")', sub: "Waits up to 12 hours for the payment", tag: "waiting" },
      { title: "ctx.resume(awaitPayment, …)", sub: "The payment webhook's mutation answers the wait", tag: "resumed" },
      { title: "done", sub: "The dates stay held. `expire` never runs", tag: "done" },
    ],
  },
  {
    label: "No payment",
    steps: [
      ...opening,
      { title: 'ctx.wait("paid")', sub: "No payment in 12 hours, so the wait returns null", tag: "null" },
      { title: "expire", sub: "Releases the dates, in one transaction with its record", tag: "done" },
    ],
  },
  {
    label: "Server restarts",
    steps: [
      ...opening,
      { title: "worker stops", sub: "The process restarts while the run waits", tag: "restarted", result: "fail" },
      { title: "replay", sub: "A new worker reads the journal. The reminder does not go out again", tag: "replayed" },
      { title: 'ctx.wait("paid")', sub: "Waits with its original deadline", tag: "waiting" },
    ],
  },
];

export const benefits = [
  {
    title: "Runs live next to your data.",
    text: "Runs, steps and waits are three tables in your Postgres or SQLite database. The worker that runs your jobs runs your workflows too.",
    code: [
      "jobs: { adapter: databaseQueue(), scope: { load } },",
      "// Node: jobs, crons and workflow turns",
      "work(registry);",
    ],
  },
  {
    title: "A step commits with its record.",
    text: "A mutation step writes your data and its journal entry in one transaction. An action step gets a stable `ctx.stepId` for your provider's idempotency key.",
    code: [
      "await stripe.paymentIntents.create(payment, {",
      "  idempotencyKey: ctx.stepId, // the same on every retry",
      "});",
    ],
  },
  {
    title: "A run starts with your write.",
    text: "`ctx.start` runs in the caller's transaction. If the booking rolls back, the run never existed.",
    code: [
      "const booking = await insertBooking(ctx, input);",
      "await ctx.start(awaitPayment, { bookingId: booking.id }, {",
      "  runId: booking.id,",
      "});",
    ],
  },
  {
    title: "Test a day in a millisecond.",
    text: "Move the test clock with `t.jobs.drain`. The run sleeps, sends its reminder and expires on your real database.",
    code: [
      'await t.jobs.drain({ until: new Date("2026-06-02T09:00:00Z") });',
      "const run = await t.registry.workflows.get(awaitPayment, bookingId);",
      'expect(run).toMatchObject({ status: "done" });',
    ],
  },
];
