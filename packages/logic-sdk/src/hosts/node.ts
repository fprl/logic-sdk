import type { Jobs } from "../core/types.ts";

export interface WorkOptions {
  /** Jobs this process runs at once. Default 1: run more processes, or raise it. */
  concurrency?: number;
  /** Milliseconds a free slot waits before it looks for a job again, when there was none. Default 2,000. Delivery of due jobs for this worker wakes it at once. */
  pollEvery?: number;
  /**
   * The queues it runs, in order: each claim takes the first one with a job due, so `["mail", "default"]` sends mail
   * first. Each one of `jobs.queues`, or `"default"`. Default: every queue, oldest due first.
   */
  queues?: readonly string[];
  /** Where a failed tick or claim goes, and a skipped minute. Default `console.error`. */
  onError?: (error: unknown) => void;
}

export interface StopOptions {
  /** Milliseconds to wait for the running jobs and ticks before giving up on them. Default 30,000. */
  timeout?: number;
}

const MINUTE = 60_000;
/**
 * Ticks still running before the next is skipped (reported). Overlap is normal, like Laravel and Oban: a slow cron
 * doesn't hold back the next minute. Ten still running means they're stuck (the database is unreachable), and letting
 * them pile up would run a backlog of stale minutes when it comes back.
 */
const MAX_RUNNING = 10;
/** The longest a slot waits between claims while they throw (the database is down), so an outage is reported less and less often. */
const MAX_WAIT = 30_000;

/**
 * Start a worker for due jobs and workflow turns. Each slot calls `registry.jobs.sweep({ limit: 1 })`.
 * A free slot waits `pollEvery` milliseconds when it finds no work. Delivery in this process can wake it.
 * The worker ticks crons each minute. It skips minutes when the process was offline.
 * Call the returned `stop()` to wait for work in progress. Set `timeout` to limit that wait.
 *
 * ```ts
 * import { work } from "logic-sdk/node";
 *
 * const stop = work(registry, { concurrency: 5 });
 *
 * process.on("SIGTERM", async () => { await stop(); process.exit(0); });
 * ```
 */
export function work(
  registry: { jobs: Pick<Jobs, "tick" | "sweep" | "attach"> },
  options: WorkOptions = {},
): (options?: StopOptions) => Promise<void> {
  const { concurrency = 1, pollEvery = 2_000, queues } = options;
  const reportTo = options.onError ?? ((error) => console.error("[logic-sdk]", error));
  const onError = (error: unknown) => {
    try {
      reportTo(error);
    } catch (inner) {
      console.error("[logic-sdk] onError threw", inner, "while reporting", error); // like the registry's: the loops keep going
    }
  };

  let stopping = false;
  /** The sleeping slots: delivery wakes as many as it has jobs, `stop()` all of them. */
  const wakes = new Set<() => void>();
  let pending = 0;
  const wakeUp = (count: number) => {
    const sleeping = [...wakes].slice(0, count);
    for (const wake of sleeping) wake();
    pending = Math.min(concurrency, pending + count - sleeping.length);
  };

  /** Resolves after `delay` milliseconds, or at once on `stop()`. */
  function sleep(delay: number) {
    if (stopping) return Promise.resolve();

    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        wakes.delete(wake);
        resolve();
      };

      const timer = setTimeout(wake, delay);
      wakes.add(wake);
    });
  }

  /** One job at a time: the next due one, back to back while there are some. */
  async function slot() {
    let wait = pollEvery;
    while (!stopping) {
      try {
        const { done, failed, discarded, retrying } = await registry.jobs.sweep({ limit: 1, queues });
        wait = pollEvery;
        if (done + failed + discarded + retrying) continue;
      } catch (error) {
        onError(error);
        wait = Math.min(wait * 2, MAX_WAIT);
      }

      if (pending > 0) pending--;
      else await sleep(wait);
    }
  }

  const ticks = new Set<Promise<void>>();
  let tickTimer: ReturnType<typeof setTimeout> | undefined;
  const startOfMinute = (ms: number) => Math.floor(ms / MINUTE) * MINUTE;
  const tick = (at: Date) => {
    if (ticks.size >= MAX_RUNNING) {
      onError(
        new Error(
          `[logic-sdk] skipped the ${at.toISOString()} tick: ${ticks.size} earlier ticks are still running. Is the database reachable?`,
        ),
      );

      return;
    }

    const run = registry.jobs.tick(at).then(() => {}, onError);
    ticks.add(run);
    void run.finally(() => ticks.delete(run));
  };

  const armTick = (minute: number) => {
    tickTimer = setTimeout(() => {
      // early by a millisecond: still this minute. Late (the machine slept): the current one, not a backlog
      const due = Math.max(minute, startOfMinute(Date.now()));
      armTick(due + MINUTE); // the next one first, so a slow tick can't delay it
      tick(new Date(due));
    }, minute - Date.now());
  };

  const detach = registry.jobs.attach({ wake: wakeUp, queues }); // first: it throws on a queue jobs.queues doesn't declare
  armTick(startOfMinute(Date.now()) + MINUTE);
  const slots = Array.from({ length: concurrency }, slot);

  return async ({ timeout = 30_000 } = {}) => {
    stopping = true;
    detach(); // requests run their own jobs again
    clearTimeout(tickTimer);
    for (const wake of wakes) wake();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<void>((resolve) => (timer = setTimeout(resolve, timeout)));
    await Promise.race([Promise.all([...slots, ...ticks]), gaveUp]);
    clearTimeout(timer);
  };
}
