import { assertPlain, canonical } from "./jobs.ts";

/** SQL null is root absence; the JSON text "null" is an actual value. */
export function encodeWorkflowValue(value: unknown, what: string): string | null {
  if (value === undefined) return null;

  assertPlain(value, what, "Use JSON values and plain objects", false);
  return canonical(value);
}

export function decodeWorkflowValue(text: string | null): unknown {
  // JSONB can reorder keys. Replay and first dispatch must see the same ordering.
  return text === null ? undefined : JSON.parse(canonical(JSON.parse(text)));
}
