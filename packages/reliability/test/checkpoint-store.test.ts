import { describe, expect, it } from "vitest";
import { ManualClock, collectingLogger } from "@voxmind/core";
import type { LogContext, LogLevel } from "@voxmind/core";
import { createInMemoryPlayerStores } from "@voxmind/persistence";
import { CHECKPOINT_SCHEMA_VERSION, createCheckpointStore } from "@voxmind/reliability";
import type { Checkpoint } from "@voxmind/reliability";

function setup(opts?: { keepN?: number }) {
  const clock = new ManualClock();
  const repo = createInMemoryPlayerStores().checkpoints;
  const sink: Array<{ level: LogLevel; event: string; ctx?: LogContext }> = [];
  let n = 0;
  const store = createCheckpointStore({
    repo,
    clock,
    idGen: () => `cp-${++n}`,
    logger: collectingLogger(sink),
    ...(opts?.keepN !== undefined ? { keepN: opts.keepN } : {}),
  });
  return { clock, repo, store, sink };
}

function makeCheckpoint(clock: ManualClock, patch?: Partial<Checkpoint>): Checkpoint {
  return {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    playerId: "p1",
    goalStack: [{ id: "g1", goal: "build-base" }],
    standingOrders: ["stay-near-base"],
    beliefsDigest: { home: { x: 0, y: 64, z: 0 } },
    memoryCursor: { journalSeq: 42 },
    persona: { name: "Vox" },
    inFlight: null,
    ts: clock.now(),
    ...patch,
  };
}

describe("createCheckpointStore", () => {
  it("round-trips a checkpoint through save/latest", async () => {
    const { clock, store } = setup();
    const cp = makeCheckpoint(clock);

    const r = await store.save(cp);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toBe("cp-1");

    expect(await store.latest()).toEqual(cp);
  });

  it("latest returns the most recently saved checkpoint", async () => {
    const { clock, store } = setup();
    await store.save(makeCheckpoint(clock, { playerId: "old" }));
    clock.advance(60_000);
    await store.save(makeCheckpoint(clock, { playerId: "new" }));

    const cp = await store.latest();
    expect(cp?.playerId).toBe("new");
  });

  it("returns null on empty repo", async () => {
    const { store } = setup();
    expect(await store.latest()).toBeNull();
  });

  it("returns null and warns when stored schemaVersion mismatches (old data must not crash)", async () => {
    const { clock, store, sink } = setup();
    await store.save(makeCheckpoint(clock, { schemaVersion: CHECKPOINT_SCHEMA_VERSION + 1 }));

    expect(await store.latest()).toBeNull();
    expect(sink.some((l) => l.level === "warn" && l.event === "checkpoint.schema_mismatch")).toBe(true);
  });

  it("returns null and warns on a corrupt blob", async () => {
    const { clock, repo, store, sink } = setup();
    await repo.save({
      id: "bad",
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      blobJson: "{not-json",
      ts: clock.now(),
    });

    expect(await store.latest()).toBeNull();
    expect(sink.some((l) => l.level === "warn" && l.event === "checkpoint.blob_corrupt")).toBe(true);
  });

  it("keeps only the last keepN checkpoints", async () => {
    const { clock, repo, store } = setup({ keepN: 2 });
    for (let i = 0; i < 5; i++) {
      clock.advance(1000);
      await store.save(makeCheckpoint(clock, { playerId: `p-${i}` }));
    }
    const rows = await repo.list(10);
    expect(rows).toHaveLength(2);
    expect((await store.latest())?.playerId).toBe("p-4");
  });

  it("defaults to keeping 5 checkpoints", async () => {
    const { clock, repo, store } = setup();
    for (let i = 0; i < 8; i++) {
      clock.advance(1000);
      await store.save(makeCheckpoint(clock));
    }
    expect(await repo.list(20)).toHaveLength(5);
  });
});
