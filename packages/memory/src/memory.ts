/**
 * 占位实现文件：Wave B 在此实现。契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - LongTermMemory：落 persistence.MemoryRepo；recall = FTS(text 预分词) + 关键词 + 空间半径 +
 *    类型过滤 + importance/最近使用加权排序；ageNote 按 (now-createdAt) 生成"x 分钟前"；
 *  - ingest：MVP 走 ADD-only + 去重（同实体同坐标近似内容跳过）+ 软遗忘（docs 6.3.2 允许的降级路径）；
 *    小模型 extract（router 'memory-extract' 档，结构化输出）——router 不可用时降级为规则抽取
 *    （死亡/里程碑/地标类素材直接成文），不得静默丢素材；
 *  - maintain：importance*recency 低分归档，容量上限可配；
 *  - WorkingMemory.assemble：按 ContextBlock.priority 预算裁剪（6.2.2 顺序），可缓存块排前，
 *    丢块记 droppedBlocks；estimateTokens ≈ ceil(len(ascii)/4 + len(cjk)/1.6)。
 */
import type { Clock, ILogger } from "@voxmind/core";
import type { IModelRouter } from "@voxmind/model-gateway";
import type { MemoryRepo } from "@voxmind/persistence";
import type { ILongTermMemory, IWorkingMemory, TokenEstimator } from "./contracts";

export const estimateTokens: TokenEstimator = (_text) => {
  throw new Error("not implemented: Wave B memory");
};

export function createLongTermMemory(_deps: {
  repo: MemoryRepo;
  clock: Clock;
  idGen: () => string;
  logger: ILogger;
  router?: IModelRouter;
  playerId: string;
  maxRows?: number;
}): ILongTermMemory {
  throw new Error("not implemented: Wave B memory");
}

export function createWorkingMemory(_deps: {
  clock: Clock;
  estimator?: TokenEstimator;
  memory: ILongTermMemory;
  actionLogWindow?: number;
}): IWorkingMemory {
  throw new Error("not implemented: Wave B memory");
}
