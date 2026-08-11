/**
 * 玩家详情页：控制按钮区（启动/停止/重启 + 暂停/恢复 AI + 断开/重连世界，按状态启停用）
 * + 实时状态面板（WS state 频道）+ 统计面板（GET stats 一次 + WS stats 实时覆盖）
 * + 决策追踪列表（GET traces + WS 增量，默认摘要、点开 <details> 看完整 JSON）
 * + 指令/聊天输入 + 返回。
 * 四个面板支持一键放大铺满工作区（偏好存 localStorage），追踪列表支持暂停自动更新。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  api,
  ApiError,
  extractPlayerStatus,
  mergePlayerState,
  normalizePlayerStats,
  normalizeStateSummary,
  normalizeTrace,
  playerChannel,
  type PlayerStats,
  type PlayerStatus,
  type PlayerSummary,
  type PlayerTokenUsage,
  type TraceItem,
  type Vec3,
  type WsClient,
} from "../api";
import { useToast } from "./Toast";
import { ConfirmDialog } from "./ConfirmDialog";
import { PanelHeading, PanelMaximizeButton, StatBar, StatusBadge } from "./widgets";
import { PlayerScene3DCard } from "../three/lazy";
import { useAuth } from "../auth";
import { formatTraceAction, formatTraceTrigger } from "../trace-format";

const MAX_TRACES = 200;
const TOP_ITEMS = 10;

/** 可放大的面板；与 shell.css 的 .detail-workspace[data-maximized="…"] 选择器一一对应。 */
type PanelId = "scene" | "state" | "traces" | "stats";
const PANEL_IDS: readonly PanelId[] = ["scene", "state", "traces", "stats"];
const MAXIMIZED_STORAGE_KEY = "voxmind.detail.maximized";

function readMaximized(): PanelId | null {
  try {
    const raw = window.localStorage.getItem(MAXIMIZED_STORAGE_KEY);
    return PANEL_IDS.find((id) => id === raw) ?? null;
  } catch {
    return null; // 隐私模式下 localStorage 不可用，退回默认四宫格
  }
}

function writeMaximized(panel: PanelId | null): void {
  try {
    if (panel === null) window.localStorage.removeItem(MAXIMIZED_STORAGE_KEY);
    else window.localStorage.setItem(MAXIMIZED_STORAGE_KEY, panel);
  } catch {
    // 布局偏好写入失败不影响功能，忽略
  }
}

interface Props {
  ws: WsClient;
  playerId: string;
  /** 从列表页带入的初始快照（进入即有内容，随后被实时数据覆盖）。 */
  initial: PlayerSummary | null;
  onBack: () => void;
}

