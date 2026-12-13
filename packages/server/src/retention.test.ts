import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

process.env.BULLPEN_DATA = mkdtempSync(join(tmpdir(), "bullpen-test-"));

const { db, sqlite } = await import("./db/index.ts");
const { agents, runEvents, runs, webhookDeliveries } = await import("./db/schema.ts");
const { runMigrations } = await import("./db/migrate.ts");
const { pruneHistory } = await import("./retention.ts");

runMigrations();
const now = Math.floor(Date.now() / 1000);
const day = 86400;

function run(id: string, status: string) {
  db.insert(runs).values({ id, agentId: "a1", status, trigger: "manual", prompt: "p" }).run();
}
function event(runId: string, seq: number, type: string, ageDays: number) {
  db.insert(runEvents).values({ runId, seq, type, payload: {}, ts: now - ageDays * day }).run();
}
function delivery(id: string, accepted: boolean, ageDays: number) {
  db.insert(webhookDeliveries).values({ id, agentId: "a1", accepted, ts: now - ageDays * day }).run();
}

beforeEach(() => {
  db.delete(runEvents).run();
  db.delete(webhookDeliveries).run();
  db.delete(runs).run();
  db.delete(agents).run();
  db.insert(agents).values({ id: "a1", name: "pruned", workspaceKind: "ephemeral", workspaceConfig: { kind: "ephemeral" } }).run();
});

describe("pruneHistory", () => {
  it("drops only refused deliveries past the window", async () => {
    delivery("old-refused", false, 20);
    delivery("new-refused", false, 2);
    delivery("old-accepted", true, 20);
    expect(await pruneHistory(14)).toEqual({ deliveries: 1, streamEvents: 0 });
    expect(db.select().from(webhookDeliveries).all().map((r) => r.id).sort()).toEqual(["new-refused", "old-accepted"]);
  });

  it("drops old stream events of ended runs, never other event types or active runs", async () => {
    run("done", "completed");
    run("live", "running");
    event("done", 1, "stream_event", 20);
    event("done", 2, "stream_event", 2);
    event("done", 3, "assistant", 20);
    event("live", 1, "stream_event", 20);
    expect(await pruneHistory(14)).toEqual({ deliveries: 0, streamEvents: 1 });
    expect(db.select().from(runEvents).all().map((r) => `${r.runId}:${r.seq}`).sort()).toEqual(["done:2", "done:3", "live:1"]);
  });

  it("works through more rows than one batch", async () => {
    run("done", "failed");
    sqlite
      .prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000) INSERT INTO webhook_deliveries (id, agent_id, ts, accepted) SELECT 'd' || i, 'a1', ?, 0 FROM n")
      .run(now - 30 * day);
    expect((await pruneHistory(14)).deliveries).toBe(12_000);
    expect(db.select().from(webhookDeliveries).all()).toHaveLength(0);
  });

  it("keeps everything when retention is 0", async () => {
    delivery("old-refused", false, 400);
    expect(await pruneHistory(0)).toEqual({ deliveries: 0, streamEvents: 0 });
    expect(db.select().from(webhookDeliveries).all()).toHaveLength(1);
  });
});
