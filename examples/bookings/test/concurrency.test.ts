import { eq } from "drizzle-orm";
import { isAppError } from "logic-sdk";
import { sqlState } from "logic-sdk/drizzle/pg";
import { expect, test } from "vitest";

import { db } from "../src/db/client";
import { holds } from "../src/db/schema";
import * as bookings from "../src/logic/bookings";
import * as properties from "../src/logic/properties";
import { makeRegistry } from "../src/logic/registry";
import { memoryMailer, memoryPayments } from "../src/logic/services";
import { scopeAs } from "./setup";

// PGlite runs one transaction at a time, so it can't race. This needs real Postgres:
// bun run db && bun run test:pg
test.runIf(Boolean(process.env.DATABASE_URL))(
  "overlapping requests at once: one wins, the rest get a clean conflict",
  async () => {
    const registry = makeRegistry(db, { mailer: memoryMailer(), payments: memoryPayments() });
    const as = (role: Parameters<typeof scopeAs>[0]) => registry.as(scopeAs(role, "acc_race")); // real commits: keep them out of other tests' account
    for (let round = 0; round < 10; round++) {
      const p = await as("owner").run(properties.create, {
        name: "Race",
        nightlyRate: 1,
        cleaningFee: 0,
        minNights: 1,
      });

      const outcomes = await Promise.allSettled(
        ["2026-07-01/2026-07-05", "2026-07-03/2026-07-07", "2026-07-04/2026-07-06"].map((r, i) => {
          const [checkIn, checkOut] = r.split("/") as [string, string];

          return as(null).run(bookings.request, { propertyId: p.id, checkIn, checkOut, guestEmail: `g${i}@x.com` });
        }),
      );

      const results = outcomes.map((o) => {
        if (o.status === "fulfilled") return "won";
        if (isAppError(o.reason)) return o.reason.code;

        return `raw ${sqlState(o.reason) ?? String(o.reason)}`;
      });

      expect(results.filter((result) => result === "won")).toHaveLength(1);
      for (const result of results.filter((result) => result !== "won")) {
        expect(["availability.datesUnavailable", "bookings.datesUnavailable"]).toContain(result);
      }

      expect(await db.select().from(holds).where(eq(holds.propertyId, p.id))).toHaveLength(1);
    }
  },
);
