/**
 * React ↔ three 生命周期薄封装：three 对象一律走 ref（不进 React state），
 * 仅场景句柄经 state 暴露供数据推送 effect 使用。
 * 性能红线落实处：document.hidden / IntersectionObserver 离屏 → 暂停 rAF；
 * ResizeObserver 经 rAF 节流；卸载时 dispose（含 WebGL context 释放）。
 * WebGL 创建失败（构造抛错）→ failed=true，由调用方优雅降级。
 */
import { useEffect, useRef, useState, type RefObject } from "react";

/** 场景实现需要满足的最小生命周期契约。 */
export interface ManagedScene {
  start(): void;
  stop(): void;
  resize(width: number, height: number): void;
  dispose(): void;
}

export interface ThreeSceneHandle<T extends ManagedScene> {
  hostRef: RefObject<HTMLDivElement | null>;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  scene: T | null;
  failed: boolean;
}

export function useThreeScene<T extends ManagedScene>(
  create: (canvas: HTMLCanvasElement) => T,
): ThreeSceneHandle<T> {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const createRef = useRef(create);
  createRef.current = create;
  const [scene, setScene] = useState<T | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (host === null || canvas === null) return;

    let managed: T;
    try {
      managed = createRef.current(canvas);
    } catch {
      setFailed(true); // WebGL 不可用：降级为静态面板
      return;
    }
    setScene(managed);

    let disposed = false;
    let inView = false;

    const applyRunning = (): void => {
      if (disposed) return;
      if (inView && !document.hidden) managed.start();
      else managed.stop();
    };

    const io = new IntersectionObserver((entries) => {
      inView = entries.some((e) => e.isIntersecting);
      applyRunning();
    });
    io.observe(host);

    const onVisibility = (): void => {
      applyRunning();
    };
    document.addEventListener("visibilitychange", onVisibility);

    // resize 经 rAF 节流：一帧内多次触发只应用一次
    let resizeRaf = 0;
    const applyResize = (): void => {
      resizeRaf = 0;
      if (disposed) return;
      const rect = host.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) managed.resize(rect.width, rect.height);
    };
    const ro = new ResizeObserver(() => {
      if (resizeRaf === 0) resizeRaf = requestAnimationFrame(applyResize);
    });
    ro.observe(host);
    applyResize();

    return () => {
      disposed = true;
      io.disconnect();
      ro.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      if (resizeRaf !== 0) cancelAnimationFrame(resizeRaf);
      setScene(null);
      managed.stop();
      managed.dispose();
    };
    // createRef 是稳定 ref；本 effect 只在挂载/卸载时执行
  }, []);

  return { hostRef, canvasRef, scene, failed };
}
