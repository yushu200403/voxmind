# @voxmind/knowledge

知识库与反幻觉接地：A 层结构化真值（基于 game-data + 策展补充）、B 层攻略全文检索（自研纯 JS BM25 倒排索引 + ftsTokenize 中文预分词，AI 主动关键词查询；不用 SQLite——数据库驱动只准在 persistence 包）、C 层常见进度参考图（人工维护、机器校验，`src/data/tech-tree.ts`）、接地闸（Grounding Guard，确定性代码非 LLM）。语料为包内 `corpus/*.md` 自研策展中英双语文档（voxmind-curated / CC-BY-4.0），提供事实、候选方法、约束与例外，不替 AI 选择路线。

- 不存在的对象会被接地闸拒绝；只有存在可靠同义或近似词时才给出建议，没有依据时不拿科技路线硬凑替代答案。
- A 层当前暴露物品、方块采掘/掉落、实体分类/血量、配方、食物、生态域，以及策展熔炼/燃料；附魔与药水事实尚未进入工具契约。
- `kb.whatCanCraftFrom` 只按材料种类筛选候选配方，不核对库存数量；实际能否合成仍由背包、配方、工作台与技能前置校验决定。
- `@doc docs/07-knowledge-base.md`
