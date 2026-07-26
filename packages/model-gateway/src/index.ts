/**
 * @voxmind/model-gateway —— 唯一出口。
 * 四协议适配器 + 路由 + 治理管线 + 结构化输出 + 假 Provider + 计量。
 * @doc docs/08-model-layer.md
 */
export * from "./contracts";
export { createModelGateway, type ModelGatewayHandle } from "./gateway";
export {
  createFakeProvider,
  type FakeCall,
  type FakeProviderHandle,
  type FakeProviderScript,
} from "./fake-provider";
export { createMeter } from "./meter";
export { createGovernance, type BreakerState, type IGovernance } from "./governance";
