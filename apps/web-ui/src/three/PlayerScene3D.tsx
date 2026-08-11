/**
 * 玩家详情页局部态势的 React 包装：Three.js 只绘制真实观测坐标，
 * HTML 数据栏负责说明观测范围、新鲜度和实体含义。
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { EntityCategory, NearbyEntityView, PlayerSummary } from "../api";
import { useTheme } from "../theme";
import { PlayerScene, WORLD_VIEW_STALE_MS } from "./player-scene";
import { useThreeScene } from "./use-three-scene";

export interface PlayerScene3DProps {
  playerId: string;
  player: PlayerSummary | null;
  /** 面板标题栏右侧操作区（详情页放大/还原按钮）。 */
  headerAction?: ReactNode;
}

const ENTITY_CATEGORIES: readonly EntityCategory[] = [
  "hostile",
  "player",
  "neutral",
  "passive",
  "other",
  "unknown",
];
const EMPTY_ENTITIES: readonly NearbyEntityView[] = [];

export default function PlayerScene3D({ playerId, player, headerAction }: PlayerScene3DProps) {
  const { t, i18n } = useTranslation();
  const { resolved } = useTheme();
  const { hostRef, canvasRef, scene, failed } = useThreeScene(
    (canvas) => new PlayerScene(canvas, resolved),
  );

  useEffect(() => {
    scene?.setTheme(resolved);
  }, [scene, resolved]);

  const observedAt = player?.worldView?.observedAt;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (observedAt === undefined || player?.connection !== "connected") return;
    const current = Date.now();
    setNow(current);
    const remaining = observedAt + WORLD_VIEW_STALE_MS - current;
    const timer = window.setTimeout(
      () => {
        setNow(Date.now());
      },
      Math.max(0, remaining) + 50,
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [observedAt, player?.connection]);

  const hasObservation = player?.position !== undefined && observedAt !== undefined;
  const observationLive =
    hasObservation &&
    player?.connection === "connected" &&
    now - observedAt <= WORLD_VIEW_STALE_MS;

  useEffect(() => {
    if (scene === null) return;
    scene.update({
      playerId,
      observationLive,
      position: player?.position ?? null,
      dimension: player?.dimension ?? null,
      worldView: player?.worldView ?? null,
    });
  }, [scene, playerId, observationLive, player]);

  const entities = player?.worldView?.nearbyEntities ?? EMPTY_ENTITIES;
  const counts = useMemo(
    () =>
      ENTITY_CATEGORIES.map((category) => ({
        category,
        count: entities.filter((entity) => entity.category === category).length,
      })).filter((item) => item.count > 0),
    [entities],
  );
  const observationStale =
    hasObservation && player?.connection === "connected" && !observationLive;
  const observationLabel = observationLive
    ? t("three.observed")
    : observationStale
      ? t("three.stale")
      : hasObservation
      ? t("three.frozen")
      : t("three.waiting");
  const environment = player?.worldView?.env;

  if (failed) {
    return (
      <section className="scene-panel scene3d-fallback">
        <header className="panel-titlebar">
          <div>
            <h2>{t("three.title")}</h2>
          </div>
          {headerAction !== undefined ? (
            <div className="panel-actions">{headerAction}</div>
          ) : null}
        </header>
        <p className="sheet-message">{t("three.unavailable")}</p>
      </section>
    );
  }

  return (
    <section className="scene-panel" aria-label={t("three.title")} data-player-id={playerId}>
      <header className="panel-titlebar">
        <div>
          <h2>{t("three.title")}</h2>
          <span>{t("three.scope")}</span>
        </div>
        <div className="panel-actions">
          <span className={`observation-state${observationLive ? " is-live" : ""}`}>
            {observationLabel}
          </span>
          {headerAction}
        </div>
      </header>
      <div className="scene3d-layout">
        <div ref={hostRef} className="scene3d-host">
          <canvas ref={canvasRef} className="scene3d-canvas" />
          {!hasObservation ? (
            <div className="scene3d-empty">
              <strong>{t("three.noObservation")}</strong>
              <span>{t("three.noObservationHint")}</span>
            </div>
          ) : null}
          <div className="scene-axis-labels" aria-hidden="true">
            <span className="axis-x">X</span>
            <span className="axis-z">Z</span>
          </div>
        </div>
        <aside className="scene-readout">
          <dl className="readout-grid">
            <div>
              <dt>{t("three.observedAt")}</dt>
              <dd>
                {observedAt === undefined
                  ? t("common.none")
                  : new Date(observedAt).toLocaleTimeString(i18n.language)}
              </dd>
            </div>
            <div>
              <dt>{t("detail.position")}</dt>
              <dd>
                {player?.position === undefined
                  ? t("common.none")
                  : `${player.position.x.toFixed(1)}, ${player.position.y.toFixed(1)}, ${player.position.z.toFixed(1)}`
                }
              </dd>
            </div>
            <div>
              <dt>{t("detail.dimension")}</dt>
              <dd>{player?.dimension ?? t("common.none")}</dd>
            </div>
            <div>
              <dt>{t("three.environment")}</dt>
              <dd>
                {environment === undefined
                  ? t("common.none")
                  : t("three.environmentValue", {
                      phase: t(`three.phase.${environment.phase}`),
                      weather: t(`three.weather.${environment.weather}`),
                    })}
              </dd>
            </div>
          </dl>

          <div className="entity-summary">
            <h3>{t("three.entities", { count: entities.length })}</h3>
            {counts.length === 0 ? (
              <p>{t("three.entitiesEmpty")}</p>
            ) : (
              <ul className="entity-legend">
                {counts.map(({ category, count }) => (
                  <li key={category}>
                    <span className={`entity-symbol entity-${category}`} aria-hidden="true" />
                    <span>{t(`three.category.${category}`)}</span>
                    <strong>{count}</strong>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {entities.length > 0 ? (
            <ol className="nearest-entities" aria-label={t("three.nearestEntities")}>
              {entities.slice(0, 8).map((entity) => (
                <li key={entity.id}>
                  <span>{entity.username ?? entity.kind}</span>
                  <span>{t("three.distance", { distance: entity.distance.toFixed(1) })}</span>
                </li>
              ))}
            </ol>
          ) : null}
        </aside>
      </div>
      <footer className="scene-note">{t("three.disclaimer")}</footer>
    </section>
  );
}
