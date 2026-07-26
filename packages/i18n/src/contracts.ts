/**
 * i18n 契约。
 * @doc docs/14-i18n.md#143-资源组织与运行时
 */
export interface LanguageDetection {
  lang: string;
  /** 0..1；低于阈值时调用方应回退默认语言（14.4.1）。 */
  confidence: number;
}

export interface II18n {
  t(key: string, vars?: Record<string, unknown>, locale?: string): string;
  has(key: string, locale?: string): boolean;
  detectLanguage(text: string): LanguageDetection;
  withLocale(locale: string): II18n;
  locales(): string[];
  format: {
    number(n: number, locale?: string): string;
    date(epochMs: number, locale?: string): string;
    list(items: string[], locale?: string): string;
  };
}

/** locale → 扁平键（点分命名空间）→ 文案（{var} 插值）。 */
export type I18nResources = Record<string, Record<string, string>>;

export interface CreateI18nOptions {
  resources: I18nResources;
  defaultLocale?: string;
  /** 显式回退边（如 'zh-TW' → 'zh-CN'）；隐式规则：去区域码 → 'en'。 */
  fallbacks?: Record<string, string>;
}
