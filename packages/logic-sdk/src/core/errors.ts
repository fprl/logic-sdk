import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { CodePattern, DomainErrorFor, ErrorDef } from "./types.ts";

/* ────────────────────────────────────────────────────────────────────────────
 * Errors
 * ──────────────────────────────────────────────────────────────────────────── */

export type ErrorKind = "invalid" | "unauthenticated" | "forbidden" | "not_found" | "conflict" | "rejected";

/**
 * An expected failure: a `kind` (a small fixed set), a namespaced `code` and optional `details`. No HTTP here;
 * adapters map kinds to statuses. Anything else thrown (including invalid output or event payloads, which are
 * bugs) is unexpected: adapters answer 500 and report it.
 */
export class DomainError<D = unknown, C extends string = string> extends Error {
  readonly kind: ErrorKind;
  readonly code: C;
  readonly details: D;
  /** The `error(...)` it was raised from. Absent for the built-in ones: `notFound()`, `deny()`, bad input. */
  readonly definition: ErrorDef<any, any> | undefined;
  constructor(kind: ErrorKind, code: C, details?: D, options: { message?: string; definition?: ErrorDef<any, any> } = {}) {
    // logs and AI tool errors show only the message: the code leads it, then the defined message, then the details
    super(`${code}${options.message === undefined ? "" : `: ${options.message}`}${details === undefined ? "" : ` ${JSON.stringify(details)}`}`);
    this.name = "DomainError";
    this.kind = kind;
    this.code = code;
    this.details = details as D;
    this.definition = options.definition;
  }
}

/**
 * `isDomainError(e)`; with the error itself, `isDomainError(e, bookings.minNights)`; or with its code, a module's
 * (`"bookings.*"`) or one (`"bookings.minNights"`), typed once you register your registry. Each narrows `details`.
 */
export function isDomainError(e: unknown): e is DomainError;
export function isDomainError<I, O>(e: unknown, error: ErrorDef<I, O>): e is DomainError<O>;
export function isDomainError<const P extends CodePattern>(e: unknown, code: P): e is DomainErrorFor<P>;
export function isDomainError(e: unknown, match?: string | ErrorDef<any, any>): boolean {
  if (!(e instanceof DomainError)) return false;
  if (match === undefined) return true;
  if (typeof match !== "string") return e.definition === match;
  return match.endsWith(".*") ? e.code.startsWith(match.slice(0, -1)) : e.code === match;
}

/**
 * Whether a job tries again after a failed try, unless its listener or cron says otherwise: anything unexpected yes,
 * a domain error only a `conflict` (someone got there first). Build on it in `retry`:
 * `retry: (e) => isDomainError(e, stock.locked) || defaultRetry(e)`.
 */
export const defaultRetry = (error: unknown): boolean => !(error instanceof DomainError) || error.kind === "conflict";

/** The module part of an id: "bookings" for "bookings.confirm". */
export const moduleOf = (id: string) => id.slice(0, id.indexOf("."));

/** How an unnamed private function (one its module's index doesn't export) is named: `files.(private)`. */
export const PRIVATE = "(private)";

/** What a call its policy refused throws: "bookings.cancel.forbidden", and "files.forbidden" for an unnamed private function. */
export const forbiddenOf = (id: string) => `${id === `${moduleOf(id)}.${PRIVATE}` ? moduleOf(id) : id}.forbidden`;


/** What a schema said, as JSON: `[{ message, path }]`. */
export const describeIssues = (issues: readonly StandardSchemaV1.Issue[]) =>
  issues.map((i) => ({ message: i.message, path: i.path?.map((p) => (typeof p === "object" ? p.key : p)) }));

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
export const unauthenticated = (code = "unauthenticated", details?: unknown) => new DomainError("unauthenticated", code, details);

/**
 * An error and the ones it wraps (`cause`), six deep at most: a driver's error usually arrives wrapped by the ORM,
 * and a caught nested failure wraps that once more.
 */
export function* causes(error: unknown): Generator<object> {
  for (let e = error, i = 0; typeof e === "object" && e !== null && i < 6; e = "cause" in e ? e.cause : undefined, i++) yield e;
}
