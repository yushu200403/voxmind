/**
 * 玩家列表页头部装饰横幅的 React 薄封装（懒加载 chunk 入口，默认导出）。
 * 纯氛围不交互；WebGL 不可用时整体隐藏（CSS 渐变背景仍在，无白屏）。
 */
import { HeroScene } from "./hero-scene";
import { useThreeScene } from "./use-three-scene";

export default function HeroBanner3D() {
  const { hostRef, canvasRef, failed } = useThreeScene((canvas) => new HeroScene(canvas));
  return (
    <div ref={hostRef} className="hero3d" aria-hidden="true">
      {failed ? null : <canvas ref={canvasRef} className="scene3d-canvas" />}
    </div>
  );
}
