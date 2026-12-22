import { eq } from "drizzle-orm";
import type { Caller } from "logic-sdk";
import { expect, test, vi } from "vitest";

import { enquiries as enquiriesTable, holds } from "../src/db/schema";
import * as availability from "../src/logic/availability";
import * as bookings from "../src/logic/bookings";
import * as enquiries from "../src/logic/enquiries";
import type { Scope } from "../src/logic/policies";
import * as pricing from "../src/logic/pricing";
import * as properties from "../src/logic/properties";
import * as tasks from "../src/logic/tasks";
import { scopeAs, testRegistry } from "./setup";

const { t, mailer, payments } = await testRegistry();

async function seedProperty(app: Caller<Scope>) {
  return app.run(
    properties.create,
    { name: "Casa Azul", nightlyRate: 120_00, cleaningFee: 60_00, minNights: 2 },
    { scope: scopeAs("owner") },
  );
}

test("owners create properties; guests can't", async () => {
  const p = await seedProperty(t.as(scopeAs("owner")));
  expect(p.name).toEqual("Casa Azul");
  await expect(
    t.as(scopeAs("guest")).run(properties.create, { name: "x", nightlyRate: 1, cleaningFee: 0 }),
  ).rejects.toMatchObject({ kind: "forbidden" });
});

test("pricing: nights × rate + cleaning, with a minimum stay", async () => {
  const app = t.as(scopeAs(null));
  const p = await seedProperty(app);
  expect(await app.run(pricing.priceStay, { propertyId: p.id, from: "2026-07-01", to: "2026-07-04" })).toEqual({
    nights: 3,
    nightly: 120_00,
    cleaning: 60_00,
    total: 420_00,
  });

  await expect(
    app.run(pricing.priceStay, { propertyId: p.id, from: "2026-07-01", to: "2026-07-02" }),
  ).rejects.toMatchObject({ code: "pricing.minNights" });
});

test("enquiry → request → confirm: dates held, enquiry won, task created, guest emailed", async () => {
  const guest = t.as(scopeAs(null, "acc_1", "es"));
  const agent = t.as(scopeAs("agent", "acc_1", "en"));
  const p = await seedProperty(guest);

  const enquiry = await guest.run(enquiries.create, {
    propertyId: p.id,
    guestEmail: "ana@x.com",
    message: "¿Libre en julio?",
  });

  const b = await guest.run(bookings.request, {
    propertyId: p.id,
    checkIn: "2026-07-01",
    checkOut: "2026-07-05",
    guestEmail: "ana@x.com",
    enquiryId: enquiry.id,
  });

  expect([b.status, b.total]).toEqual(["pending", 540_00]);

  const confirmed = await agent.run(bookings.confirm, { bookingId: b.id });
  expect(confirmed.status).toEqual("confirmed");

  expect(
    (await t.db.select().from(holds).where(eq(holds.propertyId, p.id))).map((h: any) => [
      h.from,
      h.to,
      h.reason,
      h.sourceId,
    ]),
  ).toEqual([["2026-07-01", "2026-07-05", "booking", b.id]]);

  expect((await t.db.select().from(enquiriesTable).where(eq(enquiriesTable.id, enquiry.id)))[0].status).toEqual("won");
  expect((await agent.run(tasks.list)).filter((x) => x.bookingId === b.id).map((x) => x.title)).toEqual([
    "Prepare keys",
  ]);

  expect(mailer.sent).toEqual([{ to: "ana@x.com", subject: "Your booking is confirmed", locale: "en" }]);
  expect(t.events.map((e) => e.name)).toEqual(["bookings.confirmed"]);
});

test("a pending booking holds its dates against a second request", async () => {
  const guest = t.as(scopeAs(null));
  const p = await seedProperty(guest);
  const request = (checkIn: string, checkOut: string) =>
    guest.run(bookings.request, { propertyId: p.id, checkIn, checkOut, guestEmail: "g@x.com" });

  const booking = await request("2026-08-01", "2026-08-05");
  await expect(request("2026-08-03", "2026-08-07")).rejects.toMatchObject({ code: "bookings.datesUnavailable" });
  expect(await t.db.select().from(holds).where(eq(holds.propertyId, p.id))).toMatchObject([{ sourceId: booking.id }]);
});

test("back-to-back stays: check-out day is free for the next check-in", async () => {
  const guest = t.as(scopeAs(null));
  const agent = t.as(scopeAs("agent"));
  const p = await seedProperty(guest);
  for (const [i, o] of [
    ["2026-09-01", "2026-09-04"],
    ["2026-09-04", "2026-09-06"],
  ] as const) {
    const b = await guest.run(bookings.request, { propertyId: p.id, checkIn: i, checkOut: o, guestEmail: "g@x.com" });
    await agent.run(bookings.confirm, { bookingId: b.id });
  }

  expect((await t.db.select().from(holds).where(eq(holds.propertyId, p.id))).length).toEqual(2);
});

test("the database constraint is the real guarantee against overlaps", async () => {
  const p = await seedProperty(t.as(scopeAs("owner")));
  await t.db
    .insert(holds)
    .values({ propertyId: p.id, from: "2026-10-01", to: "2026-10-05", reason: "booking", sourceId: "x" });

  let code = "";
  try {
    await t.db.transaction((sp: any) =>
      sp
        .insert(holds)
        .values({ propertyId: p.id, from: "2026-10-03", to: "2026-10-04", reason: "booking", sourceId: "y" }),
    );
  } catch (e: any) {
    code = e.code ?? e.cause?.code;
  }

  expect(code).toEqual("23P01");
});

