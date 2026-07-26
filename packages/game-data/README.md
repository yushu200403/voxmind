# @voxmind/game-data

`minecraft-data` 的唯一入口（第三方隔离，docs/15.4），锁定 1.21.1：物品/方块/实体/配方/食物真值 + **策展补充数据**（熔炼/燃料——已实测 minecraft-data 不含）+ 中英别名与自维护译名表（minecraft-data 的 language 仅 en_us）。

- 名称先 canonicalize 再查询；解析失败返回 null（不得让模型自行补全）。
- `@doc docs/07-knowledge-base.md#73-结构化事实层aminecraft-data`
