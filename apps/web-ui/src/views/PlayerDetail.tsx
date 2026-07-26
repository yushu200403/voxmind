/**
 * 玩家详情页：实时状态面板（WS state 频道）+ 决策追踪列表（GET traces + WS 增量，
 * 默认摘要、点开 <details> 看完整 JSON）+ 指令/聊天输入 + 返回。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import {
  api,
  ApiError,
  extractPlayerStatus,
  mergePlayerState,
  normalizeStateSummary,
  normalizeTrace,
  playerChannel,
  type PlayerSummary,
  type TraceItem,
  type WsClient,
} from "../api";
import { useToast } from "./Toast";
import { StatBar, StatusBadge } from "./widgets";

const MAX_TRACES = 200;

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

  useEffect(() => {
    refreshPlayer();
    refreshTraces();
  }, [refreshPlayer, refreshTraces]);

  // WS：state 快照合并、traces 增量、events 状态变化
  useEffect(() => {
    const channels = [
      playerChannel(playerId, "state"),
      playerChannel(playerId, "traces"),
      playerChannel(playerId, "events"),
    ];
    ws.subscribe(channels);
    const off = ws.onEvent((ev) => {
      if (!channels.includes(ev.channel)) return;
      if (ev.kind === "resync") {
        if (ev.channel.endsWith(":traces")) refreshTraces();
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
  }, [playerId, ws, refreshPlayer, refreshTraces]);

  return (
    <main className="page">
      <div className="page-head">
        <button type="button" className="btn" onClick={onBack}>
          ← {t("common.back")}
        </button>
        <h1>{player?.name ?? playerId}</h1>
        {player !== null ? <StatusBadge status={player.status} /> : null}
      </div>

      <div className="detail-grid">
        <section className="card state-panel">
          <h2>{t("detail.stateTitle")}</h2>
          {player === null ? (
            <p className="muted">{t("common.loading")}</p>
          ) : (
            <>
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
                  <dd>
                    {player.position !== undefined
                      ? `${String(Math.round(player.position.x))}, ${String(
                          Math.round(player.position.y),
                        )}, ${String(Math.round(player.position.z))}`
                      : t("common.none")}
                  </dd>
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
            </>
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

        <section className="card traces-panel">
          <h2>{t("detail.tracesTitle")}</h2>
          {traces.length === 0 ? (
            <p className="muted">{t("detail.tracesEmpty")}</p>
          ) : (
            <ol className="trace-list">
              {traces.map((tr) => (
                <TraceRow key={tr.id} trace={tr} />
              ))}
            </ol>
          )}
        </section>
      </div>
    </main>
  );
}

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

function TraceRow({ trace }: { trace: TraceItem }) {
  const { t } = useTranslation();
  const time = trace.ts > 0 ? new Date(trace.ts).toLocaleTimeString() : "—";
  return (
    <li className="trace-row">
      <details>
        <summary>
          <span className="trace-time">{time}</span>
          <span className="trace-field">
            <em>{t("detail.trace.trigger")}</em>
            {summaryText(trace.summary, ["trigger", "reason", "event", "kind"])}
          </span>
          <span className="trace-field">
            <em>{t("detail.trace.decision")}</em>
            {summaryText(trace.summary, ["decision", "reasoningDigest", "digest", "summary"])}
          </span>
          <span className="trace-field">
            <em>{t("detail.trace.next")}</em>
            {summaryText(trace.summary, ["nextAction", "action", "skill"])}
          </span>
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
