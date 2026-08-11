/**
 * 玩家总览：权威列表轮询与实时 WS 状态合并，并提供搜索/筛选/排序、
 * 创建、启停、重启和删除控制。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  api,
  ApiError,
  extractPlayerStatus,
  mergePlayerState,
  normalizeStateSummary,
  playerChannel,
  PLAYER_STATUSES,
  type PlayerStatus,
  type PlayerSummary,
  type WsClient,
} from "../api";
import { ConfirmDialog } from "./ConfirmDialog";
import { CreatePlayerModal } from "./CreatePlayerModal";
import { useToast } from "./Toast";
import { StatBar, StatusBadge } from "./widgets";
import { useAuth } from "../auth";

/** 权威列表轮询间隔。 */
const POLL_INTERVAL_MS = 10_000;
/**
 * events 频道消息触发的列表刷新去抖窗口：事件只做本地状态合并，
 * 权威列表在窗口末尾合并成一次 GET /players，避免多玩家高频事件
 * 把请求打成风暴并导致整表重建闪烁。
 */
const EVENT_REFRESH_DEBOUNCE_MS = 1_000;

interface Props {
  ws: WsClient;
  onOpenPlayer: (player: PlayerSummary) => void;
}

type PendingAction =
  | { kind: "stop"; player: PlayerSummary }
  | { kind: "delete"; player: PlayerSummary };

/** 状态筛选：全部 / 世界已连接 / 需处理 / 具体运行状态。 */
type StatusFilter = "all" | "connected" | "attention" | PlayerStatus;

type SortKey = "name" | "status" | "health" | "goal" | "cost" | "heartbeat";
type SortDir = "asc" | "desc";
interface SortState {
  key: SortKey;
  dir: SortDir;
}

const DEFAULT_SORT: SortState = { key: "name", dir: "asc" };

/** 表头列定义（顺序即 DOM 顺序，player.css 按 nth-child 设列宽）。key 为 null 表示不可排序。 */
const COLUMNS: readonly { key: SortKey | null; labelKey: string }[] = [
  { key: "name", labelKey: "players.column.player" },
  { key: "status", labelKey: "players.column.runtime" },
  { key: "health", labelKey: "players.column.vitals" },
  { key: "goal", labelKey: "players.goal" },
  { key: "cost", labelKey: "players.costPerHour" },
  { key: "heartbeat", labelKey: "players.heartbeat" },
  { key: null, labelKey: "players.column.actions" },
];

/** 状态排序按「需关注程度」而非字母序，升序即最需要处理的在前。 */
const STATUS_RANK: Record<PlayerStatus, number> = {
  crashed: 0,
  quarantined: 1,
  restarting: 2,
  starting: 3,
  running: 4,
  stopped: 5,
};

function needsAttention(player: PlayerSummary): boolean {
  return player.status === "crashed" || player.status === "quarantined";
}

function matchesStatusFilter(player: PlayerSummary, filter: StatusFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "connected":
      return player.connection === "connected";
    case "attention":
      return needsAttention(player);
    default:
      return player.status === filter;
  }
}

function matchesQuery(player: PlayerSummary, query: string): boolean {
  if (query === "") return true;
  return (
    player.name.toLowerCase().includes(query) || player.id.toLowerCase().includes(query)
  );
}

/** 该列是否无值——缺值恒排末尾，不随升降序翻转。 */
function isMissing(player: PlayerSummary, key: SortKey): boolean {
  switch (key) {
    case "health":
      return player.health === undefined;
    case "goal":
      return player.currentGoal === undefined || player.currentGoal === "";
    case "cost":
      return player.costPerHourUsd === undefined;
    case "heartbeat":
      return player.lastHeartbeatTs === undefined;
    default:
      return false;
  }
}

function compareBy(a: PlayerSummary, b: PlayerSummary, key: SortKey): number {
  switch (key) {
    case "name":
      return a.name.localeCompare(b.name);
    case "status":
      return STATUS_RANK[a.status] - STATUS_RANK[b.status];
    case "health":
      return (a.health ?? 0) - (b.health ?? 0);
    case "goal":
      return (a.currentGoal ?? "").localeCompare(b.currentGoal ?? "");
    case "cost":
      return (a.costPerHourUsd ?? 0) - (b.costPerHourUsd ?? 0);
    case "heartbeat":
      return (a.lastHeartbeatTs ?? 0) - (b.lastHeartbeatTs ?? 0);
  }
}

function sortPlayers(list: readonly PlayerSummary[], sort: SortState): PlayerSummary[] {
  const factor = sort.dir === "asc" ? 1 : -1;
  return [...list].sort((a, b) => {
    const aMissing = isMissing(a, sort.key);
    const bMissing = isMissing(b, sort.key);
    if (aMissing !== bMissing) return aMissing ? 1 : -1;
    const primary = compareBy(a, b, sort.key);
    if (primary !== 0) return factor * primary;
    return a.name.localeCompare(b.name);
  });
}

