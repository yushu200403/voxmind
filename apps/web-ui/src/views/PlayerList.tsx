/**
 * 玩家总览：权威列表轮询与实时 WS 状态合并，并提供创建、启停、重启和删除控制。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  api,
  ApiError,
  extractPlayerStatus,
  mergePlayerState,
  normalizeStateSummary,
  playerChannel,
  type PlayerSummary,
  type WsClient,
} from "../api";
import { ConfirmDialog } from "./ConfirmDialog";
import { CreatePlayerModal } from "./CreatePlayerModal";
import { useToast } from "./Toast";
import { StatBar, StatusBadge } from "./widgets";
import { useAuth } from "../auth";

interface Props {
  ws: WsClient;
  onOpenPlayer: (player: PlayerSummary) => void;
}

type PendingAction =
  | { kind: "stop"; player: PlayerSummary }
  | { kind: "delete"; player: PlayerSummary };

export function PlayerList({ ws, onOpenPlayer }: Props) {
  const { t } = useTranslation();
  const toast = useToast();
  const { isAdmin } = useAuth();
  const [players, setPlayers] = useState<PlayerSummary[] | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  useEffect(() => {
    if (isAdmin) return;
    setShowCreate(false);
    setPendingAction(null);
  }, [isAdmin]);

  const refresh = useCallback(() => {
    api
      .listPlayers()
      .then(setPlayers)
      .catch((err: unknown) => {
        const message = err instanceof ApiError ? err.message : String(err);
        toast(t("toast.fetchError", { message }), "error");
      });
  }, [t, toast]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 10_000);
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
      refresh();
    });
    return () => {
      off();
      ws.unsubscribe(channels);
    };
  }, [idsKey, ws, refresh]);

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
      attention: list.filter(
        (player) => player.status === "crashed" || player.status === "quarantined",
      ).length,
    };
  }, [players]);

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
        <SummaryCell label={t("players.summary.total")} value={counts.total} />
        <SummaryCell label={t("players.summary.running")} value={counts.running} />
        <SummaryCell label={t("players.summary.connected")} value={counts.connected} />
        <SummaryCell label={t("players.summary.attention")} value={counts.attention} />
      </section>

      <section className="data-sheet player-sheet" aria-label={t("players.title")}>
        {players === null ? (
          <p className="sheet-message">{t("common.loading")}</p>
        ) : players.length === 0 ? (
          <p className="sheet-message">{t("players.empty")}</p>
        ) : (
          <div className="table-scroll">
            <table className="player-table">
              <thead>
                <tr>
                  <th>{t("players.column.player")}</th>
                  <th>{t("players.column.runtime")}</th>
                  <th>{t("players.column.vitals")}</th>
                  <th>{t("players.goal")}</th>
                  <th>{t("players.costPerHour")}</th>
                  <th>{t("players.heartbeat")}</th>
                  <th>{t("players.column.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {players.map((player) => (
                  <PlayerRow
                    key={player.id}
                    player={player}
                    canWrite={isAdmin}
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

function SummaryCell({ label, value }: { label: string; value: number }) {
  return (
    <div className="summary-cell">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

interface RowProps {
  player: PlayerSummary;
  canWrite: boolean;
  onOpen: () => void;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onDelete: () => void;
}

function PlayerRow({
  player,
  canWrite,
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
          s: Math.max(0, Math.round((Date.now() - player.lastHeartbeatTs) / 1000)),
        });
  const canStart =
    player.status === "stopped" ||
    player.status === "crashed" ||
    player.status === "quarantined";
  const canStop =
    player.status === "running" ||
    player.status === "starting" ||
    player.status === "restarting";

  return (
    <tr>
      <td data-label={t("players.column.player")}>
        <button type="button" className="player-link" onClick={onOpen}>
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
      <td data-label={t("players.goal")} className="cell-ellipsis">
        {player.currentGoal ?? t("common.none")}
      </td>
      <td data-label={t("players.costPerHour")} className="cell-mono">
        {player.costPerHourUsd === undefined
          ? t("common.none")
          : t("players.costValue", { usd: player.costPerHourUsd.toFixed(4) })}
      </td>
      <td data-label={t("players.heartbeat")} className="cell-mono">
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