export function PlayerDetail({ ws, playerId, initial, onBack }: Props) {
  const { t } = useTranslation();
  const toast = useToast();
  const { isAdmin } = useAuth();
  const [player, setPlayer] = useState<PlayerSummary | null>(initial);
  const [traces, setTraces] = useState<TraceItem[]>([]);
  const [stats, setStats] = useState<PlayerStats | null>(null);
  const [tokenUsage, setTokenUsage] = useState<PlayerTokenUsage | null>(null);
  const [maximized, setMaximized] = useState<PanelId | null>(() => readMaximized());

  /**
   * 追踪列表是否跟随最新：新条目插在顶部会把用户正在看的内容顶下去，
   * 暂停后新条目先进缓冲区，恢复时一次性合并。
   * followingRef 供 WS 回调同步读取，避免订阅 effect 依赖 following 而反复重订。
   */
  const [following, setFollowing] = useState(true);
  const followingRef = useRef(true);
  const pendingRef = useRef<TraceItem[]>([]);
  const [pendingCount, setPendingCount] = useState(0);

  const reportError = useCallback(
    (err: unknown) => {
      const message = err instanceof ApiError ? err.message : String(err);
      toast(t("toast.fetchError", { message }), "error");
    },
    [t, toast],
  );

  const refreshPlayer = useCallback(() => {
    api
      .getPlayer(playerId)
      .then((p) => {
        if (p !== null) setPlayer(p);
      })
      .catch(reportError);
  }, [playerId, reportError]);

  const refreshTraces = useCallback(() => {
    api
      .getTraces(playerId)
      .then((list) => {
        pendingRef.current = [];
        setPendingCount(0);
        setTraces(sortTraces(list));
      })
      .catch(reportError);
  }, [playerId, reportError]);

  const refreshStats = useCallback(() => {
    api
      .getStats(playerId)
      .then(setStats)
      .catch(reportError);
  }, [playerId, reportError]);

  const refreshTokenUsage = useCallback(() => {
    api
      .getTokenUsage(playerId)
      .then(setTokenUsage)
      .catch(reportError);
  }, [playerId, reportError]);

  useEffect(() => {
    refreshPlayer();
    refreshTraces();
    refreshStats();
    refreshTokenUsage();
  }, [refreshPlayer, refreshTraces, refreshStats, refreshTokenUsage]);

  // WS：state 快照合并、traces 增量、events 状态变化、stats 整份覆盖
  useEffect(() => {
    const channels = [
      playerChannel(playerId, "state"),
      playerChannel(playerId, "traces"),
      playerChannel(playerId, "events"),
      playerChannel(playerId, "stats"),
      playerChannel(playerId, "cost"),
    ];
    ws.subscribe(channels);
    const off = ws.onEvent((ev) => {
      if (!channels.includes(ev.channel)) return;
      if (ev.kind === "resync") {
        if (ev.channel.endsWith(":traces")) refreshTraces();
        else if (ev.channel.endsWith(":stats")) refreshStats();
        else if (ev.channel.endsWith(":cost")) refreshTokenUsage();
        else refreshPlayer();
        return;
      }
      if (ev.channel.endsWith(":state")) {
        const snap = normalizeStateSummary(ev.payload);
        if (snap !== null) {
          setPlayer((cur) => (cur === null ? cur : mergePlayerState(cur, snap)));
        }
      } else if (ev.channel.endsWith(":traces")) {
        const item = normalizeTrace(ev.payload);
        if (item === null) return;
        if (followingRef.current) {
          setTraces((cur) => mergeTraces(cur, [item]));
          return;
        }
        pendingRef.current = mergeTraces(pendingRef.current, [item]);
        setPendingCount(pendingRef.current.length);
      } else if (ev.channel.endsWith(":stats")) {
        const next = normalizePlayerStats(ev.payload);
        if (next !== null) setStats(next); // 整份覆盖（stats 是累计快照，非增量）
      } else if (ev.channel.endsWith(":cost")) {
        refreshTokenUsage();
      } else {
        const status = extractPlayerStatus(ev.payload);
        if (status !== null) {
          setPlayer((cur) => (cur === null ? cur : { ...cur, status }));
        }
      }
    });
    return () => {
      off();
      ws.unsubscribe(channels);
    };
  }, [playerId, ws, refreshPlayer, refreshTraces, refreshStats, refreshTokenUsage]);

  const doAction = useCallback(
    (action: () => Promise<unknown>, okKey: string) => {
      if (!isAdmin) return;
      action()
        .then(() => {
          toast(t(okKey));
          refreshPlayer();
        })
        .catch(reportError);
    },
    [isAdmin, refreshPlayer, reportError, t, toast],
  );

  const toggleMaximized = useCallback((panel: PanelId) => {
    setMaximized((current) => {
      const next = current === panel ? null : panel;
      writeMaximized(next);
      return next;
    });
  }, []);

  const pauseFollow = useCallback(() => {
    followingRef.current = false;
    setFollowing(false);
  }, []);

  const resumeFollow = useCallback(() => {
    followingRef.current = true;
    const pending = pendingRef.current;
    pendingRef.current = [];
    setPendingCount(0);
    setFollowing(true);
    if (pending.length > 0) setTraces((cur) => mergeTraces(cur, pending));
  }, []);

  const panelAction = (panel: PanelId, label: string) => (
    <PanelMaximizeButton
      active={maximized === panel}
      panelLabel={label}
      onToggle={() => {
        toggleMaximized(panel);
      }}
    />
  );

  return (
    <main className="page page-detail">
      <header className="page-titlebar detail-titlebar">
        <button type="button" className="btn" onClick={onBack}>
          ← {t("common.back")}
        </button>
        <div className="detail-identity">
          {player !== null ? <StatusBadge status={player.status} /> : null}
          <h1>{player?.name ?? playerId}</h1>
        </div>
        {/* 放大态的兜底出口：某个面板（如 3D chunk 加载失败）可能整体不渲染，
            此时面板内的还原按钮也不存在，必须有一个面板外的入口能回到四宫格。 */}
        {maximized !== null ? (
          <button
            type="button"
            className="btn detail-restore"
            onClick={() => {
              setMaximized(null);
              writeMaximized(null);
            }}
          >
            {t("detail.panel.restoreAll")}
          </button>
        ) : null}
        <ControlBar
          status={player?.status}
          playerName={player?.name ?? playerId}
          canWrite={isAdmin}
          onAction={(fn, okKey) => {
            doAction(() => fn(playerId), okKey);
          }}
        />
      </header>

      <div className="detail-workspace" data-maximized={maximized ?? undefined}>
        <PlayerScene3DCard
          key={playerId}
          playerId={playerId}
          player={player}
          headerAction={panelAction("scene", t("three.title"))}
        />

        <section className="sheet-panel state-panel">
          <PanelHeading title={t("detail.stateTitle")}>
            {panelAction("state", t("detail.stateTitle"))}
          </PanelHeading>
          {player === null ? (
            <p className="sheet-message">{t("common.loading")}</p>
          ) : (
            <div className="state-content">
              <StatBar label={t("players.health")} value={player.health} max={20} kind="health" />
              <StatBar label={t("players.food")} value={player.food} max={20} kind="food" />
              <dl className="kv">
                <div>
                  <dt>{t("detail.connection")}</dt>
                  <dd>
                    {player.connection !== undefined
                      ? t(`detail.connection.${player.connection}`)
                      : t("common.none")}
                  </dd>
                </div>
                <div>
                  <dt>{t("detail.position")}</dt>
                  <dd>{player.position !== undefined ? fmtVec3(player.position) : t("common.none")}</dd>
                </div>
                <div>
                  <dt>{t("detail.dimension")}</dt>
                  <dd>{player.dimension ?? t("common.none")}</dd>
                </div>
                <div>
                  <dt>{t("detail.skill")}</dt>
                  <dd>{player.currentSkill ?? t("common.none")}</dd>
                </div>
                <div>
                  <dt>{t("players.goal")}</dt>
                  <dd title={player.currentGoal ?? undefined}>
                    {player.currentGoal ?? t("common.none")}
                  </dd>
                </div>
              </dl>
            </div>
          )}

          <CommandBox
            canWrite={isAdmin}
            placeholderKey="detail.commandPlaceholder"
            buttonKey="detail.commandSend"
            okKey="toast.commandSent"
            send={(text) => api.sendCommand(playerId, text)}
            onError={reportError}
          />
          <CommandBox
            canWrite={isAdmin}
            placeholderKey="detail.chatPlaceholder"
            buttonKey="detail.chatSend"
            okKey="toast.chatSent"
            send={(text) => api.sendChat(playerId, text)}
            onError={reportError}
          />
        </section>

        <section className="sheet-panel traces-panel">
          <PanelHeading title={t("detail.tracesTitle")}>
            <button
              type="button"
              className="btn btn-compact trace-follow"
              aria-pressed={following}
              aria-label={t(
                following ? "detail.trace.followPause" : "detail.trace.followResume",
              )}
              onClick={following ? pauseFollow : resumeFollow}
            >
              {following
                ? t("detail.trace.following")
                : pendingCount > 0
                  ? t("detail.trace.pausedPending", { n: String(pendingCount) })
                  : t("detail.trace.paused")}
            </button>
            {panelAction("traces", t("detail.tracesTitle"))}
          </PanelHeading>
          {traces.length === 0 ? (
            <p className="sheet-message">{t("detail.tracesEmpty")}</p>
          ) : (
            <div className="trace-table-shell">
              <div className="trace-table-head">
                <div className="trace-table-header" aria-hidden="true">
                  <span>{t("detail.trace.time")}</span>
                  <span>{t("detail.trace.trigger")}</span>
                  <span>{t("detail.trace.decision")}</span>
                  <span>{t("detail.trace.next")}</span>
                </div>
              </div>
              <ol className="trace-list">
                {traces.map((tr) => (
                  <TraceRow key={tr.id} trace={tr} />
                ))}
              </ol>
            </div>
          )}
        </section>

        <StatsPanel
          stats={stats}
          tokenUsage={tokenUsage}
          headerAction={panelAction("stats", t("detail.statsTitle"))}
        />
      </div>
    </main>
  );
}

