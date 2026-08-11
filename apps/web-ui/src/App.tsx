/**
 * 应用外壳：固定顶栏 + 内部滚动工作区 + hash 路由 + 单例 WS 连接。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { useEffect, useRef, useState } from "react";
import { defaultWsUrl, WsClient, type PlayerSummary, type WsStatus } from "./api";
import { TopBar } from "./views/TopBar";
import { ToastProvider } from "./views/Toast";
import { PlayerList } from "./views/PlayerList";
import { PlayerDetail } from "./views/PlayerDetail";
import { AuthProvider } from "./auth";
import { useHashRoute } from "./router";

export function App() {
  const wsRef = useRef<WsClient | null>(null);
  wsRef.current ??= new WsClient(defaultWsUrl());
  const ws = wsRef.current;

  const [wsStatus, setWsStatus] = useState<WsStatus>("closed");
  const { route, navigate, back } = useHashRoute();
  // 列表 → 详情跳转时带入的快照，仅用于详情页首屏即时渲染；
  // 直接用 URL 深链进入时为 null，由详情页自行拉取。
  const handoffRef = useRef<PlayerSummary | null>(null);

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
                  handoffRef.current = p;
                  navigate({ view: "detail", playerId: p.id });
                }}
              />
            ) : (
              <PlayerDetail
                key={route.playerId}
                ws={ws}
                playerId={route.playerId}
                initial={
                  handoffRef.current?.id === route.playerId ? handoffRef.current : null
                }
                onBack={back}
              />
            )}
          </div>
        </div>
      </AuthProvider>
    </ToastProvider>
  );
}
