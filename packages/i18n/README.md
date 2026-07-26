# @voxmind/i18n

服务端 i18n 运行时：`t()` 插值、回退链（`zh-TW → zh-CN → en`、`xx → en`）、语言检测（游戏内应答语言用，低置信回退默认语言）、locale 资源加载（`locales/system/*`）。Web UI 前端另用 i18next（资源同源 `locales/ui/*`）。

- 首期语言：`zh-CN` / `en`；缺失键走回退链，绝不裸露键名。
- `@doc docs/14-i18n.md`
