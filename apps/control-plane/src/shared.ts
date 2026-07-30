/**
 * control-plane 共享类型：注入边界（host 链接 / 文件系统）与 REST 错误应答。
 * 进程/网络/文件系统边界全部注入化，测试用假实现替换。
 * @doc docs/11-web-ui-api.md#111-控制面组成
 */
import type { FastifyReply } from "fastify";
import type { Clock, IdGenerator, ILogger } from "@voxmind/core";
import type { IConfigStore } from "@voxmind/config";
import type { ControlStores } from "@voxmind/persistence";
import type { ModelGatewayHandle } from "@voxmind/model-gateway";
import type { IKnowledgeBase } from "@voxmind/knowledge";
import type { Envelope } from "@voxmind/protocol";

/** Web 控制台鉴权摘要；不包含明文密码。 */
export interface WebAuthConfig {
  passwordSalt: string;
  passwordHash: string;
  /** scrypt CPU/内存工作因子；生产加载器固定为 16384。 */
  scryptN: number;
  sessionTtlMs: number;
  trustProxy: boolean;
}

/**
 * 控制面 ↔ runtime-host 的消息链路抽象。
 * 生产：fork runtime-host 后包装 Node IPC（child.send / child.on('message')），在 main.ts 组装；
 * 测试：EventEmitter 假链。
 */
export interface HostLink {
  send(env: Envelope): void;
  onMessage(cb: (raw: unknown) => void): void;
}

/** 文件系统边界（玩家数据目录的建/删）；测试注入假实现。 */
export interface ControlFs {
  mkdirp(path: string): void;
  rmrf(path: string): void;
  exists(path: string): boolean;
}

/** createControlPlane 的全量注入依赖。 */
export interface ControlPlaneDeps {
  config: IConfigStore;
  stores: ControlStores;
  gateway: ModelGatewayHandle;
  hostLink: HostLink;
  knowledge: IKnowledgeBase;
  clock: Clock;
  idGen: IdGenerator;
  logger: ILogger;
  /** 必填的 Web 管理员鉴权摘要；明文密码不得进入本依赖。 */
  webAuth: WebAuthConfig;
  /** 缺省用 node:fs 实现。 */
  fs?: ControlFs;
  /** web-ui 构建产物目录（main.ts existsSync 后才传；测试不传）。 */
  staticRoot?: string;
}

/** REST 错误统一形状：{ error: { code, message } }。 */
export function apiError(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.status(status).send({ error: { code, message } });
}

/** JSON 解析失败返回 null（存储里的 JSON 字段防御性读取）。 */
export function safeJsonParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