export function PlayerList({ ws, onOpenPlayer }: Props) {
  const { t } = useTranslation();
  const toast = useToast();
  const { isAdmin } = useAuth();
  const [players, setPlayers] = useState<PlayerSummary[] | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT);

  useEffect(() => {
    if (isAdmin) return;
    setShowCreate(false);
    setPendingAction(null);
  }, [isAdmin]);

  // 心跳「N 秒前」按秒走动：只驱动时间文案，不触发任何请求。
  const [nowTs, setNowTs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowTs(Date.now());
    }, 1_000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);

  const refresh = useCallback(() => {
    api
      .listPlayers()
      .then(setPlayers)
      .catch((err: unknown) => {
        const message = err instanceof ApiError ? err.message : String(err);
        toast(t("toast.fetchError", { message }), "error");
      });
  }, [t, toast]);

  // 窗口内首次调用即排定一次尾部刷新，其余调用合并进同一次请求。
  const refreshTimerRef = useRef<number | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      refresh();
    }, EVENT_REFRESH_DEBOUNCE_MS);
  }, [refresh]);

  useEffect(
    () => () => {
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [refresh]);

  const idsKey = useMemo(() => (players ?? []).map((p) => p.id).sort().join(","), [players]);
  useEffect(() => {
    if (idsKey === "") return;
    const channels = idsKey
      .split(",")
      .flatMap((id) => [playerChannel(id, "state"), playerChannel(id, "events")]);
    ws.subscribe(channels);
    const off = ws.onEvent((event) => {
      const match = /^player:(.+):(state|events)$/.exec(event.channel);
      const id = match?.[1];
      const kind = match?.[2];
      if (id === undefined || kind === undefined) return;
      if (event.kind === "resync") {
        refresh();
        return;
      }
      if (kind === "state") {
        const snapshot = normalizeStateSummary(event.payload);
        if (snapshot !== null) {
          setPlayers((current) =>
            current === null
              ? current
              : current.map((player) =>
                  player.id === id ? mergePlayerState(player, snapshot) : player,
                ),
          );
        }
        return;
      }
      const status = extractPlayerStatus(event.payload);
      if (status !== null) {
        setPlayers((current) =>
          current === null
            ? current
            : current.map((player) => (player.id === id ? { ...player, status } : player)),
        );
      }
      // 事件里没有的字段（成本、心跳等）仍需权威列表补齐，但合并成一次去抖请求。
      scheduleRefresh();
    });
    return () => {
      off();
      ws.unsubscribe(channels);
    };
  }, [idsKey, ws, refresh, scheduleRefresh]);

  const doAction = useCallback(
    (action: () => Promise<unknown>, okKey: string) => {
      if (!isAdmin) return;
      action()
        .then(() => {
          toast(t(okKey));
          refresh();
        })
        .catch((err: unknown) => {
          const message = err instanceof ApiError ? err.message : String(err);
          toast(t("toast.fetchError", { message }), "error");
        });
    },
    [isAdmin, refresh, t, toast],
  );

  const counts = useMemo(() => {
    const list = players ?? [];
    return {
      total: list.length,
      running: list.filter((player) => player.status === "running").length,
      connected: list.filter((player) => player.connection === "connected").length,
      attention: list.filter(needsAttention).length,
    };
  }, [players]);

  const visible = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    const filtered = (players ?? []).filter(
      (player) =>
        matchesQuery(player, normalizedQuery) && matchesStatusFilter(player, statusFilter),
    );
    return sortPlayers(filtered, sort);
  }, [players, query, statusFilter, sort]);

  const filtersActive = query.trim() !== "" || statusFilter !== "all";
  const resetFilters = useCallback(() => {
    setQuery("");
    setStatusFilter("all");
  }, []);

  const applySort = useCallback((key: SortKey) => {
    setSort((current) =>
      current.key === key
        ? { key, dir: current.dir === "asc" ? "desc" : "asc" }
        : { key, dir: "asc" },
    );
  }, []);

  const confirmPending = () => {
    if (!isAdmin) {
      setPendingAction(null);
      return;
    }
    const pending = pendingAction;
    setPendingAction(null);
    if (pending === null) return;
    if (pending.kind === "stop") {
      doAction(() => api.stopPlayer(pending.player.id), "toast.stopped");
    } else {
      doAction(() => api.deletePlayer(pending.player.id), "toast.deleted");
    }
  };

  return (
    <main className="page page-list">
      <header className="page-titlebar">
        <div>
          <h1>{t("players.title")}</h1>
          <p>{t("players.subtitle")}</p>
        </div>
        <button
          type="button"
          className="btn btn-inverse"
          disabled={!isAdmin}
          onClick={() => {
            setShowCreate(true);
          }}
        >
          {t("players.create")}
        </button>
      </header>

      <section className="summary-strip" aria-label={t("players.summary")}>
        <SummaryCell
          label={t("players.summary.total")}
          value={counts.total}
          active={statusFilter === "all"}
          onSelect={() => {
            setStatusFilter("all");
          }}
        />
        <SummaryCell
          label={t("players.summary.running")}
          value={counts.running}
          active={statusFilter === "running"}
          onSelect={() => {
            setStatusFilter("running");
          }}
        />
        <SummaryCell
          label={t("players.summary.connected")}
          value={counts.connected}
          active={statusFilter === "connected"}
          onSelect={() => {
            setStatusFilter("connected");
          }}
        />
        <SummaryCell
          label={t("players.summary.attention")}
          value={counts.attention}
          active={statusFilter === "attention"}
          onSelect={() => {
            setStatusFilter("attention");
          }}
        />
      </section>

      <section className="filter-strip" aria-label={t("players.filter")}>
        <label className="filter-field filter-search">
          <span>{t("players.filter.search")}</span>
          <input
            type="search"
            value={query}
            placeholder={t("players.filter.searchHint")}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
          />
        </label>
        <label className="filter-field">
          <span>{t("players.filter.status")}</span>
          <select
            value={statusFilter}
            onChange={(event) => {
              setStatusFilter(event.target.value as StatusFilter);
            }}
          >
            <option value="all">{t("players.filter.status.all")}</option>
            <option value="connected">{t("players.summary.connected")}</option>
            <option value="attention">{t("players.summary.attention")}</option>
            {PLAYER_STATUSES.map((status) => (
              <option key={status} value={status}>
                {t(`players.status.${status}`)}
              </option>
            ))}
          </select>
        </label>
        <label className="filter-field">
          <span>{t("players.filter.sort")}</span>
          <select
            value={sort.key}
            onChange={(event) => {
              setSort({ key: event.target.value as SortKey, dir: sort.dir });
            }}
          >
            {COLUMNS.filter((column) => column.key !== null).map((column) => (
              <option key={column.labelKey} value={column.key ?? ""}>
                {t(column.labelKey)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn-small filter-dir"
          aria-label={t(sort.dir === "asc" ? "players.filter.sortAsc" : "players.filter.sortDesc")}
          onClick={() => {
            setSort((current) => ({
              key: current.key,
              dir: current.dir === "asc" ? "desc" : "asc",
            }));
          }}
        >
          {sort.dir === "asc" ? "▲" : "▼"}
        </button>
        <p className="filter-count">
          {t("players.filter.count", {
            shown: String(visible.length),
            total: String(counts.total),
          })}
        </p>
        {filtersActive ? (
          <button type="button" className="btn btn-small" onClick={resetFilters}>
            {t("players.filter.reset")}
          </button>
        ) : null}
      </section>

      <section className="data-sheet player-sheet" aria-label={t("players.title")}>
        {players === null ? (
          <p className="sheet-message">{t("common.loading")}</p>
        ) : players.length === 0 ? (
          <div className="sheet-empty">
            <p>{t("players.empty")}</p>
            <button
              type="button"
              className="btn btn-inverse"
              disabled={!isAdmin}
              onClick={() => {
                setShowCreate(true);
              }}
            >
              {t("players.create")}
            </button>
          </div>
        ) : visible.length === 0 ? (
          <div className="sheet-empty">
            <p>{t("players.filter.empty")}</p>
            <button type="button" className="btn" onClick={resetFilters}>
              {t("players.filter.reset")}
            </button>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="player-table">
              <thead>
                <tr>
                  {COLUMNS.map((column) => (
                    <HeadCell
                      key={column.labelKey}
                      column={column}
                      sort={sort}
                      onSort={applySort}
                    />
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map((player) => (
                  <PlayerRow
                    key={player.id}
                    player={player}
                    canWrite={isAdmin}
                    now={nowTs}
                    onOpen={() => {
                      onOpenPlayer(player);
                    }}
                    onStart={() => {
                      doAction(() => api.startPlayer(player.id), "toast.started");
                    }}
                    onStop={() => {
                      setPendingAction({ kind: "stop", player });
                    }}
                    onRestart={() => {
                      doAction(() => api.restartPlayer(player.id), "toast.restarted");
                    }}
                    onDelete={() => {
                      setPendingAction({ kind: "delete", player });
                    }}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {showCreate && isAdmin ? (
        <CreatePlayerModal
          onClose={() => {
            setShowCreate(false);
          }}
          onCreated={() => {
            setShowCreate(false);
            refresh();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={isAdmin && pendingAction !== null}
        title={
          pendingAction?.kind === "delete"
            ? t("players.confirmDeleteTitle")
            : t("players.confirmStopTitle")
        }
        message={
          pendingAction?.kind === "delete"
            ? t("players.confirmDelete", { name: pendingAction.player.name })
            : t("players.confirmStop", { name: pendingAction?.player.name ?? "" })
        }
        confirmLabel={
          pendingAction?.kind === "delete"
            ? t("players.action.delete")
            : t("players.action.stop")
        }
        destructive
        onConfirm={confirmPending}
        onCancel={() => {
          setPendingAction(null);
        }}
      />
    </main>
  );
}

function HeadCell({
  column,
  sort,
  onSort,
}: {
  column: { key: SortKey | null; labelKey: string };
  sort: SortState;
  onSort: (key: SortKey) => void;
}) {
  const { t } = useTranslation();
  const label = t(column.labelKey);
  const key = column.key;
  if (key === null) return <th>{label}</th>;
  const active = sort.key === key;
  return (
    <th aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button
        type="button"
        className="th-sort"
        aria-label={t("players.sortBy", { column: label })}
        onClick={() => {
          onSort(key);
        }}
      >
        <span className="th-sort-label">{label}</span>
        <span className="th-sort-mark" aria-hidden="true">
          {active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"}
        </span>
      </button>
    </th>
  );
}

function SummaryCell({
  label,
  value,
  active,
  onSelect,
}: {
  label: string;
  value: number;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className="summary-cell"
      data-active={active ? "true" : undefined}
      aria-pressed={active}
      onClick={onSelect}
    >
      <span>{label}</span>
      <strong>{value}</strong>
    </button>
  );
}

interface RowProps {
  player: PlayerSummary;
  canWrite: boolean;
  /** 由列表页统一驱动的当前时间，用于心跳相对时间按秒走动。 */
  now: number;
  onOpen: () => void;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onDelete: () => void;
}

function PlayerRow({
  player,
  canWrite,
  now,
  onOpen,
  onStart,
  onStop,
  onRestart,
  onDelete,
}: RowProps) {
  const { t } = useTranslation();
  const heartbeat =
    player.lastHeartbeatTs === undefined
      ? t("players.heartbeat.never")
      : t("players.heartbeat.ago", {
          s: Math.max(0, Math.round((now - player.lastHeartbeatTs) / 1000)),
        });
  const canStart =
    player.status === "stopped" ||
    player.status === "crashed" ||
    player.status === "quarantined";
  const canStop =
    player.status === "running" ||
    player.status === "starting" ||
    player.status === "restarting";
  const goal = player.currentGoal;

  return (
    <tr data-attention={needsAttention(player) ? "true" : undefined}>
      <td data-label={t("players.column.player")}>
        <button type="button" className="player-link" onClick={onOpen} title={player.id}>
          <strong>{player.name}</strong>
          <span>{player.id}</span>
        </button>
      </td>
      <td data-label={t("players.column.runtime")}>
        <div className="status-stack">
          <StatusBadge status={player.status} />
          <span>
            {player.connection === undefined
              ? t("common.none")
              : t(`detail.connection.${player.connection}`)}
          </span>
        </div>
      </td>
      <td data-label={t("players.column.vitals")}>
        <div className="vitals-cell">
          <StatBar label={t("players.health")} value={player.health} max={20} kind="health" />
          <StatBar label={t("players.food")} value={player.food} max={20} kind="food" />
        </div>
      </td>
      <td
        data-label={t("players.goal")}
        className="cell-ellipsis"
        title={goal !== undefined && goal !== "" ? goal : undefined}
      >
        {goal ?? t("common.none")}
      </td>
      <td data-label={t("players.costPerHour")} className="cell-mono">
        {player.costPerHourUsd === undefined
          ? t("common.none")
          : t("players.costValue", { usd: player.costPerHourUsd.toFixed(4) })}
      </td>
      <td
        data-label={t("players.heartbeat")}
        className="cell-mono"
        title={
          player.lastHeartbeatTs === undefined
            ? undefined
            : new Date(player.lastHeartbeatTs).toLocaleString()
        }
      >
        {heartbeat}
      </td>
      <td data-label={t("players.column.actions")}>
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-compact"
            disabled={!canWrite || !canStart}
            onClick={onStart}
          >
            {t("players.action.start")}
          </button>
          <button
            type="button"
            className="btn btn-compact"
            disabled={!canWrite || !canStop}
            onClick={onStop}
          >
            {t("players.action.stop")}
          </button>
          <button
            type="button"
            className="btn btn-compact"
            disabled={!canWrite || !canStop}
            onClick={onRestart}
          >
            {t("players.action.restart")}
          </button>
          <button
            type="button"
            className="btn btn-compact"
            disabled={!canWrite}
            onClick={onDelete}
          >
            {t("players.action.delete")}
          </button>
        </div>
      </td>
    </tr>
  );
}
