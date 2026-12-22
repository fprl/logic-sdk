import { expect, test } from "vitest";

import * as availability from "../src/logic/availability";
import * as bookings from "../src/logic/bookings";
import * as properties from "../src/logic/properties";
import { scopeAs, testRegistry } from "./setup";

const { t, mailer } = await testRegistry({ jobs: "manual" });

const reminderAt = new Date("2026-06-01T21:00:00Z");

const expiresAt = new Date("2026-06-02T09:00:00Z");

async function requestBooking() {
  const guest = t.as(scopeAs("guest"));
  const owner = t.as(scopeAs("owner"));
  const property = await owner.run(properties.create, { name: "Casa Azul", nightlyRate: 12000, cleaningFee: 0 });
  const range = { propertyId: property.id, from: "2026-07-01", to: "2026-07-04" };
  const { id: bookingId } = await guest.run(bookings.request, {
    propertyId: property.id,
    checkIn: range.from,
    checkOut: range.to,
    guestEmail: "g@x.com",
  });

  return { guest, bookingId, range };
}

test("an unpaid booking sends one reminder and releases the hold at the deadline", async () => {
  const { guest, bookingId, range } = await requestBooking();
  await t.jobs.drain({ until: reminderAt });
  const run = () => t.registry.workflows.get(bookings.awaitPayment, bookingId);
  expect(await run()).toMatchObject({ status: "waiting", waitingFor: "paid", deadline: expiresAt.toISOString() });
  expect(mailer.sent.map((mail) => mail.subject)).toEqual(["Payment reminder"]);
  expect(await guest.run(availability.check, range)).toEqual({ available: false });

  await t.jobs.drain({ until: expiresAt });
  expect(await run()).toMatchObject({ status: "done" });
  expect(await t.as(scopeAs("agent")).run(bookings.get, { bookingId })).toMatchObject({ status: "expired" });
  expect(await guest.run(availability.check, range)).toEqual({ available: true });
  expect(mailer.sent.map((mail) => mail.subject)).toEqual(["Payment reminder"]);
});

test("running the payment reminder step twice sends one reminder", async () => {
  const { guest, bookingId } = await requestBooking();
  await guest.run(bookings.remindToPay, { bookingId });
  await guest.run(bookings.remindToPay, { bookingId });
  await t.jobs.drain();
  expect(mailer.sent.map((mail) => mail.subject)).toEqual(["Payment reminder"]);
});

test("checkout before the reminder resumes the run and keeps the hold", async () => {
  const { guest, bookingId, range } = await requestBooking();
  await guest.run(bookings.checkout, { bookingId });
  await t.jobs.drain({ until: expiresAt });
  expect(await t.registry.workflows.get(bookings.awaitPayment, bookingId)).toMatchObject({ status: "done" });
  expect(await guest.run(availability.check, range)).toEqual({ available: false });
  expect(mailer.sent.map((mail) => mail.subject)).toEqual(["Your booking is confirmed"]);
});

test("staff can cancel a pending booking and its payment run", async () => {
  const { guest, bookingId, range } = await requestBooking();
  await t.as(scopeAs("agent")).run(bookings.cancel, { bookingId });
  await t.jobs.drain({ until: expiresAt });
  expect(await t.registry.workflows.get(bookings.awaitPayment, bookingId)).toMatchObject({ status: "cancelled" });
  expect(await guest.run(availability.check, range)).toEqual({ available: true });
  expect(mailer.sent).toEqual([]);
});
