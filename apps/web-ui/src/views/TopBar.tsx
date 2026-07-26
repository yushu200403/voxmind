/**
 * 顶栏：项目名 + WS 活性状态点 + 语言切换（zh-CN/en 即时切换）。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useTranslation } from "react-i18next";
import type { WsStatus } from "../api";
import { SUPPORTED_LOCALES } from "../i18n";

const LOCALE_LABELS: Record<string, string> = {
  "zh-CN": "简体中文",
  en: "English",
};

const STATUS_KEY: Record<WsStatus, string> = {
  open: "app.connected",
  connecting: "app.connecting",
  closed: "app.disconnected",
};

export function TopBar({ wsStatus }: { wsStatus: WsStatus }) {
  const { t, i18n } = useTranslation();
  return (
    <header className="topbar">
      <div className="brand">VoxMind</div>
      <div className="topbar-right">
        <span className={`ws-dot ws-${wsStatus}`} aria-hidden="true" />
        <span className="ws-label">{t(STATUS_KEY[wsStatus])}</span>
        <label className="lang-switch">
          <span className="sr-only">{t("app.language")}</span>
          <select
            value={i18n.language}
            onChange={(e) => {
              void i18n.changeLanguage(e.target.value);
            }}
          >
            {SUPPORTED_LOCALES.map((l) => (
              <option key={l} value={l}>
                {LOCALE_LABELS[l] ?? l}
              </option>
            ))}
          </select>
        </label>
      </div>
    </header>
  );
}
