# @voxmind/knowledge

知识库与反幻觉接地：A 层结构化真值（基于 game-data + 策展补充）、B 层攻略全文检索（SQLite FTS5 + 中文预分词，AI 主动关键词查询）、C 层科技树（人工维护、机器校验的目标依赖图）、接地闸（Grounding Guard，确定性代码非 LLM）。

- 目标入栈前、craft/build 技能执行前都过闸；"发电机"类幻觉在此被否决并给出正确替代。
- `@doc docs/07-knowledge-base.md`
