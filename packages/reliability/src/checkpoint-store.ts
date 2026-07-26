/**
 * 检查点存取（docs/09 §9.8 / 06.5.1）：包装 persistence.CheckpointRepo。
 *  - save：Checkpoint 整体 JSON 序列化进 blobJson，行 ts 取 clock.now()，保留最近 keepN 份；
 *  - latest：行 schemaVersion 与 CHECKPOINT_SCHEMA_VERSION 不符、blob 损坏或形状不对时
 *    返回 null 并 warn——旧数据/坏数据不炸，由上层走「无检查点」冷启动路径。
 */
import type { Clock, ILogger, Result } from "@voxmind/core";
import { err, noopLogger, ok, toDomainError } from "@voxmind/core";
import type { CheckpointRepo } from "@voxmind/persistence";
import { CHECKPOINT_SCHEMA_VERSION } from "./contracts";
import type { Checkpoint, ICheckpointStore } from "./contracts";

const DEFAULT_KEEP_N = 5;

/** 反序列化边界的最小形状校验（本包无 zod 依赖，手写判别足够）。 */
function isCheckpointShape(v: unknown): v is Checkpoint {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  return (
    typeof c["schemaVersion"] === "number" &&
    typeof c["playerId"] === "string" &&
    Array.isArray(c["standingOrders"]) &&
    typeof c["ts"] === "number"
  );
}

export function createCheckpointStore(opts: {
  repo: CheckpointRepo;
  clock: Clock;
  idGen: () => string;
  keepN?: number;
  logger?: ILogger;
}): ICheckpointStore {
  const { repo, clock, idGen } = opts;
  const keepN = opts.keepN ?? DEFAULT_KEEP_N;
  const logger = opts.logger ?? noopLogger;

  return {
    async save(cp): Promise<Result<string>> {
      try {
        const id = idGen();
        await repo.save(
          { id, schemaVersion: cp.schemaVersion, blobJson: JSON.stringify(cp), ts: clock.now() },
          keepN,
        );
        return ok(id);
      } catch (e) {
        const de = toDomainError(e, "reliability.checkpoint_save_failed");
        logger.error("checkpoint.save_failed", { error: de.message });
        return err(de);
      }
    },
    async latest(): Promise<Checkpoint | null> {
      const row = await repo.latest();
      if (row === null) return null;
      if (row.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
        logger.warn("checkpoint.schema_mismatch", {
          id: row.id,
          found: row.schemaVersion,
          expected: CHECKPOINT_SCHEMA_VERSION,
        });
        return null;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.blobJson);
      } catch (_e) {
        logger.warn("checkpoint.blob_corrupt", { id: row.id });
        return null;
      }
      if (!isCheckpointShape(parsed)) {
        logger.warn("checkpoint.blob_invalid", { id: row.id });
        return null;
      }
      return parsed;
    },
  };
}
