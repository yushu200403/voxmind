/**
 * Web UI 入口（Wave E 实现）：React SPA。
 * M1 视图：玩家列表卡片（状态/目标/健康/成本）、创建玩家表单、启停控制、
 * 玩家详情（实时状态 WS）、决策追踪列表（摘要+折叠详情，200 条）、指令下发、i18n 切换（zh-CN/en）。
 * 只访问 /api/v1 与 WS，不 import 后端模块（docs/11.1）。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./i18n";
import "./styles.css";
import { App } from "./App";

const rootEl = document.getElementById("root");
if (rootEl === null) {
  throw new Error("missing #root element");
}
createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
