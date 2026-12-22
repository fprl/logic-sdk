# Example: bookings

Six modules written with `logic-sdk`, served by Hono on Node, stored in Postgres.

| Module | Owns | Highlights |
|---|---|---|
| `properties` | `properties` | owners create; tenant-scoped reads |
| `availability` | `availability_holds` | `check`, `hold`/`release` (internal), `block` (owners). A Postgres exclusion constraint makes overlaps impossible |
| `pricing` | nothing | `priceStay` runs `properties.get`; minimum nights rule |
| `enquiries` | `enquiries` | a listener marks the enquiry won when bookings emits `confirmed` |
| `bookings` | `bookings` | `request` holds dates and starts `awaitPayment`. The run waits 12 hours before it requests a reminder. It waits up to 12 more hours for payment before it releases unpaid dates. `checkout` confirms the booking and resumes the run. |
| `tasks` | `tasks` | a listener creates a task and emails the guest in their locale |

Run `bun install` from the repository root. Run `bun run build` there. Open `examples/bookings` and run these commands.

```bash
bun run db          # Postgres 17 in Docker on 127.0.0.1:5440
bun run db:migrate
bun run dev         # http://localhost:3000
bun run test        # Vitest on Node; Postgres via PGlite in-process, no Docker needed
bun run logic-sdk graph  # the CLI: list, show, graph
bun run test:pg     # the same suite on the Docker Postgres, plus a race between three requests for overlapping dates
```

```bash
curl -X POST localhost:3000/rpc/properties/create \
  -H 'content-type: application/json' -H 'x-user: ana:owner' \
  -d '{"json":{"name":"Casa","nightlyRate":10000,"cleaningFee":0,"minNights":1}}'
```

The tables are in `src/db/schema.ts`. Run `bun run db:generate` after schema changes or SDK upgrades, then `bun run db:migrate`. The exclusion constraint is at the end of the initial migration, by hand: Drizzle can't describe it. Tests use the same migrations.

## Who may call what

- **Policies** are plain functions in `src/logic/policies.ts` (`anyone`, `member`, `staff`, `owner`, `agent`). A function opts in with `authorize: staff`; the guard narrows `ctx.scope`, so `ctx.scope.actor` is never null inside.
- **`src/rpc.ts` is the API:** the functions a client may call, as oRPC procedures (`toORPCProcedure`, which needs `authorize`). The rest are internal: other modules `run` them, nobody calls them over the wire.
- **Record rules** run in `handler`, after loading with `accountId`: `if (!canCancel(ctx.scope.actor, booking)) throw ctx.error.deny()` (`src/logic/bookings/bookings.ts`). Another account's booking is a 404.
- **Checkout uses the guest's scope.** It reads the booking, charges the guest, then opens a transaction to confirm it. A failed confirmation refunds the charge.

Read in this order: `src/logic/init.ts` → `src/logic/policies.ts` → `src/logic/registry.ts` → `src/logic/bookings/bookings.ts` → `src/logic/bookings/unpaid.ts` → `src/logic/enquiries.ts` → `src/rpc.ts` → `src/server.ts` → `test/app.test.ts`.
