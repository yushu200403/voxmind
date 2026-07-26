/**
 * @voxmind/model-gateway —— 唯一出口。
 * 实现由 Wave B 补齐：createModelGateway / createFakeProvider / 四协议适配器。
 * @doc docs/08-model-layer.md
 */
export * from "./contracts";
export { createModelGateway } from "./gateway";
export { createFakeProvider, type FakeProviderScript } from "./fake-provider";
