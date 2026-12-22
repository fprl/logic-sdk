import { generateText, isStepCount } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { expect, test } from "bun:test";
import { z } from "zod";

import { toAITool, type AIToolOptions, type AIMeta } from "../../src/ai.ts";
import type { CallerLike } from "../../src/index.ts";
import { init } from "../../src/index.ts";
import { memoryDatabase, type Store } from "../support/memory-db.ts";

type Scope = { actor: string | null };
const { fn, event, listener, error, createRegistry } = init<{
  scope: Scope;
  db: Store;
  services: { log: string[] };
  meta: AIMeta;
}>();

const anyone = () => true;
const signedIn = (s: Scope): s is { actor: string } => s.actor !== null;

const added = event({ payload: z.object({ name: z.string() }) });
const items = {
  added,
  tooShort: error({
    details: z.object({ min: z.number(), got: z.number() }),
    message: (d) => `At least ${d.min} characters`,
  }),
  add: fn({
    input: z.object({ name: z.string() }),
    output: z.object({ name: z.string() }),
    authorize: signedIn,
    meta: { ai: { description: "Add an item" } },
    async handler({ db, emit, error }, { name }) {
      if (name === "tiny") throw error(items.tooShort, { min: 5, got: 4 });
      if (name === "crash") throw new Error("connection refused at 10.0.0.3:5432");
      return db.transaction(async (tx) => {
        (tx.rows.items ??= []).push({ name });
        await emit(added, { name }, { db: tx });
        return { name };
      });
    },
  }),
  count: fn({
    output: z.number(),
    authorize: anyone,
    handler: async ({ db }) => (db.rows.items ?? []).length,
  }),
  wipe: fn({ input: z.object({}), handler: async () => {} }),
  onDay: fn({
    input: z.object({ day: z.string().transform((s) => new Date(s)) }),
    authorize: anyone,
    handler: async (_ctx, { day }) => day.toISOString(),
  }),
};

/** An agent inside a function: its ctx is the caller. Returns what the model was told about its tool call. */
const assistant = {
  ask: fn({
    input: z.object({ day: z.unknown() }),
    authorize: anyone,
    async handler(ctx, { day }) {
      const model = agentCalling("onDay", { day });
      await generateText({
        model,
        tools: { onDay: toAITool(ctx, items.onDay) },
        prompt: "Which day?",
        stopWhen: isStepCount(3),
      });

      return toolResultSeenBy(model);
    },
  }),
};

const services = { log: [] as string[] };
const audit = {
  onAdded: listener({
    event: () => added,
    handler: async ({ services }, { name }) => {
      services.log.push(name);
    },
  }),
};

function setup() {
  const db = memoryDatabase();
  services.log.length = 0;
  return {
    db,
    registry: createRegistry({ modules: { items, audit, assistant }, database: { adapter: db }, services }),
  };
}

/** The agent's tools: you pick and name them. */
const toolsFor = (caller: CallerLike<Scope>, options?: AIToolOptions) => ({
  items_add: toAITool(caller, items.add, options),
});

/** A scripted model: calls one tool, then answers. */
function agentCalling(toolName: string, input: unknown) {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };

  return new MockLanguageModelV4({
    doGenerate: [
      {
        content: [{ type: "tool-call", toolCallId: "call_1", toolName, input: JSON.stringify(input) }],
        finishReason: { unified: "tool-calls", raw: undefined },
        usage,
        warnings: [],
      },
      {
        content: [{ type: "text", text: "done" }],
        finishReason: { unified: "stop", raw: undefined },
        usage,
        warnings: [],
      },
    ],
  });
}

/** What the model was told about its tool call, on its second turn. */
const toolResultSeenBy = (model: MockLanguageModelV4) =>
  (model.doGenerateCalls[1]!.prompt.at(-1) as { content: { output: unknown }[] }).content[0]!.output;

test("descriptions: the call option wins, then meta.ai.description, else none", () => {
  const { registry } = setup();
  const caller = registry.as({ actor: "ana" });
  expect(toAITool(caller, items.add, { description: "Add one thing" }).description).toEqual("Add one thing");
  expect(toAITool(caller, items.add).description).toEqual("Add an item");
  expect(toAITool(caller, items.count).description).toBeUndefined();
});

test("a function without input is an object tool the model calls with {}", async () => {
  const { registry } = setup();
  const model = agentCalling("countItems", {});
  await generateText({
    model,
    tools: { countItems: toAITool(registry.as({ actor: "ana" }), items.count) },
    prompt: "How many?",
    stopWhen: isStepCount(3),
  });

  expect(model.doGenerateCalls[0]!.tools?.[0]).toMatchObject({ inputSchema: { type: "object", properties: {} } });
  expect(toolResultSeenBy(model)).toEqual({ type: "json", value: 0 });
});

