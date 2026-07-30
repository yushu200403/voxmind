/**
 * 顶栏：项目名、WS 活性状态、主题与语言切换。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useTranslation } from "react-i18next";
import type { WsStatus } from "../api";
import { SUPPORTED_LOCALES } from "../i18n";
import { useTheme, type ThemePreference } from "../theme";
import { useAuth } from "../auth";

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
  const { preference, setPreference } = useTheme();
  const { status, isAdmin, busy, openLogin, logout } = useAuth();
  return (
    <header className="topbar">
      <div className="brand" aria-label="VoxMind">
        <img className="brand-mark" src="/favicon.svg" alt="" aria-hidden="true" />
        <span>VoxMind</span>
      </div>
      <div className="topbar-right">
        <div className={`connection-indicator connection-${wsStatus}`}>
          <span className="connection-mark" aria-hidden="true" />
          <span>{t(STATUS_KEY[wsStatus])}</span>
        </div>
        <div className={`topbar-auth topbar-auth-${status}`}>
          <span className="auth-mark" aria-hidden="true" />
          <span>
            {status === "loading"
              ? t("auth.checking")
              : isAdmin
                ? t("auth.role.admin")
                : t("auth.role.guest")}
          </span>
          <button
            type="button"
            className="btn btn-compact"
            disabled={busy || status === "loading"}
            onClick={() => {
              if (isAdmin) {
                void logout();
              } else {
                openLogin();
              }
            }}
          >
            {isAdmin ? t("auth.logout") : t("auth.openLogin")}
          </button>
        </div>
        <label className="topbar-field">
          <span>{t("app.theme")}</span>
          <select
            value={preference}
            onChange={(event) => {
              setPreference(event.target.value as ThemePreference);
            }}
          >
            <option value="system">{t("app.theme.system")}</option>
            <option value="light">{t("app.theme.light")}</option>
            <option value="dark">{t("app.theme.dark")}</option>
          </select>
        </label>
        <label className="topbar-field">
          <span>{t("app.language")}</span>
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
