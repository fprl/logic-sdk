import { expect, test } from "bun:test";
import { decideRun, decideStep } from "../../src/core/workflows.ts";

const ownership = { owned: true } as const;
const settlement = { ownership: "owned", misuse: false, unresolvedAction: false } as const;
const runFacts = {
  claim: { scheduled: true, due: true, wait: "none" },
  parkSleep: { ...settlement, eligible: true },
  parkWait: { ...settlement, eligible: true, matchingInbox: false },
  complete: { ...settlement, outstanding: false, validOutput: true },
  fail: ownership,
  retry: { reset: "keep" },
  cancel: { caller: "external" },
  resume: { matchesWait: true, timed: true, beforeDeadline: true },
  start: { equalInput: true },
  extend: { ...ownership, withinRenewalCap: true },
  reserveAction: { ...ownership, eligible: true },
  recordStep: { ...ownership, eligible: true },
  backoff: { ...settlement, eligible: true },
  prune: { finishedBeforeCutoff: true },
} as const;

const runs = {
  waiting:   ["claim", "lost", "lost", "lost", "lost", false, "cancel", "resume", "existing", "lost", "lost", "lost", "lost", 0],
  running:   ["claim", "parkSleep", "parkWait", "complete", "fail", false, "cancel", "keep", "existing", "extend", "reserveAction", "recordStep", "backoff", 0],
  done:      [false, "lost", "lost", "lost", "lost", false, false, "finished", "existing", "lost", "lost", "lost", "lost", "prune"],
  failed:    [false, "lost", "lost", "lost", "lost", "retry", "cancel", "keep", "existing", "lost", "lost", "lost", "lost", 0],
  cancelled: [false, "lost", "lost", "lost", "lost", false, false, "finished", "existing", "lost", "lost", "lost", "lost", "prune"],
  missing:   [false, "lost", "lost", "lost", "lost", false, false, "missing", "insert", "lost", "lost", "lost", "lost", 0],
} as const;
const sources = Object.keys(runs) as (keyof typeof runs)[];
const runOperations = Object.keys(runFacts) as (keyof typeof runFacts)[];

for (const source of sources) {
  runOperations.forEach((operation, index) => {
    test(`phase 2: run ${source} × ${operation}`, () =>
      expect(decideRun(source, operation, runFacts[operation])).toBe(runs[source][index]!));
  });
  test(`phase 2: run ${source} classifies stale and repeated self-cancellation`, () => {
    expect(decideRun(source, "cancel", { caller: "staleStep" })).toBe("lost");
    expect(decideRun(source, "cancel", { caller: "alreadyCancelled" })).toBe(false);
  });
}

test("phase 2: a waiting claim distinguishes an untimed wait, an early deadline and an expired wait", () => {
  expect(decideRun("waiting", "claim", { scheduled: false, due: false, wait: "open" })).toBe(false);
  expect(decideRun("waiting", "claim", { scheduled: true, due: false, wait: "open" })).toBe(false);
  expect(decideRun("waiting", "claim", { scheduled: true, due: true, wait: "expired" })).toBe("expireAndClaim");
  expect(() => decideRun("waiting", "claim", { scheduled: true, due: true, wait: "open" })).toThrow(/invalid workflow run state/);
  expect(decideRun("running", "claim", { ...runFacts.claim, due: false })).toBe(false);
});

test("phase 2: resume answers only the matching open wait strictly before its deadline", () => {
  expect(decideRun("waiting", "resume", { matchesWait: false, timed: false, beforeDeadline: false })).toBe("keep");
  expect(decideRun("waiting", "resume", { matchesWait: true, timed: true, beforeDeadline: false })).toBe("keep");
  expect(decideRun("waiting", "resume", { matchesWait: true, timed: false, beforeDeadline: false })).toBe("resume");
});

test("phase 2: an inbox hit consumes only after park eligibility is established", () => {
  expect(decideRun("running", "parkWait", { ...runFacts.parkWait, matchingInbox: true })).toBe("consume");
  expect(decideRun("running", "parkWait", { ...runFacts.parkWait, matchingInbox: true, eligible: false })).toBe("rejected");
  expect(decideRun("running", "parkSleep", { ...runFacts.parkSleep, eligible: false })).toBe("rejected");
});

