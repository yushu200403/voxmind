/**
 * 玩家列表页：卡片（状态徽章/生命饥饿条/目标/成本/心跳）+ 创建/启停/重启/删除。
 * 数据源：GET /players 轮询 10s + WS state/events 频道实时合并（docs/11.4 Dashboard）。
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
import { useToast } from "./Toast";
import { CreatePlayerModal } from "./CreatePlayerModal";
import { StatBar, StatusBadge } from "./widgets";
import { HeroBanner } from "../three/lazy";

interface Props {
  ws: WsClient;
  onOpenPlayer: (player: PlayerSummary) => void;
}

export function PlayerList({ ws, onOpenPlayer }: Props) {
  const { t } = useTranslation();
  const toast = useToast();
  const [players, setPlayers] = useState<PlayerSummary[] | null>(null);
  const [showCreate, setShowCreate] = useState(false);

  const refresh = useCallback(() => {
    api
      .listPlayers()
      .then((list) => {
        setPlayers(list);
      })
      .catch((err: unknown) => {
        const message = err instanceof ApiError ? err.message : String(err);
        toast(t("toast.fetchError", { message }), "error");
      });
  }, [t, toast]);

  // 轮询 10s
  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 10_000);
    return () => {
      window.clearInterval(timer);
    };
  }, [refresh]);

  // WS 实时刷新：state 频道合并快照，events 频道更新状态并拉权威列表
  const idsKey = useMemo(() => (players ?? []).map((p) => p.id).sort().join(","), [players]);
  useEffect(() => {
    if (idsKey === "") return;
    const channels = idsKey
      .split(",")
      .flatMap((id) => [playerChannel(id, "state"), playerChannel(id, "events")]);
    ws.subscribe(channels);
    const off = ws.onEvent((ev) => {
      const m = /^player:(.+):(state|events)$/.exec(ev.channel);
      const id = m?.[1];
      const kind = m?.[2];
      if (id === undefined || kind === undefined) return;
      if (ev.kind === "resync") {
        refresh();
        return;
      }
      if (kind === "state") {
        const snap = normalizeStateSummary(ev.payload);
        if (snap !== null) {
          setPlayers((cur) =>
            cur === null ? cur : cur.map((p) => (p.id === id ? mergePlayerState(p, snap) : p)),
          );
        }
      } else {
        const status = extractPlayerStatus(ev.payload);
        if (status !== null) {
          setPlayers((cur) =>
            cur === null ? cur : cur.map((p) => (p.id === id ? { ...p, status } : p)),
          );
        }
        refresh();
      }
    });
    return () => {
      off();
      ws.unsubscribe(channels);
    };
  }, [idsKey, ws, refresh]);

  const doAction = useCallback(
    (action: () => Promise<unknown>, okKey: string) => {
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
    [refresh, t, toast],
  );

  return (
    <main className="page">
      <HeroBanner />
      <div className="page-head">
        <h1>{t("players.title")}</h1>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            setShowCreate(true);
          }}
        >
          {t("players.create")}
        </button>
      </div>

      {players === null ? (
        <p className="muted">{t("common.loading")}</p>
      ) : players.length === 0 ? (
        <p className="muted">{t("players.empty")}</p>
      ) : (
        <div className="card-grid">
          {players.map((p) => (
            <PlayerCard
              key={p.id}
              player={p}
              onOpen={() => {
                onOpenPlayer(p);
              }}
              onStart={() => {
                doAction(() => api.startPlayer(p.id), "toast.started");
              }}
              onStop={() => {
                if (window.confirm(t("players.confirmStop", { name: p.name }))) {
                  doAction(() => api.stopPlayer(p.id), "toast.stopped");
                }
              }}
              onRestart={() => {
                doAction(() => api.restartPlayer(p.id), "toast.restarted");
              }}
              onDelete={() => {
                if (window.confirm(t("players.confirmDelete", { name: p.name }))) {
                  doAction(() => api.deletePlayer(p.id), "toast.deleted");
                }
              }}
            />
          ))}
        </div>
      )}

      {showCreate ? (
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
    </main>
  );
}

interface CardProps {
  player: PlayerSummary;
  onOpen: () => void;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  onDelete: () => void;
}

function PlayerCard({ player: p, onOpen, onStart, onStop, onRestart, onDelete }: CardProps) {
  const { t } = useTranslation();
  const heartbeat =
    p.lastHeartbeatTs === undefined
      ? t("players.heartbeat.never")
      : t("players.heartbeat.ago", {
          s: Math.max(0, Math.round((Date.now() - p.lastHeartbeatTs) / 1000)),
        });
  return (
    <section className="card player-card">
      <button type="button" className="card-main" onClick={onOpen}>
        <div className="card-title-row">
          <span className="player-name">{p.name}</span>
          <StatusBadge status={p.status} />
        </div>
        <StatBar label={t("players.health")} value={p.health} max={20} kind="health" />
        <StatBar label={t("players.food")} value={p.food} max={20} kind="food" />
        <dl className="card-meta">
          <div>
            <dt>{t("players.goal")}</dt>
            <dd>{p.currentGoal ?? t("common.none")}</dd>
          </div>
          <div>
            <dt>{t("players.costPerHour")}</dt>
            <dd>
              {p.costPerHourUsd === undefined
                ? t("common.none")
                : t("players.costValue", { usd: p.costPerHourUsd.toFixed(4) })}
            </dd>
          </div>
          <div>
            <dt>{t("players.heartbeat")}</dt>
            <dd>{heartbeat}</dd>
          </div>
        </dl>
      </button>
      <div className="card-actions">
        <button type="button" className="btn btn-small" onClick={onStart}>
          {t("players.action.start")}
        </button>
        <button type="button" className="btn btn-small" onClick={onStop}>
          {t("players.action.stop")}
        </button>
        <button type="button" className="btn btn-small" onClick={onRestart}>
          {t("players.action.restart")}
        </button>
        <button type="button" className="btn btn-small btn-danger" onClick={onDelete}>
          {t("players.action.delete")}
        </button>
      </div>
    </section>
  );
}
