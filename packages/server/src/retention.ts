import { config } from "./config.ts";
import { sqlite } from "./db/index.ts";

const BATCH = 5000;

/** One batched delete: small enough that the event loop (and the live runs on it) is never held for long. */
async function deleteInBatches(table: string, where: string, cutoff: number): Promise<number> {
  const stmt = sqlite.prepare(
    `DELETE FROM ${table} WHERE rowid IN (SELECT ${table}.rowid FROM ${table} WHERE ${where} LIMIT ${BATCH})`,
  );
  let total = 0;
  for (;;) {
    const { changes } = stmt.run({ cutoff });
    total += changes;
    if (changes < BATCH) return total;
    await new Promise((r) => setImmediate(r));
  }
}

/**
 * Nothing else trims these two tables, and together they were most of a long-lived
 * database: every refused webhook is a row, and every streamed token chunk is a row.
 *
 * - Refused deliveries older than the window. Accepted ones are kept; each points at a run.
 * - `stream_event` rows of runs that have ended. They only drive the live
 *   partial-text view; the finished `assistant` event carries the whole message.
 *
 * Freed pages are reused, so the file stops growing but does not shrink; `VACUUM` does that.
 */
export async function pruneHistory(retentionDays = config.historyRetentionDays): Promise<{ deliveries: number; streamEvents: number }> {
  if (!(retentionDays > 0)) return { deliveries: 0, streamEvents: 0 };
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400;
  const deliveries = await deleteInBatches("webhook_deliveries", "accepted = 0 AND ts < @cutoff", cutoff);
  const streamEvents = await deleteInBatches(
    "run_events",
    "type = 'stream_event' AND ts < @cutoff AND run_id IN (SELECT id FROM runs WHERE status IN ('completed', 'failed', 'cancelled', 'interrupted'))",
    cutoff,
  );
  return { deliveries, streamEvents };
}
