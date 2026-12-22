---
"logic-sdk": minor
---

**Breaking: `fn` replaces `query`, `mutation` and `action`.** One kind of function, with everything on its `ctx`. The SDK no longer opens a transaction for you: open it with your ORM, and hand it on with `{ db: tx }`.

```ts
export const cancel = fn({
  input: z.object({ bookingId: z.uuid() }),
  authorize: member,
  async handler(ctx, { bookingId }) {
    return ctx.db.transaction(async (tx) => {
      const { accountId } = ctx.scope;
      const booking = await lockBooking(tx, { accountId, bookingId });
      if (!booking) throw ctx.error.notFound();
      if (booking.status === "cancelled") return booking;

      await ctx.run(availability.release, { sourceId: booking.id }, { db: tx });
      await ctx.emit(cancelled, { bookingId }, { db: tx });

      return setStatus(tx, { accountId, bookingId: booking.id, status: "cancelled" });
    });
  },
});
```

The called function gets `tx` as its `ctx.db`, and so does everything it calls. `emit` and `schedule` return a promise and write their jobs at the call, through the `db` you pass. With a jobs table, a savepoint that rolls back takes its events with it.

**To migrate your code:**

- Change every `query`, `mutation` and `action` to `fn`. In each one that writes, wrap the work in `ctx.db.transaction(async (tx) => ...)` and use `tx` inside.
- Inside a transaction, pass `{ db: tx }` to `ctx.run`, `emit`, `schedule`, `start`, `resume` and `cancel`, and await each one. **On Postgres nothing warns you when you forget:** that write or event commits on its own, and stays if your transaction rolls back.
- In `Config`, `db` is your ORM's own type: `DrizzlePgDatabase`, `DrizzlePgDatabase<typeof relations>`, or `DrizzleSqliteDatabase<ReturnType<typeof open>>`. `DrizzleDb`, `DrizzleTx`, `DrizzleReader` and `ReadWrite` are gone. `Ctx<Config>` replaces `QueryCtx`, `MutationCtx` and `ActionCtx`.
- Use `ctx.step(expire, { bookingId })` in a workflow. A step tries 3 times by default. Make steps safe to run twice: check your own row in the same transaction and stop, or give `ctx.stepId` to the provider. Use `attempts: 1` for a provider with no idempotency key. A crash on the last try can end in `unknownOutcome`.
- Helpers take the database and the exact values they need. Return data from the helper and raise app errors in the function.
- Turn on your linter's `no-floating-promises`: a statement you don't await can run after its transaction ended.

Past a listener's `timeout`, its `ctx` refuses `emit`, `schedule`, `start`, `resume` and `cancel` too, not only `run`: a late try can't queue work that its retry queues again.

**No longer done for you:** a transaction that loses a race (a deadlock, a serialization failure) isn't run again, and `transactionAttempts` and an adapter's `retryable` are gone. Jobs and workflow steps still try again when they have `attempts` left.

**Fixes:**

- Two workers claiming at the same moment could run two jobs of one listener `key` at once on Postgres.
- A workflow step whose own transaction always failed to commit (a deferred constraint, for example), or whose error held text Postgres can't store (a NUL), ran again forever. It now uses up its attempts, and your handler gets the error.
- A typo in a union inside an event's payload compiled, and failed at `emit`. So did running a function of another `init()`.
