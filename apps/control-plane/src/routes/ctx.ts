/**
 * 路由处理器共享上下文：注入依赖 + hub/orchestrator + 玩家目录/审计辅助。
 */
import type { Clock, IdGenerator, ILogger } from "@voxmind/core";
import type { IConfigStore } from "@voxmind/config";
import type { ControlStores } from "@voxmind/persistence";
import type { ModelGatewayHandle } from "@voxmind/model-gateway";
import type { IKnowledgeBase } from "@voxmind/knowledge";
import type { ControlFs, HostLink } from "../shared";
import type { Orchestrator } from "../orchestrator";
import type { WsHub } from "../ws";

export interface RouteCtx {
  config: IConfigStore;
  stores: ControlStores;
  gateway: ModelGatewayHandle;
  hostLink: HostLink;
  knowledge: IKnowledgeBase;
  clock: Clock;
  idGen: IdGenerator;
  logger: ILogger;
  cfs: ControlFs;
  hub: WsHub;
  orchestrator: Orchestrator;
  /** {dataDir}/players/{id} */
  playerDir(id: string): string;
  /** 写审计（actor 固定 'api'，M1 单用户免登）。 */
  audit(entry: {
    playerId?: string;
    action: string;
    detail: Record<string, unknown>;
  }): Promise<void>;
}
