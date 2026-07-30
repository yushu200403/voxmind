/**
 * 应用外壳：固定顶栏 + 内部滚动工作区 + 简单视图路由 + 单例 WS 连接。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useEffect, useRef, useState } from "react";
import { defaultWsUrl, WsClient, type PlayerSummary, type WsStatus } from "./api";
import { TopBar } from "./views/TopBar";
import { ToastProvider } from "./views/Toast";
import { PlayerList } from "./views/PlayerList";
import { PlayerDetail } from "./views/PlayerDetail";
import { AuthProvider } from "./auth";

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
      <AuthProvider>
        <div className="app-shell">
          <TopBar wsStatus={wsStatus} />
          <div className="app-workspace">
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
          </div>
        </div>
      </AuthProvider>
    </ToastProvider>
  );
}
