/**
 * 小组件：状态徽章（running=绿 stopped=灰 crashed/quarantined=红 starting/restarting=黄）
 * 与生命/饥饿条。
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
  return (
    <div className="stat-bar-row">
      <span className="stat-bar-label">{label}</span>
      <div className="stat-bar-track">
        <div className={`stat-bar-fill fill-${kind}`} style={{ width: `${String(pct)}%` }} />
      </div>
      <span className="stat-bar-value">
        {value === undefined ? t("common.none") : `${String(value)}/${String(max)}`}
      </span>
    </div>
  );
}
