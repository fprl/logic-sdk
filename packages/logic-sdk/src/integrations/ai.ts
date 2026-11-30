import { asSchema, jsonSchema, tool, type Tool } from "ai";
import { isAppError } from "../core/errors.ts";
import type { CallerLike, FnIn, FnOut, PublishableFn, ScopeOfFn } from "../core/types.ts";

/**
 * What this integration reads from a function's `meta`. Add it to your meta shape:
 * `init<{ meta: AIMeta & AppMeta }>()`, then `meta: { ai: { description: "Use when the customer asks to cancel an order" } }`.
 */
export type AIMeta = {
  ai?: {
    /** What the model reads to decide when to call it. Optional, but models pick tools better with one. */
    description?: string;
  };
};

export interface AIToolOptions {
  /** Overrides `meta.ai.description` for this tool. */
  description?: string;
  /** Unexpected (non-domain) errors. The model only sees "internal_error". Default: console.error. */
  onError?: (error: unknown) => void;
}

/** `meta.ai` as `AIMeta` types it where you write it (meta is stored loose). */
const aiMeta = (fn: { meta?: Readonly<Record<string, unknown>> }) => fn.meta?.ai as { description?: string } | undefined;

/** What a function without input looks like to the model: an object with nothing in it. It sends `{}`, which run ignores. */
const noInput = jsonSchema<any>({ type: "object", properties: {}, additionalProperties: false });

/**
 * The function's input as the AI SDK sees it: its JSON Schema, and a check before anything runs. Bad input is an
 * invalid tool call, so the SDK never asks anyone to approve it, and the model reads the issues and can fix them.
 * Valid input goes on as the model sent it, not parsed: `run` parses it, and a transform must run once.
 */
const checkedInput = (schema: NonNullable<PublishableFn["input"]>) =>
  jsonSchema<any>(() => asSchema(schema).jsonSchema, {
    async validate(value) {
      const checked = await schema["~standard"].validate(value);
      if (!checked.issues) return { success: true, value };
      const issues = checked.issues.map((i) => ({ message: i.message, path: i.path?.map((p) => (typeof p === "object" ? p.key : p)) }));
      return { success: false, error: new Error(`invalidInput ${JSON.stringify({ issues })}`) };
    },
  });

/**
 * One function as an AI SDK tool, run as `caller`: the agent goes through the same policy, validation, transaction
 * and events as your HTTP API. You name it, like any AI SDK tool, and list the ones an agent gets. It needs
 * `authorize`: the model acts for someone else.
 *
 * ```ts
 * const caller = registry.as(await scopeFrom(request));
 * await generateText({ model, prompt, tools: { confirmBooking: toAITool(caller, bookings.confirm) } });
 * ```
 *
 * App errors reach the model (it sees the code, the message and the details, and can react). Anything unexpected is reported
 * to `onError` and the model gets "internal_error", so internals never land in its context.
 */
export function toAITool<F extends PublishableFn>(
  caller: CallerLike<ScopeOfFn<F>>,
  fn: F,
  options: AIToolOptions = {},
): Tool<FnIn<F>, FnOut<F>> {
  if (!fn.authorize) throw new Error("[logic-sdk] toAITool publishes a function, so it needs authorize: say who may call it (everyone is `authorize: anyone`).");
  const onError = options.onError ?? ((e) => console.error("[logic-sdk] tool failed unexpectedly", e));
  return tool({
    description: options.description ?? aiMeta(fn)?.description,
    inputSchema: fn.input ? checkedInput(fn.input) : noInput,
    outputSchema: fn.output && jsonSchema<any>(() => asSchema(fn.output).jsonSchema),
    async execute(input, { abortSignal }) {
      try {
        return await caller.run(fn, input, { signal: abortSignal });
      } catch (e) {
        // the model gets the code, the message and the details, so it can recover (suggest other dates, ask again)
        if (isAppError(e)) {
          throw new Error(`${e.code}: ${e.message}${e.details === undefined ? "" : ` ${JSON.stringify(e.details)}`}`, { cause: e });
        }
        onError(e);
        throw new Error("internal_error");
      }
    },
  }) as Tool<FnIn<F>, FnOut<F>>;
}
