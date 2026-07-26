/**
 * Model Gateway 组装（8.3.1）：从 AppConfig.model 构建端点 Provider（apiKeyEnv →
 * process.env 读密钥，只在本包），治理管线 + 路由 + 计量 + 结构化输出。
 * 路由热更：router.updateRoutes（控制面 PATCH /routes）与 config.subscribe 双通道生效。
 * @doc docs/08-model-layer.md
 */
import type { Clock, ILogger, Result, Rng, Sleeper } from "@voxmind/core";
import { err, ok } from "@voxmind/core";
import type { IConfigStore, ModelAdapterId } from "@voxmind/config";
import type {
  GovernanceOpts,
  IModelMeter,
  IModelProvider,
  IModelRouter,
  MeterRecord,
  ModelError,
} from "./contracts";
import { createOpenAiChatAdapter } from "./adapters/openai-chat";
import { createOpenAiResponsesAdapter } from "./adapters/openai-responses";
import { createAnthropicAdapter } from "./adapters/anthropic";
import { createGeminiAdapter } from "./adapters/gemini";
import { createGovernance } from "./governance";
import { createMeter } from "./meter";
import { createRouter } from "./router";

export interface ModelGatewayHandle {
  router: IModelRouter;
  meter: IModelMeter;
}

export function createModelGateway(deps: {
  config: IConfigStore;
  clock: Clock;
  rng: Rng;
  logger: ILogger;
  meterSink?: (r: MeterRecord) => void;
  fetchImpl?: typeof fetch;
  extraProviders?: Record<string, IModelProvider>;
  governance?: GovernanceOpts;
  /** 测试注入 immediateSleeper（退避等待）；生产默认真实 sleep。 */
  sleeper?: Sleeper;
}): ModelGatewayHandle {
  const logger = deps.logger.child({ module: "model-gateway" });
  const meter = createMeter({
    ...(deps.meterSink !== undefined ? { sink: deps.meterSink } : {}),
  });
  const governance = createGovernance({
    clock: deps.clock,
    rng: deps.rng,
    logger,
    ...(deps.governance !== undefined ? { opts: deps.governance } : {}),
    ...(deps.sleeper !== undefined ? { sleeper: deps.sleeper } : {}),
  });
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;

  /** 端点 Provider 缓存（adapter:endpointId → 实例）；配置变更时失效重建。 */
  const cache = new Map<string, IModelProvider>();
  const getProvider = (
    adapter: ModelAdapterId,
    endpointId: string,
  ): Result<IModelProvider, ModelError> => {
    const extra = deps.extraProviders?.[endpointId];
    if (extra !== undefined) return ok(extra);
    const key = `${adapter}:${endpointId}`;
    const cached = cache.get(key);
    if (cached !== undefined) return ok(cached);
    const endpoint = deps.config.current().model.endpoints[endpointId];
    if (endpoint === undefined) {
      logger.warn("model.endpoint-missing", { endpointId, adapter });
      // 端点缺配置按 provider-unavailable 走 fallback（8.2.1 可达性语义）
      return err({ kind: "provider-unavailable" });
    }
    const adapterDeps = { endpointId, endpoint, fetchImpl };
    const provider: IModelProvider =
      adapter === "openai-chat-completions"
        ? createOpenAiChatAdapter(adapterDeps)
        : adapter === "openai-responses"
          ? createOpenAiResponsesAdapter(adapterDeps)
          : adapter === "anthropic-messages"
            ? createAnthropicAdapter(adapterDeps)
            : createGeminiAdapter(adapterDeps);
    cache.set(key, provider);
    return ok(provider);
  };

  const router = createRouter({
    config: deps.config,
    clock: deps.clock,
    logger,
    meter,
    governance,
    getProvider,
  });

  // config store 路由/端点变化自动生效（11 控制面热更走 config.update 即达此处）
  deps.config.subscribe((cfg) => {
    cache.clear();
    router.updateRoutes(cfg.model.routes);
  });

  return { router, meter };
}
