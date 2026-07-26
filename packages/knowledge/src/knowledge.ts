/**
 * 占位实现文件：Wave B 在此实现。契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - A 层包装 game-data（canonicalize 先行；未解析返回 not-found，不补全）；
 *    requirementsFor 递归展开 + 循环检测 + 多配方分支；
 *  - B 层：语料 markdown 放本包 corpus/（自研策展、中英双语、带 frontmatter 元数据：
 *    title/tags/lang/source/license），启动时建内存 SQLite FTS5 索引（ftsTokenize 预分词）；
 *    首批覆盖 M1/M2 主干（工具链升级/挖矿/食物/过夜/熔炼/下界入门等，≥10 篇，如实计数）；
 *  - C 层：科技树 JSON 资产（本包 data/tech-tree.json）：木→石→铁主干 + 通关主干节点，
 *    item 节点 CI 对照 A 层校验；
 *  - guard：exists → recipe/requirements 可得 → validateGoal 三段（7.6 流程），
 *    否决给 reason + nextAchievable 建议；
 *  - 检索黄金集测试（7.11）：含中文整句查询用例。
 */
import type { IGameData } from "@voxmind/game-data";
import type { IKnowledgeBase } from "./contracts";

export function createKnowledgeBase(_deps: { gameData: IGameData }): IKnowledgeBase {
  throw new Error("not implemented: Wave B knowledge");
}
