/**
 * i18next 初始化：资源内联（zh-CN/en），默认 zh-CN，回退 en；键为扁平命名（keySeparator 关闭）。
 * @doc docs/14-i18n.md#143-资源组织与运行时
 */
import i18next from "i18next";
import { initReactI18next } from "react-i18next";
import { zhCN } from "./locales/zh-CN";
import { en } from "./locales/en";

export const SUPPORTED_LOCALES = ["zh-CN", "en"] as const;
export type UiLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: UiLocale = "zh-CN";

void i18next.use(initReactI18next).init({
  resources: {
    "zh-CN": { translation: zhCN },
    en: { translation: en },
  },
  lng: DEFAULT_LOCALE,
  fallbackLng: "en",
  keySeparator: false,
  nsSeparator: false,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

export default i18next;