for (const operation of ["parkSleep", "parkWait", "complete", "backoff"] as const) {
  test(`phase 2: ${operation} honors ownership, self-cancellation and misuse before the requested settlement`, () => {
    const facts = { ...runFacts[operation], misuse: true, unresolvedAction: true };
    expect(decideRun("running", operation, { ...facts, ownership: "lost" })).toBe("lost");
    expect(decideRun("running", operation, { ...facts, ownership: "selfCancelled" })).toBe("selfCancelled");
    expect(decideRun("running", operation, facts)).toBe("failMisuse");
    expect(decideRun("running", operation, { ...facts, misuse: false })).toBe("failUnknownOutcome");
  });
}

test("phase 2: completion classifies outstanding calls and invalid output separately", () => {
  expect(decideRun("running", "complete", { ...runFacts.complete, outstanding: true, validOutput: false })).toBe("failMisuse");
  expect(decideRun("running", "complete", { ...runFacts.complete, validOutput: false })).toBe("failOutput");
});

test("phase 2: retry resets only the selected entry and refuses invalid persisted reset targets", () => {
  expect(decideRun("failed", "retry", { reset: "terminalError" })).toBe("resetErrorAndRetry");
  expect(decideRun("failed", "retry", { reset: "unresolvedAction" })).toBe("resetUnresolvedAndRetry");
  expect(() => decideRun("failed", "retry", { reset: "invalid" })).toThrow(/invalid workflow run state/);
});

test("phase 2: running ownership fences settlement and renewal before other guards", () => {
  expect(decideRun("running", "cancel", { caller: "owningStep" })).toBe("selfCancel");
  expect(decideRun("running", "fail", { owned: false })).toBe("lost");
  expect(decideRun("running", "extend", { owned: false, withinRenewalCap: true })).toBe("lost");
  expect(decideRun("running", "extend", { owned: true, withinRenewalCap: false })).toBe(false);
  for (const operation of ["reserveAction", "recordStep"] as const) {
    expect(decideRun("running", operation, { owned: false, eligible: true })).toBe("lost");
    expect(decideRun("running", operation, { owned: true, eligible: false })).toBe("rejected");
  }
  expect(decideRun("running", "backoff", { ...runFacts.backoff, eligible: false })).toBe("rejected");
});

test("phase 2: changed raw input is refused and prune requires a strictly earlier finish", () => {
  for (const source of sources) {
    if (source !== "missing") expect(decideRun(source, "start", { equalInput: false })).toBe("differentInput");
  }
  expect(decideRun("done", "prune", { finishedBeforeCutoff: false })).toBe(0);
  expect(decideRun("cancelled", "prune", { finishedBeforeCutoff: false })).toBe(0);
});

const outcome = { expected: true, eligible: true };
const replay = { matches: true, blockedByUnresolved: false, hasBudget: true, hasRoom: true };
const reservation = { matches: true, hasBudget: true, inherited: true, hasRoom: true };
const stepFacts = {
  registerTimer: { hasRoom: true },
  answer: { matchesWait: true },
  reserveAction: reservation,
  success: outcome,
  terminalError: outcome,
  backoff: outcome,
  replay,
  operatorReset: { selected: true },
};
const x = "rejected";
const invalid = ["!", "!", "!", "!", "!", "!", "!", "!"] as const;
const done = [x, x, x, x, x, x, "return", "keep"] as const;
const error = [x, x, x, x, x, x, "throw", "resetError"] as const;
const dispatch = [x, x, x, "recordSuccess", "recordError", "recordRetry", "dispatch", "keep"] as const;
const reserve = [x, x, "admit", x, x, x, "reserve", "keep"] as const;
const functionSteps = { absent: dispatch, open: invalid, in_flight: invalid, retry: dispatch, done, error };
const steps = {
  query: functionSteps,
  mutation: functionSteps,
  action: {
    absent: reserve,
    open: invalid,
    in_flight: [x, x, "recoverReservation", "settleActionSuccess", "settleActionError", "settleActionRetry", "recover", "resetUnresolved"],
    retry: [x, x, "readmit", x, x, x, "reserve", "keep"],
    done,
    error,
  },
  sleep: { absent: ["registerSleep", x, x, x, x, x, "register", "keep"], open: invalid, in_flight: invalid, retry: invalid, done, error: invalid },
  wait: {
    absent: ["registerWait", x, x, x, x, x, "register", "keep"], open: [x, "settleWait", x, x, x, x, "!", "keep"],
    in_flight: invalid, retry: invalid, done, error: invalid,
  },
} as const;

