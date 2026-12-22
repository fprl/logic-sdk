import { expect, test } from "bun:test";

import { isDue, parseSchedule } from "../../src/core/schedule.ts";
import { init } from "../../src/index.ts";

test("cron ticks match lists, stepped ranges, names, weekdays, and leap day", async () => {
  const { cron, createRegistry } = init<{ scope: object }>();
  const task = (schedule: string) => cron({ schedule, scope: {}, async handler() {} });
  const registry = createRegistry({
    modules: {
      ops: {
        hours: task("15,45 9-17/2 * Jan mon-fri"),
        day: task("0 0 13 * FRI"),
        leap: task("0 12 29 feb *"),
        sunday: task("0 1 * * 7"),
      },
    },
  });

  for (const [minute, names] of [
    ["2026-01-05T09:15:00Z", ["ops.hours"]],
    ["2026-01-05T11:45:00Z", ["ops.hours"]],
    ["2026-01-05T10:15:00Z", []],
    ["2026-02-02T09:15:00Z", []],
    ["2026-01-04T09:15:00Z", []],
    ["2026-01-04T01:00:00Z", ["ops.sunday"]],
    ["2026-11-20T00:00:00Z", ["ops.day"]],
    ["2026-10-13T00:00:00Z", ["ops.day"]],
    ["2026-11-19T00:00:00Z", []],
    ["2028-02-28T12:00:00Z", []],
    ["2028-02-29T12:00:00Z", ["ops.leap"]],
  ] as const) {
    expect(await registry.jobs.tick(new Date(minute))).toEqual([...names]);
  }
});

test("time zones: the wall clock there, including across DST changes", () => {
  const nineMadrid = parseSchedule("0 9 * * *");
  expect(isDue(nineMadrid, new Date("2026-07-01T07:00:00Z"), "Europe/Madrid")).toBe(true); // summer, UTC+2
  expect(isDue(nineMadrid, new Date("2026-12-01T08:00:00Z"), "Europe/Madrid")).toBe(true); // winter, UTC+1
  expect(isDue(nineMadrid, new Date("2026-12-01T09:00:00Z"), "Europe/Madrid")).toBe(false);

  // like Laravel: 2:30 doesn't exist the night clocks go forward, and happens twice when they go back
  const twoThirty = parseSchedule("30 2 * * *");
  const minutesOf = (day: string) =>
    Array.from({ length: 24 * 60 }, (_, i) => new Date(Date.parse(day) + i * 60_000)).filter((at) =>
      isDue(twoThirty, at, "Europe/Madrid"),
    );

  expect(minutesOf("2026-03-28T22:00:00Z")).toHaveLength(0); // 29 March: 2:00 → 3:00
  expect(minutesOf("2026-10-24T22:00:00Z").map((at) => at.toISOString())).toEqual([
    "2026-10-25T00:30:00.000Z",
    "2026-10-25T01:30:00.000Z",
  ]);
});

test("a schedule it can't read fails at once, saying what's wrong", () => {
  expect(() => parseSchedule("@daily")).toThrow(
    /needs five fields \(minute hour day month weekday\), like "0 9 \* \* 1"/,
  );

  expect(() => parseSchedule("0 0 9 * * 1")).toThrow(/needs five fields/);
  expect(() => parseSchedule("60 * * * *")).toThrow(/invalid minute: "60"/);
  expect(() => parseSchedule("0 9 * * 1L")).toThrow(/invalid day of week: "1L"/);
  expect(() => parseSchedule("0 9 32 * *")).toThrow(/invalid day of month: "32"/);
  expect(() => parseSchedule("*/0 * * * *")).toThrow(/invalid minute/);
  expect(() => parseSchedule("*/1e1 * * * *")).toThrow(/invalid minute/);
  expect(() => parseSchedule("5/15 * * * *")).toThrow(/invalid minute: "5\/15"/); // ambiguous across crons: write */15 or 5-59/15
  expect(() => parseSchedule("0 17-9 * * *")).toThrow(/invalid hour: "17-9"/);
});