// ── 控制按钮区 ─────────────────────────────────────────

interface ControlBarProps {
  status: PlayerStatus | undefined;
  playerName: string;
  canWrite: boolean;
  onAction: (fn: (id: string) => Promise<unknown>, okKey: string) => void;
}

function ControlBar({ status, playerName, canWrite, onAction }: ControlBarProps) {
  const { t } = useTranslation();
  const [confirmStop, setConfirmStop] = useState(false);
  useEffect(() => {
    if (!canWrite) setConfirmStop(false);
  }, [canWrite]);
  // 可用性跟随状态：进程不在跑才能启动；在跑（含瞬态）才能停止/重启；
  // 只有 running 才允许 AI 暂停/恢复与世界断开/重连（Runtime 在线才有人受理）。
  const canStart = status === "stopped" || status === "crashed" || status === "quarantined";
  const canStop = status === "running" || status === "starting" || status === "restarting";
  const isRunning = status === "running";
  return (
    <>
      <section className="detail-controls" aria-label={t("detail.controlsTitle")}>
        <div className="control-group">
          <button
            type="button"
            className="btn btn-small"
            disabled={!canWrite || !canStart}
            onClick={() => {
              onAction(api.startPlayer, "toast.started");
            }}
          >
            {t("players.action.start")}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!canWrite || !canStop}
            onClick={() => {
              setConfirmStop(true);
            }}
          >
            {t("players.action.stop")}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!canWrite || !canStop}
            onClick={() => {
              onAction(api.restartPlayer, "toast.restarted");
            }}
          >
            {t("players.action.restart")}
          </button>
        </div>
        <div className="control-group">
          <button
            type="button"
            className="btn btn-small"
            disabled={!canWrite || !isRunning}
            onClick={() => {
              onAction(api.pausePlayer, "toast.paused");
            }}
          >
            {t("players.action.pause")}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!canWrite || !isRunning}
            onClick={() => {
              onAction(api.resumePlayer, "toast.resumed");
            }}
          >
            {t("players.action.resume")}
          </button>
        </div>
        <div className="control-group">
          <button
            type="button"
            className="btn btn-small"
            disabled={!canWrite || !isRunning}
            onClick={() => {
              onAction(api.worldDisconnect, "toast.worldDisconnected");
            }}
          >
            {t("players.action.worldDisconnect")}
          </button>
          <button
            type="button"
            className="btn btn-small"
            disabled={!canWrite || !isRunning}
            onClick={() => {
              onAction(api.worldConnect, "toast.worldConnected");
            }}
          >
            {t("players.action.worldConnect")}
          </button>
        </div>
      </section>
      <ConfirmDialog
        open={canWrite && confirmStop}
        title={t("players.confirmStopTitle")}
        message={t("players.confirmStop", { name: playerName })}
        confirmLabel={t("players.action.stop")}
        destructive
        onConfirm={() => {
          setConfirmStop(false);
          if (canWrite) onAction(api.stopPlayer, "toast.stopped");
        }}
        onCancel={() => {
          setConfirmStop(false);
        }}
      />
    </>
  );
}

