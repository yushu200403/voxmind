/**
 * 玩家详情页：控制按钮区（启动/停止/重启 + 暂停/恢复 AI + 断开/重连世界，按状态启停用）
 * + 实时状态面板（WS state 频道）+ 统计面板（GET stats 一次 + WS stats 实时覆盖）
 * + 决策追踪列表（GET traces + WS 增量，默认摘要、点开 <details> 看完整 JSON）
 * + 指令/聊天输入 + 返回。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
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
import { StatBar, StatusBadge } from "./widgets";
import { PlayerScene3DCard } from "../three/lazy";

const MAX_TRACES = 200;
const TOP_ITEMS = 10;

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
  const [player, setPlayer] = useState<PlayerSummary | null>(initial);
  const [traces, setTraces] = useState<TraceItem[]>([]);
  const [stats, setStats] = useState<PlayerStats | null>(null);
  const [tokenUsage, setTokenUsage] = useState<PlayerTokenUsage | null>(null);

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
        if (item !== null) {
          setTraces((cur) =>
            sortTraces([item, ...cur.filter((x) => x.id !== item.id)]).slice(0, MAX_TRACES),
          );
        }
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
      action()
        .then(() => {
          toast(t(okKey));
          refreshPlayer();
        })
        .catch(reportError);
    },
    [refreshPlayer, reportError, t, toast],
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
        <ControlBar
          status={player?.status}
          playerName={player?.name ?? playerId}
          onAction={(fn, okKey) => {
            doAction(() => fn(playerId), okKey);
          }}
        />
      </header>

      <div className="detail-workspace">
        <PlayerScene3DCard key={playerId} playerId={playerId} player={player} />

        <section className="sheet-panel state-panel">
          <h2 className="panel-heading">{t("detail.stateTitle")}</h2>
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
                  <dd>{player.currentGoal ?? t("common.none")}</dd>
                </div>
              </dl>
            </div>
          )}

          <CommandBox
            placeholderKey="detail.commandPlaceholder"
            buttonKey="detail.commandSend"
            okKey="toast.commandSent"
            send={(text) => api.sendCommand(playerId, text)}
            onError={reportError}
          />
          <CommandBox
            placeholderKey="detail.chatPlaceholder"
            buttonKey="detail.chatSend"
            okKey="toast.chatSent"
            send={(text) => api.sendChat(playerId, text)}
            onError={reportError}
          />
        </section>

        <section className="sheet-panel traces-panel">
          <h2 className="panel-heading">{t("detail.tracesTitle")}</h2>
          {traces.length === 0 ? (
            <p className="sheet-message">{t("detail.tracesEmpty")}</p>
          ) : (
            <div className="trace-table-shell" role="table">
              <div className="trace-table-head" role="rowgroup">
                <div className="trace-table-header" role="row">
                  <span role="columnheader">{t("detail.trace.time")}</span>
                  <span role="columnheader">{t("detail.trace.trigger")}</span>
                  <span role="columnheader">{t("detail.trace.decision")}</span>
                  <span role="columnheader">{t("detail.trace.next")}</span>
                </div>
              </div>
              <ol className="trace-list" role="rowgroup">
                {traces.map((tr) => (
                  <TraceRow key={tr.id} trace={tr} />
                ))}
              </ol>
            </div>
          )}
        </section>

        <StatsPanel stats={stats} tokenUsage={tokenUsage} />
      </div>
    </main>
  );
}

// ── 控制按钮区 ─────────────────────────────────────────

interface ControlBarProps {
  status: PlayerStatus | undefined;
  playerName: string;
  onAction: (fn: (id: string) => Promise<unknown>, okKey: string) => void;
}

function ControlBar({ status, playerName, onAction }: ControlBarProps) {
  const { t } = useTranslation();
  const [confirmStop, setConfirmStop] = useState(false);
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
          disabled={!canStart}
          onClick={() => {
            onAction(api.startPlayer, "toast.started");
          }}
        >
          {t("players.action.start")}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!canStop}
          onClick={() => {
            setConfirmStop(true);
          }}
        >
          {t("players.action.stop")}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!canStop}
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
          disabled={!isRunning}
          onClick={() => {
            onAction(api.pausePlayer, "toast.paused");
          }}
        >
          {t("players.action.pause")}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!isRunning}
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
          disabled={!isRunning}
          onClick={() => {
            onAction(api.worldDisconnect, "toast.worldDisconnected");
          }}
        >
          {t("players.action.worldDisconnect")}
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!isRunning}
          onClick={() => {
            onAction(api.worldConnect, "toast.worldConnected");
          }}
        >
          {t("players.action.worldConnect")}
        </button>
        </div>
      </section>
      <ConfirmDialog
        open={confirmStop}
        title={t("players.confirmStopTitle")}
        message={t("players.confirmStop", { name: playerName })}
        confirmLabel={t("players.action.stop")}
        destructive
        onConfirm={() => {
          setConfirmStop(false);
          onAction(api.stopPlayer, "toast.stopped");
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
}: {
  stats: PlayerStats | null;
  tokenUsage: PlayerTokenUsage | null;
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
      <h2 className="panel-heading">{t("detail.statsTitle")}</h2>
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
                  <span className="adv-time">{fmtTime(a.achievedAt)}</span>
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

function summaryText(summary: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = summary[k];
    if (v === undefined || v === null) continue;
    if (typeof v === "string") return v;
    return JSON.stringify(v);
  }
  return "—";
}

type Translator = ReturnType<typeof useTranslation>["t"];

const TRIGGER_KEYS: Record<string, string> = {
  event: "detail.trace.triggerType.event",
  "skill-finished": "detail.trace.triggerType.skillFinished",
  situation: "detail.trace.triggerType.situation",
  "buffer-threshold": "detail.trace.triggerType.bufferThreshold",
  periodic: "detail.trace.triggerType.periodic",
  "player-command": "detail.trace.triggerType.playerCommand",
  recovery: "detail.trace.triggerType.recovery",
};

const SKILL_KEYS: Record<string, string> = {
  "nav.goto": "detail.skillName.navGoto",
  "nav.returnHome": "detail.skillName.navReturnHome",
  "gather.wood": "detail.skillName.gatherWood",
  "mine.block": "detail.skillName.mineBlock",
  "place.block": "detail.skillName.placeBlock",
  "craft.item": "detail.skillName.craftItem",
  "smelt.item": "detail.skillName.smeltItem",
  "survive.eat": "detail.skillName.surviveEat",
  "survive.surface": "detail.skillName.surviveSurface",
  "survive.fleeDanger": "detail.skillName.surviveFleeDanger",
  "combat.retreat": "detail.skillName.combatRetreat",
  "collect.drops": "detail.skillName.collectDrops",
  "store.deposit": "detail.skillName.storeDeposit",
  "store.withdraw": "detail.skillName.storeWithdraw",
};

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function compactArgs(value: unknown): string {
  const args = recordValue(value);
  if (args === null) return "";
  return Object.entries(args)
    .slice(0, 3)
    .map(([key, item]) => {
      const rendered =
        typeof item === "string" || typeof item === "number" || typeof item === "boolean"
          ? String(item)
          : JSON.stringify(item);
      return `${key}=${rendered}`;
    })
    .join(", ");
}

function formatTraceTrigger(trace: TraceItem, t: Translator): string {
  const trigger = stringValue(trace.summary["trigger"]);
  if (trigger === undefined) return t("detail.trace.triggerType.unknown");
  const key = TRIGGER_KEYS[trigger];
  return key === undefined ? trigger : t(key);
}

function formatTraceAction(trace: TraceItem, t: Translator): string {
  const action = recordValue(trace.summary["nextActionDetail"]);
  const kind = stringValue(action?.["kind"]) ?? stringValue(trace.summary["nextAction"]);
  if (kind === undefined || kind === "none") return t("detail.trace.action.none");

  if (kind === "skill") {
    const skill = recordValue(action?.["skill"]);
    const name = stringValue(skill?.["name"]);
    if (name === undefined) return t("detail.trace.action.skillGeneric");
    const skillKey = SKILL_KEYS[name];
    const displayName = skillKey === undefined ? name : t(skillKey);
    const args = compactArgs(skill?.["args"]);
    return args === ""
      ? t("detail.trace.action.skill", { name: displayName })
      : t("detail.trace.action.skillArgs", { name: displayName, args });
  }

  if (kind === "wait") {
    const wait = recordValue(action?.["wait"]);
    const reason = stringValue(wait?.["reason"]);
    return reason === undefined
      ? t("detail.trace.action.wait")
      : t("detail.trace.action.waitReason", { reason });
  }

  if (kind === "delegate") {
    const delegate = recordValue(action?.["delegate"]);
    const brief = stringValue(delegate?.["brief"]);
    return brief === undefined
      ? t("detail.trace.action.delegate")
      : t("detail.trace.action.delegateBrief", { brief });
  }

  if (kind === "server_command") {
    const command = recordValue(action?.["serverCommand"]);
    const text = stringValue(command?.["text"]);
    return text === undefined
      ? t("detail.trace.action.serverCommand")
      : t("detail.trace.action.serverCommandText", { text });
  }

  return kind;
}

function TraceRow({ trace }: { trace: TraceItem }) {
  const { t } = useTranslation();
  const time = trace.ts > 0 ? new Date(trace.ts).toLocaleTimeString() : "—";
  return (
    <li className="trace-row" role="row">
      <details>
        <summary>
          <span className="trace-time" role="cell">
            {time}
          </span>
          <span role="cell">{formatTraceTrigger(trace, t)}</span>
          <span role="cell">
            {summaryText(trace.summary, ["decision", "reasoningDigest", "digest", "summary"])}
          </span>
          <span role="cell">{formatTraceAction(trace, t)}</span>
        </summary>
        <div className="trace-detail">
          <em>{t("detail.trace.detail")}</em>
          <pre>
            {JSON.stringify(
              { seq: trace.seq, correlationId: trace.correlationId, summary: trace.summary, detail: trace.detail },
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
  placeholderKey: string;
  buttonKey: string;
  okKey: string;
  send: (text: string) => Promise<unknown>;
  onError: (err: unknown) => void;
}

function CommandBox({ placeholderKey, buttonKey, okKey, send, onError }: CommandBoxProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (trimmed === "" || busy) return;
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
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      <button type="submit" className="btn btn-primary btn-small" disabled={busy}>
        {t(buttonKey)}
      </button>
    </form>
  );
}
