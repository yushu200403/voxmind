# @voxmind/knowledge

知识库与反幻觉接地：A 层结构化真值（基于 game-data + 策展补充）、B 层攻略全文检索（自研纯 JS BM25 倒排索引 + ftsTokenize 中文预分词，AI 主动关键词查询；不用 SQLite——数据库驱动只准在 persistence 包）、C 层科技树（人工维护、机器校验的目标依赖图，`src/data/tech-tree.ts`）、接地闸（Grounding Guard，确定性代码非 LLM）。语料为包内 `corpus/*.md` 自研策展中英双语文档（voxmind-curated / CC-BY-4.0）。

- 目标入栈前、craft/build 技能执行前都过闸；"发电机"类幻觉在此被否决并给出正确替代。
- A 层当前暴露物品、方块采掘/掉落、实体分类/血量、配方、食物、生态域，以及策展熔炼/燃料；附魔与药水事实尚未进入工具契约。
- `@doc docs/07-knowledge-base.md`
