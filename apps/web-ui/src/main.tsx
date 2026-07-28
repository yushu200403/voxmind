/**
 * Web UI 入口：React SPA。
 * 视图包含玩家表格、创建与运行控制、玩家局部态势、实时状态、
 * 决策追踪、累计统计和指令下发，并支持中英文与亮暗主题。
 * 只访问 /api/v1 与 WS，不 import 后端模块（docs/11.1）。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./i18n";
import "./styles/index.css";
import { App } from "./App";
import { ThemeProvider } from "./theme";

const rootEl = document.getElementById("root");
if (rootEl === null) {
  throw new Error("未找到 #root 根节点");
}
createRoot(rootEl).render(
  <StrictMode>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </StrictMode>,
);
