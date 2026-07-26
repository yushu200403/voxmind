/**
 * 应用外壳：顶栏 + 简单视图路由（列表/详情，useState 条件渲染）+ 单例 WS 连接。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useEffect, useRef, useState } from "react";
import { defaultWsUrl, WsClient, type PlayerSummary, type WsStatus } from "./api";
import { TopBar } from "./views/TopBar";
import { ToastProvider } from "./views/Toast";
import { PlayerList } from "./views/PlayerList";
import { PlayerDetail } from "./views/PlayerDetail";

type Route = { view: "list" } | { view: "detail"; playerId: string; initial: PlayerSummary | null };

export function App() {
  const wsRef = useRef<WsClient | null>(null);
  wsRef.current ??= new WsClient(defaultWsUrl());
  const ws = wsRef.current;

  const [wsStatus, setWsStatus] = useState<WsStatus>("closed");
  const [route, setRoute] = useState<Route>({ view: "list" });

  useEffect(() => {
    ws.connect();
    const off = ws.onStatus(setWsStatus);
    return () => {
      off();
      ws.close();
    };
  }, [ws]);

  return (
    <ToastProvider>
      <TopBar wsStatus={wsStatus} />
      {route.view === "list" ? (
        <PlayerList
          ws={ws}
          onOpenPlayer={(p) => {
            setRoute({ view: "detail", playerId: p.id, initial: p });
          }}
        />
      ) : (
        <PlayerDetail
          ws={ws}
          playerId={route.playerId}
          initial={route.initial}
          onBack={() => {
            setRoute({ view: "list" });
          }}
        />
      )}
    </ToastProvider>
  );
}
