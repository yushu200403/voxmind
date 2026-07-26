/**
 * 知识库组装（docs/07）：A 真值包装（./facts）+ B 纯 JS BM25 全文检索（./doc-kb）
 * + C 科技树（./tech-tree）+ 接地闸（./guard）。契约见 ./contracts.ts。
 * B 层刻意不用 SQLite——数据库驱动只准出现在 persistence 包（架构铁律），
 * 分词复用 persistence 导出的 ftsTokenize。
 * status().buildId 为确定性串：kb-<mcVersion>-c<语料篇数>-t<科技树节点数>。
 */
import type { IGameData } from "@voxmind/game-data";
import type { IKnowledgeBase } from "./contracts";
import { createDocKB } from "./doc-kb";
import { createStructuredKB } from "./facts";
import { createGroundingGuard } from "./guard";
import { createTechTree } from "./tech-tree";
import { TECH_NODES } from "./data/tech-tree";

export function createKnowledgeBase(deps: { gameData: IGameData }): IKnowledgeBase {
  const facts = createStructuredKB(deps.gameData);
  const docs = createDocKB();
  const tech = createTechTree(deps.gameData);
  const guard = createGroundingGuard({ facts, docs, tech });
  const mcVersion = deps.gameData.mcVersion();
  return {
    facts,
    docs,
    tech,
    guard,
    status: () => ({
      mcVersion,
      buildId: `kb-${mcVersion}-c${docs.docCount}-t${TECH_NODES.length}`,
      docCount: docs.docCount,
    }),
  };
}