test("cancel releases the dates", async () => {
  const guest = t.as(scopeAs(null));
  const agent = t.as(scopeAs("agent"));
  const p = await seedProperty(guest);
  const range = { propertyId: p.id, from: "2026-07-10", to: "2026-07-12" };
  const b = await guest.run(bookings.request, {
    propertyId: p.id,
    checkIn: range.from,
    checkOut: range.to,
    guestEmail: "g@x.com",
  });

  await agent.run(bookings.confirm, { bookingId: b.id });
  expect((await guest.run(availability.check, range)).available).toEqual(false);
  await agent.run(bookings.cancel, { bookingId: b.id });
  expect((await guest.run(availability.check, range)).available).toEqual(true);
  await expect(agent.run(bookings.cancel, { bookingId: b.id })).rejects.toMatchObject({
    code: "bookings.alreadyCancelled",
  });
});

test("record rule: owners may drop a pending request, but a confirmed stay needs an agent", async () => {
  const guest = t.as(scopeAs(null));
  const owner = t.as(scopeAs("owner"));
  const p = await seedProperty(guest);
  const req = (checkIn: string, checkOut: string) =>
    guest.run(bookings.request, { propertyId: p.id, checkIn, checkOut, guestEmail: "g@x.com" });

  const pending = await req("2026-11-01", "2026-11-03");
  expect((await owner.run(bookings.cancel, { bookingId: pending.id })).status).toEqual("cancelled");

  const stay = await req("2026-11-10", "2026-11-12");
  await t.as(scopeAs("agent")).run(bookings.confirm, { bookingId: stay.id });
  await expect(owner.run(bookings.cancel, { bookingId: stay.id })).rejects.toMatchObject({
    kind: "forbidden",
    code: "bookings.cancel.forbidden",
  });

  // The staff policy runs before the record rule.
  await expect(guest.run(bookings.cancel, { bookingId: stay.id })).rejects.toMatchObject({ kind: "forbidden" });
});

test("owner blocks go through availability's rules", async () => {
  const owner = t.as(scopeAs("owner"));
  const guest = t.as(scopeAs(null));
  const p = await seedProperty(owner);
  await owner.run(availability.block, {
    propertyId: p.id,
    from: "2026-12-20",
    to: "2026-12-27",
    reason: "owner_block",
  });

  await expect(
    guest.run(bookings.request, {
      propertyId: p.id,
      checkIn: "2026-12-24",
      checkOut: "2026-12-26",
      guestEmail: "g@x.com",
    }),
  ).rejects.toMatchObject({ kind: "conflict", code: "bookings.datesUnavailable" });

  await expect(
    guest.run(availability.block, { propertyId: p.id, from: "2026-01-01", to: "2026-01-02", reason: "maintenance" }),
  ).rejects.toMatchObject({ kind: "forbidden" });

  const stranger = t.as(scopeAs("owner", "acc_2"));
  await expect(
    stranger.run(availability.block, { propertyId: p.id, from: "2026-01-01", to: "2026-01-02", reason: "maintenance" }),
  ).rejects.toMatchObject({ kind: "not_found" });
});

test("checkout: charges and confirms, or refunds when the booking was cancelled meanwhile", async () => {
  const guest = t.as(scopeAs("guest"));
  const p = await seedProperty(guest);
  const b = await guest.run(bookings.request, {
    propertyId: p.id,
    checkIn: "2026-07-20",
    checkOut: "2026-07-23",
    guestEmail: "g@x.com",
  });

  const out = await guest.run(bookings.checkout, { bookingId: b.id });
  expect([out.booking.status, out.chargeId]).toEqual(["confirmed", "ch_1"]);
  expect(payments.charges.get("ch_1")).toEqual({ amount: 420_00, refunded: false });

  const b2 = await guest.run(bookings.request, {
    propertyId: p.id,
    checkIn: "2026-07-26",
    checkOut: "2026-07-29",
    guestEmail: "h@x.com",
  });

  // an agent cancels the booking while the guest pays
  const agent = t.as(scopeAs("agent"));
  const { charge } = payments;
  vi.spyOn(payments, "charge").mockImplementationOnce(async (input) => {
    await agent.run(bookings.cancel, { bookingId: b2.id });

    return charge(input);
  });

  await expect(guest.run(bookings.checkout, { bookingId: b2.id })).rejects.toMatchObject({
    code: "bookings.notPending",
  });

  expect(payments.charges.get("ch_2")).toEqual({ amount: 420_00, refunded: true });
  expect((await agent.run(bookings.get, { bookingId: b2.id })).status).toEqual("cancelled");

  // no forged admin: the guest can pay, but still can't read or confirm bookings directly
  await expect(guest.run(bookings.get, { bookingId: b.id })).rejects.toMatchObject({ kind: "forbidden" });
  await expect(guest.run(bookings.confirm, { bookingId: b2.id })).rejects.toMatchObject({ kind: "forbidden" });
  // paying for a confirmed booking is refused before any charge
  await expect(guest.run(bookings.checkout, { bookingId: b.id })).rejects.toMatchObject({
    code: "bookings.notPending",
  });

  expect(payments.charges.size).toEqual(2);
});

test("tenancy: another account can't see the booking", async () => {
  const guest = t.as(scopeAs(null, "acc_1"));
  const p = await seedProperty(guest);
  const b = await guest.run(bookings.request, {
    propertyId: p.id,
    checkIn: "2026-07-01",
    checkOut: "2026-07-03",
    guestEmail: "g@x.com",
  });

  await expect(t.as(scopeAs("agent", "acc_2")).run(bookings.confirm, { bookingId: b.id })).rejects.toMatchObject({
    code: "bookings.notFound",
  });
});
