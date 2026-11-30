import type { Ctx } from "../logic";

export async function findOrder(ctx: Ctx, id: string) {
  if (id === "missing") throw ctx.error.notFound(); // "orders.notFound", raised in a helper
  return { id };
}
