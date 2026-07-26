# @voxmind/i18n

服务端 i18n 运行时：`t()` 插值、回退链（`zh-TW → zh-CN → en`、`xx → en`）、语言检测（游戏内应答语言用，低置信回退默认语言）、locale 资源加载（`locales/system/*`）。Web UI 前端另用 i18next（资源同源 `locales/ui/*`）。

- 首期语言：`zh-CN` / `en`；缺失键走回退链；全链缺失时返回键名本身（开发期可见，配合键完整性 CI 杜绝上线漏译）。
- `createI18n({resources, defaultLocale, fallbacks})`：`t()` 支持 `{var}` 插值（缺变量保留占位符不炸）；`detectLanguage` 为 CJK/拉丁占比启发式（短文本低置信，`confidence < 0.5` 时调用方应回退默认语言）；`format.*` 走 `Intl`（非法 locale 自动降级 en）。
- `loadLocaleDir(dir)`：读 `dir/<locale>/*.json`，嵌套对象压平为点分键，文件名作首段命名空间（`common.json` → `common.*`）。种子资源在仓库根 `locales/system/{zh-CN,en}/common.json`，两 locale 键集与占位符由测试强制一致（docs/14.6）。
- `@doc docs/14-i18n.md`
