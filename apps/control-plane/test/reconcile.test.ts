import type { PlayerRepo, PlayerRow } from "@voxmind/persistence";
import { describe, expect, it } from "vitest";
import { isPersistedRunning, reconcileOrphanedPlayers } from "../src/reconcile";

function row(id: string, status: PlayerRow["status"]): PlayerRow {
  return {
    id,
    name: id,
    mode: "autonomous",
    serverRef: "127.0.0.1:25565",
    personaJson: JSON.stringify({ name: id }),
    lang: "zh-CN",
    configOverridesJson: "{}",
    status,
    createdAt: 0,
  };
}

function repo(rows: PlayerRow[]): { repo: PlayerRepo; statuses: Map<string, PlayerRow["status"]> } {
  const statuses = new Map(rows.map((item) => [item.id, item.status]));
  const players: PlayerRepo = {
    async create() {},
    async byId(id) {
      const status = statuses.get(id);
      return status === undefined ? null : row(id, status);
    },
    async list() {
      return rows.map((item) => row(item.id, statuses.get(item.id) ?? item.status));
    },
    async updateStatus(id, status) {
      statuses.set(id, status);
    },
    async updateSettings() {},
    async updateConfig() {},
    async updatePersona() {},
    async delete() {},
  };
  return { repo: players, statuses };
}

describe("orphaned player status reconciliation", () => {
  it("只把持久化 running 收敛为 stopped", async () => {
    const rig = repo([row("running", "running"), row("created", "created"), row("quarantined", "quarantined")]);

    await expect(reconcileOrphanedPlayers(rig.repo)).resolves.toBe(1);
    expect(rig.statuses).toEqual(
      new Map([
        ["running", "stopped"],
        ["created", "created"],
        ["quarantined", "quarantined"],
      ]),
    );
  });

  it("识别运行态时不把其他状态误判为孤儿", () => {
    expect(isPersistedRunning({ status: "running" })).toBe(true);
    expect(isPersistedRunning({ status: "stopped" })).toBe(false);
    expect(isPersistedRunning({ status: "created" })).toBe(false);
    expect(isPersistedRunning({ status: "quarantined" })).toBe(false);
  });
});
