import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Caller, ErrorDef, Fn } from "./types.ts";

/* ────────────────────────────────────────────────────────────────────────────
 * Errors
 * ──────────────────────────────────────────────────────────────────────────── */

export type ErrorKind = "invalid" | "unauthenticated" | "forbidden" | "not_found" | "conflict" | "rejected";

/** What an error says when nobody wrote a message: a sentence for people, by kind, never the code. */
export const defaultMessage: Record<ErrorKind, string> = {
  invalid: "Invalid input",
  unauthenticated: "Not signed in",
  forbidden: "You can't do that",
  not_found: "Not found",
  conflict: "Conflict",
  rejected: "Not possible",
};

/**
 * An expected failure: a `kind` (a small fixed set), a namespaced `code` and its `details`. No HTTP here; integrations map
 * kinds to statuses. Anything else thrown (including invalid output or event payloads, which are bugs) is unexpected:
 * integrations answer 500 and report it.
 */
export class AppError<C extends string = string, D = unknown> extends Error {
  readonly kind: ErrorKind;
  readonly code: C;
  readonly details: D;
  /** The `error(...)` it was raised from: what `.is()` checks. Absent for the built-in ones (not found, forbidden, bad input). */
  readonly definition: ErrorDef<any, any, any> | undefined;
  /** Where it was raised: the call path, outermost first (`["bookings.confirm", "availability.hold"]`). */
  readonly trail: readonly string[];
  constructor(kind: ErrorKind, code: C, details?: D, options: { message?: string; definition?: ErrorDef<any, any, any>; trail?: readonly string[] } = {}) {
    super(options.message ?? defaultMessage[kind]);
    this.name = "AppError";
    this.kind = kind;
    this.code = code;
    this.details = details as D;
    this.definition = options.definition;
    this.trail = options.trail ?? [];
  }
}

/** Whether it's an expected failure (`AppError`) rather than a bug. To check for one in particular: `minNights.is(e)`. */
export const isAppError = (e: unknown): e is AppError => e instanceof AppError;

/** An error's message from its definition: `"Stay at least $min nights"` takes `details.min`. */
export const messageOf = (message: string | ((details: any) => string) | undefined, details: unknown, kind: ErrorKind): string => {
  if (typeof message === "function") return message(details);
  if (message === undefined) return defaultMessage[kind];
  const values = (details ?? {}) as Record<string, unknown>;
  return message.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, key: string) => (key in values ? String(values[key]) : whole));
};

/** A `Caller` from a scope and how it runs: `try` gives the value, or the expected failure as a value. Anything unexpected still throws. */
export function callerOf<S extends object, E>(scope: S, run: (fn: Fn, ...args: any[]) => Promise<unknown>): Caller<S, E> {
  const attempt = async (fn: Fn, ...args: any[]) => {
    try {
      return { ok: true, value: await run(fn, ...args) };
    } catch (error) {
      if (error instanceof AppError) return { ok: false, error };
      throw error;
    }
  };
  // SAFETY: run and attempt take what Caller's typed signatures take; the error's code is typed by the registry
  return { scope, run, try: attempt } as never;
}

/** The module part of an id: "bookings" for "bookings.confirm". */
export const moduleOf = (id: string) => id.slice(0, id.indexOf("."));

/** How an unnamed private function (one its module's index doesn't export) is named: `files.(private)`. */
export const PRIVATE = "(private)";

/** What a call its policy refused throws: "bookings.cancel.forbidden", and "files.forbidden" for an unnamed private function. */
export const forbiddenOf = (id: string) => `${id === `${moduleOf(id)}.${PRIVATE}` ? moduleOf(id) : id}.forbidden`;

/** What a schema said, as JSON: `[{ message, path }]`. */
export const describeIssues = (issues: readonly StandardSchemaV1.Issue[]) =>
  issues.map(({ message, path }) => path === undefined
    ? { message }
    : { message, path: path.map((p) => (typeof p === "object" ? p.key : p)) });

/** A payload that stopped matching its event's schema (a deploy changed it while it waited): delivering again won't help. */
export class StalePayload extends Error {}

/**
 * A mutation's commit after a nested mutation failed and was caught: the transaction they share is doomed. Its
 * `cause` is that failure, and retries (a transaction's, a job's) treat it as the cause would be treated.
 */
export class CaughtNestedFailure extends Error {}

/**
 * Throw where there's no valid session, outside your functions (a route, a middleware): `toResponse` makes it a 401.
 * Inside a function, a policy answers instead (a scope with no actor, then `forbidden`).
 */
export const unauthenticated = (code = "unauthenticated", details?: unknown) => new AppError("unauthenticated", code, details);

/**
 * An error and the ones it wraps (`cause`), six deep at most: a driver's error usually arrives wrapped by the ORM,
 * and a caught nested failure wraps that once more.
 */
export function* causes(error: unknown): Generator<object> {
  for (let e = error, i = 0; typeof e === "object" && e !== null && i < 6; e = "cause" in e ? e.cause : undefined, i++) yield e;
}
