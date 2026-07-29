/**
 * 小组件：运行状态标记与生命/饱食度进度条。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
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