test("an agent's call runs as the caller: same transaction, events after commit; a function nobody authorized is refused", async () => {
  const { db, registry } = setup();
  // @ts-expect-error nobody said who may call it
  expect(() => toAITool(registry.as({ actor: "ana" }), items.wipe)).toThrow(/needs authorize/);
  const model = agentCalling("items_add", { name: "lamp" });
  const result = await generateText({
    model,
    tools: toolsFor(registry.as({ actor: "ana" })),
    prompt: "Add a lamp",
    stopWhen: isStepCount(3),
  });

  expect(result.text).toEqual("done");
  expect(db.store.rows.items).toEqual([{ name: "lamp" }]);
  expect(services.log).toEqual(["lamp"]);
  expect(toolResultSeenBy(model)).toEqual({ type: "json", value: { name: "lamp" } });
});

test("policies apply to agents too: a denied call reaches the model as an error", async () => {
  const { db, registry } = setup();
  const model = agentCalling("items_add", { name: "lamp" });
  await generateText({
    model,
    tools: toolsFor(registry.as({ actor: null })),
    prompt: "Add a lamp",
    stopWhen: isStepCount(3),
  });

  expect(db.store.rows.items).toBeUndefined();
  expect(toolResultSeenBy(model)).toEqual({
    type: "error-text",
    value: "Error: items.add.forbidden: You can't do that",
  });
});

test("rules the agent broke reach it with their details, so it can recover", async () => {
  const { registry } = setup();
  const model = agentCalling("items_add", { name: "tiny" });
  await generateText({
    model,
    tools: toolsFor(registry.as({ actor: "ana" })),
    prompt: "Add tiny",
    stopWhen: isStepCount(3),
  });

  expect(toolResultSeenBy(model)).toEqual({
    type: "error-text",
    value: 'Error: items.tooShort: At least 5 characters {"min":5,"got":4}',
  });
});

test("unexpected errors never reach the model: it sees internal_error, onError gets the real one", async () => {
  const { registry } = setup();
  const reported: string[] = [];
  const model = agentCalling("items_add", { name: "crash" });
  const tools = toolsFor(registry.as({ actor: "ana" }), { onError: (e) => reported.push((e as Error).message) });
  await generateText({ model, tools, prompt: "Add crash", stopWhen: isStepCount(3) });
  expect(toolResultSeenBy(model)).toEqual({ type: "error-text", value: "Error: internal_error" });
  expect(reported).toEqual(["connection refused at 10.0.0.3:5432"]);
});

test("the model's input is parsed once, by the function's schema: transforms work", async () => {
  const { registry } = setup();
  const caller = registry.as({ actor: "ana" });
  const model = agentCalling("onDay", { day: "2026-01-01" });
  await generateText({
    model,
    tools: { onDay: toAITool(caller, items.onDay) },
    prompt: "Which day?",
    stopWhen: isStepCount(3),
  });

  expect(toolResultSeenBy(model)).toEqual({ type: "text", value: "2026-01-01T00:00:00.000Z" });
  expect(await caller.run(assistant.ask, { day: "2026-01-01" })).toEqual({
    type: "text",
    value: "2026-01-01T00:00:00.000Z",
  });
});

test("in a function, the ctx is the caller, and bad input from the model reaches it as invalidInput, so it can retry", async () => {
  const { registry } = setup();
  const seen = (await registry.as({ actor: "ana" }).run(assistant.ask, { day: 3 })) as { type: string; value: string };
  expect(seen.type).toEqual("error-text");
  expect(seen.value).toContain('invalidInput {"issues":[{"message":');
  expect(seen.value).toContain('"path":["day"]');
});

test("bad input is refused before anyone is asked to approve the call: the model reads why instead", async () => {
  const { registry } = setup();
  const model = agentCalling("onDay", { day: 3 });
  const tools = { onDay: { ...toAITool(registry.as({ actor: "ana" }), items.onDay), needsApproval: true } };
  const result = await generateText({ model, tools, prompt: "Which day?", stopWhen: isStepCount(3) });
  expect(result.content.some((part) => part.type === "tool-approval-request")).toBe(false);
  const seen = toolResultSeenBy(model) as { type: string; value: string };
  expect(seen.type).toEqual("error-text");
  expect(seen.value).toContain('invalidInput {"issues":[{"message":');
});
