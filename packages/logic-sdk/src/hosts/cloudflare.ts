import { defaultBackoff } from "../core/jobs.ts";
import type { Job, Jobs } from "../core/types.ts";

/** What the handler uses of a consumer's `MessageBatch<Job>`. Type your Worker with `ExportedHandler<Env, Job>`. */
export interface QueueBatch {
  readonly messages: readonly {
    readonly body: Job;
    readonly attempts: number;
    ack(): void;
    retry(options?: { delaySeconds?: number }): void;
  }[];
}

/**
 * Call this function from the Worker's queue handler. It processes messages one at a time.
 * It acknowledges each result, including terminal failures. If a call throws, it retries the message with backoff.
 * With an outbox, a message requests a claim. A workflow wake requests a claim on the run row.
 *
 * ```ts
 * async queue(batch, env, ctx) {
 *   await handleQueue(makeRegistry(env, ctx), batch);
 * },
 * ```
 */
export async function handleQueue(registry: { jobs: Pick<Jobs, "run"> }, batch: QueueBatch): Promise<void> {
  for (const message of batch.messages) {
    try {
      await registry.jobs.run(message.body, { attempt: message.attempts });
      message.ack();
    } catch {
      // already reported to onError. databaseQueue's curve, so a listener's tries aren't spent back to back.
      message.retry({ delaySeconds: Math.ceil(defaultBackoff(message.attempts) / 1000) });
    }
  }
}

/**
 * Call this function from the Worker's scheduled handler. It ticks crons for the trigger time and sweeps due work.
 * Keep a periodic trigger for sleeps, wait deadlines, and retries. The sweep also recovers lost wakes and expired leases.
 * Use `"* * * * *"` for a minute trigger. Use weekday names such as `MON` in weekday schedules.
 *
 * ```ts
 * async scheduled(controller, env, ctx) {
 *   await handleScheduled(makeRegistry(env, ctx), controller);
 * },
 * ```
 */
export async function handleScheduled(
  registry: { jobs: Pick<Jobs, "tick" | "sweep"> },
  controller: { readonly scheduledTime: number },
): Promise<void> {
  await registry.jobs.tick(new Date(controller.scheduledTime));
  await registry.jobs.sweep();
}
