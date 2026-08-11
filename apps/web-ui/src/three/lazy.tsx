/**
 * 3D 模块懒加载入口：现有页面只 import 本文件（不含 three 静态依赖），
 * three 及全部场景代码经 dynamic import() 分包，首屏 chunk 不受影响。
 * 自带错误边界：chunk 加载失败或场景抛错 → 渲染占位/空，绝不白屏。
 */
import { Component, lazy, Suspense, type ReactNode } from "react";
import type { PlayerSummary } from "../api";

const PlayerScene3DLazy = lazy(() => import("./PlayerScene3D"));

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
  /** 面板标题栏右侧操作区（详情页放大/还原按钮）。 */
  headerAction?: ReactNode;
}

/** 玩家详情页局部态势（加载期间以同高占位避免布局跳动）。 */
export function PlayerScene3DCard(props: PlayerScene3DCardProps) {
  return (
    <SceneBoundary placeholder={null}>
      <Suspense fallback={<section className="scene-panel scene3d-loading" aria-hidden="true" />}>
        <PlayerScene3DLazy {...props} />
      </Suspense>
    </SceneBoundary>
  );
}