// ── 统计面板 ───────────────────────────────────────────

function StatsPanel({
  stats,
  tokenUsage,
  headerAction,
}: {
  stats: PlayerStats | null;
  tokenUsage: PlayerTokenUsage | null;
  headerAction: ReactNode;
}) {
  const { t } = useTranslation();

  const topItems = useMemo(() => {
    if (stats === null) return [];
    return Object.entries(stats.itemsGained)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, TOP_ITEMS);
  }, [stats]);

  return (
    <section className="sheet-panel stats-panel">
      <PanelHeading title={t("detail.statsTitle")}>{headerAction}</PanelHeading>
      <div className="stats-content">
        <h3 className="stats-subhead stats-subhead-first">{t("detail.stats.tokenUsage")}</h3>
        {tokenUsage === null ? (
          <p className="muted">{t("detail.stats.tokenUsageEmpty")}</p>
        ) : (
          <TokenUsageTable usage={tokenUsage} />
        )}

        <h3 className="stats-subhead">{t("detail.stats.gameStats")}</h3>
        {stats === null ? (
          <p className="muted">{t("detail.stats.empty")}</p>
        ) : (
          <>
            <div className="stats-grid">
              <StatTile
                label={t("detail.stats.deaths")}
                value={String(stats.deaths)}
                sub={
                  stats.lastDeath !== undefined
                    ? `${t("detail.stats.lastDeath")}: ${fmtTime(stats.lastDeath.ts)}${
                        stats.lastDeath.position !== undefined
                          ? ` @ ${fmtVec3(stats.lastDeath.position)}`
                          : ""
                      }`
                    : undefined
                }
              />
              <StatTile
                label={t("detail.stats.playTime")}
                value={t("detail.stats.duration", durationParts(stats.playTimeMs))}
              />
              <StatTile
                label={t("detail.stats.distance")}
                value={t("detail.stats.distanceValue", {
                  n: String(Math.round(stats.distanceTraveled)),
                })}
              />
              <StatTile label={t("detail.stats.decisions")} value={String(stats.decisions)} />
              <StatTile
                label={t("detail.stats.skills")}
                value={t("detail.stats.skillsValue", {
                  ok: String(stats.skillsSucceeded),
                  fail: String(stats.skillsFailed),
                })}
              />
            </div>

            <h3 className="stats-subhead">{t("detail.stats.advancements")}</h3>
            {stats.advancements.length === 0 ? (
              <p className="muted">{t("detail.stats.advancementsEmpty")}</p>
            ) : (
              <ol className="adv-list">
                {stats.advancements.map((a) => (
                  <li key={a.id} className="adv-row">
                    <span className="adv-title">{a.title}</span>
                    <span className="adv-time" title={fmtTime(a.achievedAt)}>
                      {fmtTime(a.achievedAt)}
                    </span>
                  </li>
                ))}
              </ol>
            )}

            <h3 className="stats-subhead">{t("detail.stats.items")}</h3>
            {topItems.length === 0 ? (
              <p className="muted">{t("detail.stats.itemsEmpty")}</p>
            ) : (
              <table className="items-table">
                <thead>
                  <tr>
                    <th>{t("detail.stats.itemName")}</th>
                    <th className="items-count">{t("detail.stats.itemCount")}</th>
                  </tr>
                </thead>
                <tbody>
                  {topItems.map(([id, count]) => (
                    <tr key={id}>
                      <td>{id}</td>
                      <td className="items-count">{count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function TokenUsageTable({ usage }: { usage: PlayerTokenUsage }) {
  const { t } = useTranslation();
  const rows = [
    ["hour", usage.hour],
    ["day", usage.day],
    ["week", usage.week],
    ["total", usage.total],
  ] as const;
  return (
    <table className="token-usage-table">
      <thead>
        <tr>
          <th>{t("detail.stats.tokenWindow")}</th>
          <th>{t("detail.stats.tokenCached")}</th>
          <th>{t("detail.stats.tokenUncached")}</th>
          <th>{t("detail.stats.tokenOutput")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([period, values]) => (
          <tr key={period}>
            <th scope="row">{t(`detail.stats.tokenWindow.${period}`)}</th>
            <td>{fmtTokens(values.cachedInputTokens)}</td>
            <td>{fmtTokens(values.uncachedInputTokens)}</td>
            <td>{fmtTokens(values.outputTokens)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function StatTile({
  label,
  value,
  sub,
}: {
  label: string;
  value: string;
  sub?: string | undefined;
}) {
  return (
    <div className="stat-tile">
      <span className="stat-tile-label">{label}</span>
      <span className="stat-tile-value">{value}</span>
      {sub !== undefined ? <span className="stat-tile-sub">{sub}</span> : null}
    </div>
  );
}

// ── 格式化工具 ─────────────────────────────────────────

function fmtVec3(p: Vec3): string {
  return `${String(Math.round(p.x))}, ${String(Math.round(p.y))}, ${String(Math.round(p.z))}`;
}

function fmtTime(ts: number): string {
  return ts > 0 ? new Date(ts).toLocaleString() : "—";
}

function fmtTokens(value: number): string {
  return new Intl.NumberFormat().format(Math.max(0, Math.round(value)));
}

/** 在线时长毫秒 → 「x 时 x 分」插值参数（不足 1 分钟显示 0 分）。 */
function durationParts(ms: number): { h: string; m: string } {
  const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
  return { h: String(Math.floor(totalMinutes / 60)), m: String(totalMinutes % 60) };
}

// ── 决策追踪 ───────────────────────────────────────────

function sortTraces(list: TraceItem[]): TraceItem[] {
  return [...list].sort((a, b) => b.seq - a.seq || b.ts - a.ts);
}

/** 按 id 去重后重排并截断到 MAX_TRACES（用于 WS 增量与暂停缓冲区的合并）。 */
function mergeTraces(current: readonly TraceItem[], incoming: readonly TraceItem[]): TraceItem[] {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return sortTraces([...byId.values()]).slice(0, MAX_TRACES);
}

function summaryText(summary: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = summary[k];
    if (v === undefined || v === null) continue;
    if (typeof v === "string") return v;
    return JSON.stringify(v);
  }
  return "—";
}

function TraceRow({ trace }: { trace: TraceItem }) {
  const { t } = useTranslation();
  const time = trace.ts > 0 ? new Date(trace.ts).toLocaleTimeString() : "—";
  const trigger = formatTraceTrigger(trace, t);
  const decision = summaryText(trace.summary, [
    "decision",
    "reasoningDigest",
    "digest",
    "summary",
  ]);
  const next = formatTraceAction(trace, t);
  // <details>/<summary> 不能承载表格语义，视觉表头 aria-hidden，
  // 由 summary 的 aria-label 提供「字段名: 值」的完整朗读内容。
  const srLabel = [
    `${t("detail.trace.time")}: ${time}`,
    `${t("detail.trace.trigger")}: ${trigger}`,
    `${t("detail.trace.decision")}: ${decision}`,
    `${t("detail.trace.next")}: ${next}`,
  ].join("; ");
  return (
    <li className="trace-row">
      <details>
        <summary aria-label={srLabel}>
          <span className="trace-time" title={trace.ts > 0 ? fmtTime(trace.ts) : undefined}>
            {time}
          </span>
          <span title={trigger}>{trigger}</span>
          <span title={decision}>{decision}</span>
          <span title={next}>{next}</span>
        </summary>
        <div className="trace-detail">
          <em>{t("detail.trace.detail")}</em>
          <pre>
            {JSON.stringify(
              {
                seq: trace.seq,
                correlationId: trace.correlationId,
                summary: trace.summary,
                detail: trace.detail,
              },
              null,
              2,
            )}
          </pre>
        </div>
      </details>
    </li>
  );
}

interface CommandBoxProps {
  canWrite: boolean;
  placeholderKey: string;
  buttonKey: string;
  okKey: string;
  send: (text: string) => Promise<unknown>;
  onError: (err: unknown) => void;
}

function CommandBox({
  canWrite,
  placeholderKey,
  buttonKey,
  okKey,
  send,
  onError,
}: CommandBoxProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!canWrite) setText("");
  }, [canWrite]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (trimmed === "" || busy || !canWrite) return;
    setBusy(true);
    send(trimmed)
      .then(() => {
        toast(t(okKey));
        setText("");
      })
      .catch(onError)
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <form className="command-box" onSubmit={submit}>
      <input
        value={text}
        placeholder={t(placeholderKey)}
        disabled={!canWrite}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      <button
        type="submit"
        className="btn btn-primary btn-small"
        disabled={busy || !canWrite}
      >
        {t(buttonKey)}
      </button>
    </form>
  );
}
