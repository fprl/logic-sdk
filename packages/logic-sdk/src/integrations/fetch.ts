import { isAppError, type ErrorKind } from "../core/errors.ts";

/** Error kind → HTTP status. The only place statuses exist: core errors know nothing about HTTP. */
export const statusOf: Record<ErrorKind, number> = {
  invalid: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rejected: 422,
};

/**
 * An app error as a JSON response, `{ error: { kind, code, message, details } }` with its status, for your own routes
 * (Hono, Next route handlers, anything web-standard). Anything else is thrown again, so your framework makes the 500
 * and logs it, and its message never reaches the client.
 *
 * ```ts
 * app.post("/orders", async (c) => {
 *   try {
 *     return c.json(await c.var.caller.run(orders.place, await c.req.json()), 201);
 *   } catch (e) {
 *     return toResponse(e);
 *   }
 * });
 * ```
 */
export function toResponse(error: unknown): Response {
  if (!isAppError(error)) throw error;

  return Response.json(
    { error: { kind: error.kind, code: error.code, message: error.message, details: error.details } },
    { status: statusOf[error.kind] },
  );
}
