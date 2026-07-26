/**
 * 玩家详情页 3D 场景的 React 薄封装（懒加载 chunk 入口，默认导出）。
 * three 对象全部走 ref/场景类内部；React 只负责：把 WS state/stats 推进场景、
 * 死亡暗角/断线去饱和这两个 CSS 层特效、WebGL 不可用时的优雅降级。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PlayerStats, PlayerSummary } from "../api";
import { PlayerScene } from "./player-scene";
import { useThreeScene } from "./use-three-scene";

export interface PlayerScene3DProps {
  playerId: string;
  player: PlayerSummary | null;
  stats: PlayerStats | null;
}

export default function PlayerScene3D({ playerId, player, stats }: PlayerScene3DProps) {
  const { t } = useTranslation();
  const [deathFlash, setDeathFlash] = useState(false);
  const flashTimer = useRef(0);

  const { hostRef, canvasRef, scene, failed } = useThreeScene(
    (canvas) =>
      new PlayerScene(canvas, playerId, {
        onDeath: () => {
          setDeathFlash(false);
          window.clearTimeout(flashTimer.current);
          // 下一帧重挂 class，保证连续死亡也能重放动画
          requestAnimationFrame(() => {
            setDeathFlash(true);
          });
          flashTimer.current = window.setTimeout(() => {
            setDeathFlash(false);
          }, 900);
        },
      }),
  );

  useEffect(
    () => () => {
      window.clearTimeout(flashTimer.current);
    },
    [],
  );

  // WS 数据推送：player/stats 引用变化即差分更新场景
  useEffect(() => {
    if (scene === null) return;
    scene.update({
      position: player?.position ?? null,
      yaw: player?.yaw ?? null,
      health: player?.health ?? null,
      food: player?.food ?? null,
      dimension: player?.dimension ?? null,
      deaths: stats?.deaths ?? null,
      advancements: stats?.advancements.length ?? null,
    });
  }, [scene, player, stats]);

  if (failed) {
    return (
      <section className="card scene3d-card scene3d-fallback">
        <p className="muted">{t("three.unavailable")}</p>
      </section>
    );
  }

  // 世界连接断开 → 去饱和 + 雪花噪点（CSS 层，重连自动恢复）
  const degraded = player === null || player.connection !== "connected";

  return (
    <section
      className={`card scene3d-card${degraded ? " scene3d-degraded" : ""}`}
      aria-label={t("three.title")}
    >
      <div ref={hostRef} className="scene3d-host">
        <canvas ref={canvasRef} className="scene3d-canvas" />
        <span className="scene3d-label">{t("three.title")}</span>
        <div className="scene3d-noise" aria-hidden="true" />
        {deathFlash ? <div className="scene3d-vignette" aria-hidden="true" /> : null}
      </div>
    </section>
  );
}
