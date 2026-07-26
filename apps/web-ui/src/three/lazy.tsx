/**
 * 3D 模块懒加载入口：现有页面只 import 本文件（不含 three 静态依赖），
 * three 及全部场景代码经 dynamic import() 分包，首屏 chunk 不受影响。
 * 自带错误边界：chunk 加载失败或场景抛错 → 渲染占位/空，绝不白屏。
 */
import { Component, lazy, Suspense, type ReactNode } from "react";
import type { PlayerStats, PlayerSummary } from "../api";

const PlayerScene3DLazy = lazy(() => import("./PlayerScene3D"));
const HeroBanner3DLazy = lazy(() => import("./HeroBanner3D"));

interface BoundaryProps {
  placeholder: ReactNode;
  children: ReactNode;
}

class SceneBoundary extends Component<BoundaryProps, { failed: boolean }> {
  override state: { failed: boolean } = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.placeholder : this.props.children;
  }
}

export interface PlayerScene3DCardProps {
  playerId: string;
  player: PlayerSummary | null;
  stats: PlayerStats | null;
}

/** 玩家详情页顶部通栏 3D 卡片（加载期间以同高占位避免布局跳动）。 */
export function PlayerScene3DCard(props: PlayerScene3DCardProps) {
  return (
    <SceneBoundary placeholder={null}>
      <Suspense fallback={<section className="card scene3d-card" aria-hidden="true" />}>
        <PlayerScene3DLazy {...props} />
      </Suspense>
    </SceneBoundary>
  );
}

/** 玩家列表页头部装饰横幅。 */
export function HeroBanner() {
  return (
    <SceneBoundary placeholder={null}>
      <Suspense fallback={<div className="hero3d" aria-hidden="true" />}>
        <HeroBanner3DLazy />
      </Suspense>
    </SceneBoundary>
  );
}
