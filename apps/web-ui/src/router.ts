/**
 * 轻量 hash 路由：#/ → 玩家列表，#/players/<id> → 玩家详情。
 *
 * 用 hash 而非 History API：control-plane 不托管前端静态资源（无 SPA fallback 保证），
 * hash 路由在任何静态部署下刷新与深链都一定可用。
 * 不引入 router 库，保持 web-ui 的零运行时依赖取向（docs/16.1）。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useCallback, useEffect, useState } from "react";

export type Route = { view: "list" } | { view: "detail"; playerId: string };

/** 解析 location.hash；无法识别的形状统一回落到列表页。 */
export function parseHash(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const path = raw.startsWith("/") ? raw.slice(1) : raw;
  const slash = path.indexOf("/");
  if (slash < 0) return { view: "list" };
  if (path.slice(0, slash) !== "players") return { view: "list" };
  const rest = path.slice(slash + 1);
  if (rest === "") return { view: "list" };
  let playerId: string;
  try {
    playerId = decodeURIComponent(rest);
  } catch {
    playerId = rest;
  }
  return playerId === "" ? { view: "list" } : { view: "detail", playerId };
}

export function routeToHash(route: Route): string {
  return route.view === "detail" ? `#/players/${encodeURIComponent(route.playerId)}` : "#/";
}

export interface Navigate {
  /** 压入历史条目（列表 → 详情）。 */
  (route: Route): void;
}

/**
 * 当前路由 + 导航函数。
 * navigate 压栈（浏览器后退可回到上一视图）；back 用 replace 覆盖当前条目，
 * 避免「列表 → 详情 → 返回」后按后退键又跳回详情的怪异体验。
 */
export function useHashRoute(): { route: Route; navigate: Navigate; back: () => void } {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));

  useEffect(() => {
    const onHashChange = () => {
      setRoute(parseHash(window.location.hash));
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("hashchange", onHashChange);
    };
  }, []);

  const navigate = useCallback<Navigate>((next) => {
    const hash = routeToHash(next);
    if (window.location.hash === hash) {
      setRoute(next);
      return;
    }
    window.location.hash = hash; // 触发 hashchange → setRoute
  }, []);

  const back = useCallback(() => {
    const hash = routeToHash({ view: "list" });
    // replaceState 不触发 hashchange，需要手动同步状态
    window.history.replaceState(window.history.state, "", hash);
    setRoute({ view: "list" });
  }, []);

  return { route, navigate, back };
}
