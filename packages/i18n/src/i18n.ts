/**
 * 占位实现文件：Wave A 在此实现。契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - t()：{var} 插值；缺失键沿回退链找，最终回退 en；仍缺失返回键名并记 warn（开发期可见）；
 *  - detectLanguage：CJK 字符占比启发式 + 长度惩罚（短文本低置信）；
 *  - loadLocaleDir(dir)：读 locales/system/<locale>/*.json 合并为扁平资源（键 = 文件名.键）。
 */
import type { CreateI18nOptions, I18nResources, II18n } from "./contracts";

export function createI18n(_opts: CreateI18nOptions): II18n {
  throw new Error("not implemented: Wave A i18n");
}

export function loadLocaleDir(_dir: string): I18nResources {
  throw new Error("not implemented: Wave A i18n");
}
