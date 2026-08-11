/**
 * 小组件：运行状态标记、生命/饱食度进度条、面板标题栏与面板开关按钮。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { PlayerStatus } from "../api";

export function StatusBadge({ status }: { status: PlayerStatus }) {
  const { t } = useTranslation();
  return <span className={`badge badge-${status}`}>{t(`players.status.${status}`)}</span>;
}

interface StatBarProps {
  label: string;
  value: number | undefined;
  max: number;
  kind: "health" | "food";
}

export function StatBar({ label, value, max, kind }: StatBarProps) {
  const { t } = useTranslation();
  const pct =
    value === undefined ? 0 : Math.max(0, Math.min(100, Math.round((value / max) * 100)));
  const displayValue =
    value === undefined ? undefined : Number.isInteger(value) ? String(value) : value.toFixed(1);
  return (
    <div className="stat-bar-row">
      <span className="stat-bar-label">{label}</span>
      <div
        className="stat-bar-track"
        role={value === undefined ? undefined : "progressbar"}
        aria-label={label}
        aria-valuemin={value === undefined ? undefined : 0}
        aria-valuemax={value === undefined ? undefined : max}
        aria-valuenow={value}
      >
        <div className={`stat-bar-fill fill-${kind}`} style={{ width: `${String(pct)}%` }} />
      </div>
      <span className="stat-bar-value">
        {displayValue === undefined ? t("common.none") : `${displayValue}/${String(max)}`}
      </span>
    </div>
  );
}

/** 面板标题栏：标题 + 右侧操作区（放大/还原、跟随开关等）。 */
export function PanelHeading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="panel-heading">
      <h2>{title}</h2>
      {children !== undefined ? <div className="panel-actions">{children}</div> : null}
    </header>
  );
}

/**
 * 面板放大/还原按钮：详情页四宫格在中小屏幕上每格都太矮，
 * 一键把当前面板铺满工作区，再点一次还原。
 */
export function PanelMaximizeButton({
  active,
  panelLabel,
  onToggle,
}: {
  active: boolean;
  panelLabel: string;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="btn btn-compact"
      aria-pressed={active}
      aria-label={t(active ? "detail.panel.restoreOf" : "detail.panel.maximizeOf", {
        panel: panelLabel,
      })}
      onClick={onToggle}
    >
      {t(active ? "detail.panel.restore" : "detail.panel.maximize")}
    </button>
  );
}
