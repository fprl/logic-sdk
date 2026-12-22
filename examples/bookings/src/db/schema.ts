import { sql } from "drizzle-orm";
import { check, date, integer, text, timestamp, uuid, snakeCase } from "drizzle-orm/pg-core";

export {
  jobsTable,
  cronRunsTable,
  workflowRunsTable,
  workflowStepsTable,
  workflowInboxTable,
} from "logic-sdk/drizzle/pg";

export const properties = snakeCase.table("properties", {
  id: uuid().primaryKey().defaultRandom(),
  accountId: text().notNull(),
  name: text().notNull(),
  nightlyRate: integer().notNull(), // cents
  cleaningFee: integer().notNull(), // cents
  minNights: integer().notNull().default(1),
});

export const holds = snakeCase.table(
  "availability_holds",
  {
    id: uuid().primaryKey().defaultRandom(),
    propertyId: uuid().notNull(),
    from: date().notNull(), // inclusive
    to: date().notNull(), // exclusive (checkout day)
    reason: text({ enum: ["booking", "owner_block", "maintenance", "channel_sync"] }).notNull(),
    sourceId: text().notNull(),
  },
  (t) => [check("availability_holds_date_range", sql`${t.from} < ${t.to}`)],
);

export const enquiries = snakeCase.table("enquiries", {
  id: uuid().primaryKey().defaultRandom(),
  accountId: text().notNull(),
  propertyId: uuid().notNull(),
  guestEmail: text().notNull(),
  message: text().notNull(),
  status: text({ enum: ["open", "won", "lost"] })
    .notNull()
    .default("open"),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const bookings = snakeCase.table("bookings", {
  id: uuid().primaryKey().defaultRandom(),
  accountId: text().notNull(),
  propertyId: uuid().notNull(),
  enquiryId: uuid(),
  guestEmail: text().notNull(),
  checkIn: date().notNull(),
  checkOut: date().notNull(),
  total: integer().notNull(), // cents
  status: text({ enum: ["pending", "confirmed", "cancelled", "expired"] })
    .notNull()
    .default("pending"),
  remindedAt: timestamp({ withTimezone: true }),
});

export const tasks = snakeCase.table("tasks", {
  id: uuid().primaryKey().defaultRandom(),
  accountId: text().notNull(),
  title: text().notNull(),
  bookingId: uuid(),
  status: text({ enum: ["todo", "done"] })
    .notNull()
    .default("todo"),
});
