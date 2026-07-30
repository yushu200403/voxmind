/**
 * @voxmind/control-plane —— 唯一出口。
 * @doc docs/11-web-ui-api.md
 */
export { createControlPlane, type ControlPlaneHandle } from "./server";
export {
  createCostMeterSink,
  createOrchestrator,
  type Orchestrator,
  type OrchestratorDeps,
  type PlayerRuntimeInfo,
} from "./orchestrator";
export { createWsHub, type WsHub, type WsSocketLike } from "./ws";
export { sanitizeConfig } from "./routes/config";
export {
  createWebAuth,
  createWebAuthConfig,
  loadWebAuthConfig,
  WebAuthConfigError,
  type WebAuthHandle,
  type WebAuthSessionView,
} from "./web-auth";
export type { ControlFs, ControlPlaneDeps, HostLink, WebAuthConfig } from "./shared";
