import { canonical, isPlainObject } from "./jobs.ts";

// JSONB cannot represent a NUL or an unpaired surrogate.
const invalidText = (text: string) => text.includes("\0") || /[\uD800-\uDFFF]/u.test(text);

/** SQL null is root absence; the JSON text "null" is an actual value. */
export function encodeWorkflowValue(value: unknown, what: string): string | null {
  if (value === undefined) return null;
  const seen = new Set<object>();
  function fail(path: string, reason: string): never {
    throw new Error(`[logic-sdk] ${what} isn't plain data${path ? ` at ${path}` : ""}: ${reason}. Workflow values must round-trip as JSON.`);
  }
  function check(item: unknown, path: string): void {
    if (item === null || typeof item === "boolean") return;
    if (typeof item === "string") {
      if (invalidText(item)) fail(path, "a string with a NUL or unpaired surrogate");
      return;
    }
    if (typeof item === "number") {
      if (Object.is(item, -0) || !Number.isFinite(item)) fail(path, Object.is(item, -0) ? "-0" : String(item));
      return;
    }
    if (typeof item !== "object") fail(path, typeof item);
    if (seen.has(item)) fail(path, "a circular reference");
    seen.add(item);
    if (Array.isArray(item) && Object.getPrototypeOf(item) === Array.prototype) {
      for (let i = 0; i < item.length; i++) {
        const property = Object.getOwnPropertyDescriptor(item, i);
        const index = `${path}[${i}]`;
        if (!property || !("value" in property)) fail(index, "a hole or accessor");
        check(property.value, index);
      }
      if (Reflect.ownKeys(item).length !== item.length + 1) fail(path, "an array with extra properties");
    } else {
      if (!isPlainObject(item)) fail(path, "an object with a non-plain prototype");
      for (const key of Reflect.ownKeys(item)) {
        const property = Object.getOwnPropertyDescriptor(item, key)!;
        if (typeof key !== "string" || !property.enumerable || !("value" in property))
          fail(path, `a property JSON cannot preserve: ${String(key)}`);
        if (invalidText(key)) fail(path, "a key with a NUL or unpaired surrogate");
        check(property.value, path ? `${path}.${key}` : key);
      }
    }
    seen.delete(item);
  }
  check(value, "");
  return canonical(value);
}

export function decodeWorkflowValue(text: string | null): unknown {
  // JSONB can reorder keys. Replay and first dispatch must see the same ordering.
  return text === null ? undefined : JSON.parse(canonical(JSON.parse(text)));
}