for (const kind of Object.keys(steps) as (keyof typeof steps)[]) {
  for (const status of Object.keys(steps[kind]) as (keyof typeof steps[typeof kind])[]) {
    (Object.keys(stepFacts) as (keyof typeof stepFacts)[]).forEach((operation, index) => {
      const expected = steps[kind][status][index];
      test(`phase 2: journal ${kind}/${status} × ${operation}`, () => {
        if (expected === "!") {
          expect(() => decideStep(kind, status, operation, stepFacts[operation])).toThrow(/invalid workflow journal state/);
        } else {
          expect(decideStep(kind, status, operation, stepFacts[operation])).toBe(expected!);
        }
      });
    });
  }
}

test("phase 2: the journal cap bars new dispatch and registration but leaves existing entries eligible", () => {
  for (const kind of ["query", "mutation", "action", "sleep", "wait"] as const)
    expect(decideStep(kind, "absent", "replay", { ...replay, hasRoom: false })).toBe("limit");
  expect(decideStep("query", "retry", "replay", { ...replay, hasRoom: false })).toBe("dispatch");
  expect(decideStep("action", "absent", "reserveAction", { ...reservation, hasRoom: false })).toBe("limit");
  for (const kind of ["sleep", "wait"] as const)
    expect(decideStep(kind, "absent", "registerTimer", { hasRoom: false })).toBe("limit");
});

test("phase 2: recovery requires the matching unresolved action and available budget", () => {
  expect(decideStep("mutation", "absent", "replay", { ...replay, blockedByUnresolved: true })).toBe("unknownOutcome");
  expect(decideStep("sleep", "absent", "replay", { ...replay, blockedByUnresolved: true })).toBe("unknownOutcome");
  expect(decideStep("query", "done", "replay", { ...replay, blockedByUnresolved: true })).toBe("return");
  expect(decideStep("mutation", "retry", "replay", { ...replay, matches: false })).toBe("diverged");
  expect(decideStep("action", "in_flight", "replay", { ...replay, matches: false })).toBe("unknownOutcome");
  expect(decideStep("action", "in_flight", "replay", { ...replay, hasBudget: false })).toBe("unknownOutcome");
  for (const ineligible of [{ inherited: false }, { matches: false }, { hasBudget: false }]) {
    expect(decideStep("action", "in_flight", "reserveAction", { ...reservation, ...ineligible })).toBe("rejected");
  }
  expect(decideStep("action", "retry", "reserveAction", { ...reservation, matches: false })).toBe("rejected");
  expect(decideStep("action", "absent", "reserveAction", { ...reservation, hasBudget: false })).toBe("rejected");
});

test("phase 2: the last admitted action can settle but cannot back off or use a different reservation", () => {
  expect(decideStep("action", "in_flight", "success", { expected: true, eligible: false })).toBe("settleActionSuccess");
  expect(decideStep("action", "in_flight", "terminalError", { expected: true, eligible: false })).toBe("settleActionError");
  expect(decideStep("action", "in_flight", "backoff", { expected: true, eligible: false })).toBe("rejected");
  for (const operation of ["success", "terminalError", "backoff"] as const) {
    expect(decideStep("action", "in_flight", operation, { expected: false, eligible: true })).toBe("rejected");
    expect(decideStep("mutation", "retry", operation, { expected: false, eligible: true })).toBe("rejected");
  }
});

test("phase 2: only the matching wait is answerable and only a selected failed step is reset", () => {
  expect(decideStep("wait", "open", "answer", { matchesWait: false })).toBe("rejected");
  expect(() => decideStep("wait", "open", "replay", replay)).toThrow(/invalid workflow journal state/);
  expect(decideStep("mutation", "done", "replay", { ...replay, matches: false })).toBe("diverged");
  expect(decideStep("action", "error", "operatorReset", { selected: false })).toBe("keep");
  expect(decideStep("action", "in_flight", "operatorReset", { selected: false })).toBe("keep");
});
