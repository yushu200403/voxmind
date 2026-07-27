/**
 * 控制面重启/运行时宿主退出时的持久化状态协调。
 * 控制面不应把上一进程遗留的 running 状态当作当前仍有子进程。
 */
import type { PlayerRepo, PlayerRow } from "@voxmind/persistence";

export async function reconcileOrphanedPlayers(repo: PlayerRepo): Promise<number> {
  const rows = await repo.list();
  const orphaned = rows.filter(isPersistedRunning);
  for (const row of orphaned) {
    await repo.updateStatus(row.id, "stopped");
  }
  return orphaned.length;
}

export function isPersistedRunning(row: Pick<PlayerRow, "status">): boolean {
  return row.status === "running";
}
