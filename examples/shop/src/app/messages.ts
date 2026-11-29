import type { DomainError, ErrorKind, Messages } from "logic-sdk";
import type { Shop } from "../registry";

/** What a person reads for each refusal, and where you'd translate it. A new error with no message here is a type error. */
export const messages = {
  "orders.tooManyItems": (d) => `You can order at most ${d.max} items.`,
  "orders.changed": () => "Someone changed this order. Try again.",
  "orders.alreadyCancelled": () => "This order is already cancelled.",
  "orders.notPlaced": (d) => `This order is ${d.status}, so it can't ship.`,
  "catalog.outOfStock": (d) => `${d.sku} just sold out.`,
  "catalog.unknownProduct": (d) => `We don't sell ${d.sku}.`,
} satisfies Messages<Shop>;

/** The library's own refusals (not found, forbidden, bad input) are per function: say them by kind. */
const byKind: Record<ErrorKind, string> = {
  invalid: "Check what you entered.",
  unauthenticated: "Sign in first.",
  forbidden: "You can't do that.",
  not_found: "It's not there anymore.",
  conflict: "Someone got there first. Try again.",
  rejected: "That can't be done.",
};

export const messageFor = (error: DomainError): string =>
  (messages as Record<string, ((details: never) => string) | undefined>)[error.code]?.(error.details as never) ?? byKind[error.kind];
