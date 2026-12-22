import type { JobsAdapter } from "./types.ts";

/** The last job of each key, in this process: the next one starts after it. */
const lastOfKey = new Map<string, Promise<unknown>>();

const IN_PROCESS: JobsAdapter = {
  runsNow: true,
  name: "inProcess()",
  orders: true,
  queues: true, // nothing waits, so there's nothing to keep apart
  async deliver(jobs, { run }) {
    for (const job of jobs) {
      // one try, whatever `attempts` says: what throws has failed, so onError never hears of a retry that won't come
      const once = () => run({ ...job, attempts: 1 });
      const key = job.kind === "delivery" ? job.key : undefined;
      if (!key) {
        await once();
        continue;
      }

      const mine = (lastOfKey.get(key) ?? Promise.resolve()).then(once);
      const settled = mine.catch(() => {});
      lastOfKey.set(key, settled);
      try {
        await mine;
      } finally {
        if (lastOfKey.get(key) === settled) lastOfKey.delete(key);
      }
    }
  },
};

/**
 * Default adapter: runs each delivered job in this process, one try (like Laravel's sync queue). Jobs go out at the end
 * of the call that wasn't handed a db. It can't hold a job for later, so a `delay` or a waiting `ctx.schedule`
 * is refused. Lost on crash: use `databaseQueue` when that matters.
 */
export const inProcess = (): JobsAdapter => IN_PROCESS;
