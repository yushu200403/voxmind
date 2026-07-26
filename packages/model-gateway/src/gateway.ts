/**
 * 占位实现文件：Wave B 在此实现。契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - createModelGateway({config, clock, rng, logger, meterSink?, fetchImpl?, extraProviders?})：
 *    从 AppConfig.model 构建端点 Provider（apiKeyEnv → process.env 读密钥，只在本包）；
 *  - 治理管线（8.6）：budget → withTimeout → withRetry(退避+抖动) → 熔断(按 endpoint) →
 *    并发闸 → adapter.chat → 归一化 → 计量 → schema 校验；
 *  - fallback 链：主路由错误（可重试类耗尽/熔断打开）→ 依次尝试 fallbacks；
 *  - 四适配器分文件实现（openai-chat.ts / openai-responses.ts / anthropic.ts / gemini.ts），
 *    用内置 fetch；流式暂缓（M1 不需要，接口预留）；
 *  - chatStructured：优先 provider jsonMode，否则强制单工具 emit(参数=schema)；校验失败带
 *    错误信息回灌重试（默认 2 次）；
 *  - 成本：usage × config.model.prices[model]；无单价 → usd 省略（不猜）。
 *  - extraProviders 允许测试注入假 Provider（endpointId → IModelProvider）。
 */
import type { Clock, ILogger, Rng } from "@voxmind/core";
import type { IConfigStore } from "@voxmind/config";
import type { GovernanceOpts, IModelMeter, IModelProvider, IModelRouter, MeterRecord } from "./contracts";

export interface ModelGatewayHandle {
  router: IModelRouter;
  meter: IModelMeter;
}

export function createModelGateway(_deps: {
  config: IConfigStore;
  clock: Clock;
  rng: Rng;
  logger: ILogger;
  meterSink?: (r: MeterRecord) => void;
  fetchImpl?: typeof fetch;
  extraProviders?: Record<string, IModelProvider>;
  governance?: GovernanceOpts;
}): ModelGatewayHandle {
  throw new Error("not implemented: Wave B model-gateway");
}
