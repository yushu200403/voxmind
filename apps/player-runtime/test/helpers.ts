/**
 * player-runtime 测试装备。
 * FakeAdapter + 脚本化假 parentLink（把「runtime-host 中继 + 控制面集中 Gateway」合体成
 * 一个可编排应答的假父进程：收到 kind='request' 即按 routeKey 脚本回 ModelProxyResponse，
 * 步进语义与 model-gateway 的 FakeProvider 一致——structured 遇 toolChoice 强制工具则以
 * 工具调用形式产出，否则正文 JSON；耗尽后循环最后一项）+ InMemory PlayerStores + ManualClock。
 * knowledge 用真 game-data 装配（模块级缓存，一次 ~0.5s）。
 */
import { fileURLToPath } from "node:url";
import {
  ManualClock,
  collectingLogger,
  immediateSleeper,
  seededRng,
  type LogContext,
  type LogLevel,
  type Result,
} from "@voxmind/core";
import type { DecisionOutput } from "@voxmind/cognition";
import { loadConfig, type IConfigStore } from "@voxmind/config";
import { createGameData } from "@voxmind/game-data";
import { createKnowledgeBase, type IKnowledgeBase } from "@voxmind/knowledge";
import { createFakeAdapter, type FakeAdapterHandleEx, type McAdapter } from "@voxmind/mc-adapter";
import { createInMemoryPlayerStores, type PlayerStores } from "@voxmind/persistence";
import {
  makeEnvelope,
  parseModelProxyRequest,
  type ControlCommand,
  type Envelope,
  type ModelProxyRequest,
  type Telemetry,
} from "@voxmind/protocol";
import {
  createPlayerRuntime,
  type PlayerRuntimeHandle,
  type RuntimeParentLink,
} from "../src/runtime";

export const PROMPTS_DIR = fileURLToPath(new URL("../../../prompts", import.meta.url));

export function unwrapOk<T, E>(r: Result<T, E>): T {
  if (!r.ok) throw new Error(`expected ok, got err: ${JSON.stringify(r.error)}`);
  return r.value;
}

/** 排空微任务链（决策循环/仓储 Promise 全部立即落定，宏任务轮之间微任务清空）。 */
export async function flush(times = 12): Promise<void> {
  for (let i = 0; i < times; i++) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

// ── 真 KB（模块级缓存；player-runtime 生产装配路径同款）──────────────

let cachedKb: IKnowledgeBase | null = null;
export function testKnowledge(): IKnowledgeBase {
  cachedKb ??= createKnowledgeBase({ gameData: createGameData() });
  return cachedKb;
}

// ── 决策输出工厂 ──────────────────────────────────────────────────────

export function decision(partial?: Partial<DecisionOutput>): DecisionOutput {
  return {
    reasoningDigest: "测试决策",
    goalOps: [],
    nextAction: { kind: "wait", wait: { reason: "观望", timeoutSec: 600 } },
    sayToPlayer: null,
    ...partial,
  };
}

// ── 脚本化假父进程 ────────────────────────────────────────────────────

export type ScriptStep =
  | { kind: "text"; text: string }
  | { kind: "structured"; value: unknown }
  | { kind: "invalid-json"; raw: string }
  | { kind: "model-error"; error: Record<string, unknown> }
  | { kind: "no-reply" };

export interface FakeParent {
  link: RuntimeParentLink;
  /** runtime 发出的全部信封（顺序保留）。 */
  sent: Envelope[];
  /** 已解析的模型代理请求序列。 */
  requests: Array<{ envelope: Envelope; req: ModelProxyRequest }>;
  /** 关闭后 request 不再自动应答（超时测试用）。 */
  autoRespond: boolean;
  /** 设置/替换某 routeKey 的应答脚本（游标归零）。 */
  script(routeKey: string, steps: ScriptStep[]): void;
  /** 向 runtime 投递任意原始消息（非法消息测试用）。 */
  deliverRaw(raw: unknown): void;
  /** 向 runtime 投递一条 ControlCommand（包成 kind='command' 信封）。 */
  command(cmd: ControlCommand): void;
  /** 按 op 过滤已上行遥测。 */
  telemetry<K extends Telemetry["op"]>(op: K): Array<Extract<Telemetry, { op: K }>>;
}

export function createFakeParent(deps: { clock: ManualClock }): FakeParent {
  let n = 0;
  const idGen = (): string => `fp-${++n}`;
  const sent: Envelope[] = [];
  const requests: FakeParent["requests"] = [];
  const scripts = new Map<string, { steps: ScriptStep[]; cursor: number }>();
  const msgCbs: Array<(raw: unknown) => void> = [];

  const deliverRaw = (raw: unknown): void => {
    for (const cb of [...msgCbs]) cb(raw);
  };

  const respond = (reqEnv: Envelope, req: ModelProxyRequest): void => {
    const entry = scripts.get(req.routeKey);
    let step: ScriptStep;
    if (entry === undefined || entry.steps.length === 0) {
      step = {
        kind: "model-error",
        error: { kind: "bad-request", detail: `no script for route ${req.routeKey}` },
      };
    } else {
      step = entry.steps[Math.min(entry.cursor, entry.steps.length - 1)] as ScriptStep;
      entry.cursor += 1;
    }
    if (step.kind === "no-reply") return;
    if (step.kind === "model-error") {
      deliverRaw(
        makeEnvelope(
          "response",
          { op: "model.chat.result", forId: reqEnv.id, ok: false, error: step.error },
          { clock: deps.clock, idGen },
        ),
      );
      return;
    }
    // structured + 强制工具（toolChoice: {name}）→ 工具调用产出（与 FakeProvider 同步语义）
    const toolChoice = (req.chatReq as { toolChoice?: unknown }).toolChoice;
    const forcedName =
      typeof toolChoice === "object" && toolChoice !== null
        ? (toolChoice as { name?: unknown }).name
        : undefined;
    let response: Record<string, unknown>;
    if (step.kind === "structured" && typeof forcedName === "string") {
      response = {
        toolCalls: [{ id: `call-${n}`, name: forcedName, args: step.value }],
        finishReason: "tool_use",
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    } else {
      const text =
        step.kind === "text"
          ? step.text
          : step.kind === "structured"
            ? JSON.stringify(step.value)
            : step.raw;
      response = { text, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } };
    }
    deliverRaw(
      makeEnvelope(
        "response",
        {
          op: "model.chat.result",
          forId: reqEnv.id,
          ok: true,
          outcome: {
            response,
            used: { adapter: "openai-chat-completions", endpointId: "gw", model: "m-test" },
          },
        },
        { clock: deps.clock, idGen },
      ),
    );
  };

  const parent: FakeParent = {
    link: {
      send: (envelope) => {
        sent.push(envelope);
        if (envelope.kind !== "request") return;
        const pr = parseModelProxyRequest(envelope.payload);
        if (!pr.ok) return;
        requests.push({ envelope, req: pr.value });
        if (parent.autoRespond) respond(envelope, pr.value);
      },
      onMessage: (cb) => {
        msgCbs.push(cb);
      },
    },
    sent,
    requests,
    autoRespond: true,
    script: (routeKey, steps) => {
      scripts.set(routeKey, { steps: [...steps], cursor: 0 });
    },
    deliverRaw,
    command: (cmd) => {
      deliverRaw(makeEnvelope("command", cmd, { clock: deps.clock, idGen }));
    },
    telemetry: <K extends Telemetry["op"]>(op: K) =>
      sent
        .filter((e) => e.kind === "telemetry")
        .map((e) => e.payload as Telemetry)
        .filter((t): t is Extract<Telemetry, { op: K }> => t.op === op),
  };
  return parent;
}

// ── 全量 runtime rig ──────────────────────────────────────────────────

export type LogSink = Array<{ level: LogLevel; event: string; ctx?: LogContext }>;

export interface RigOpts {
  /** 复用既有 stores（重启恢复测试）。 */
  stores?: PlayerStores;
  /** 覆盖/包装注入的 adapter（如 connect 失败包装）；缺省用 rig 自建 FakeAdapter。 */
  wrapAdapter?: (adapter: McAdapter) => McAdapter;
  /** 各 routeKey 应答脚本（与默认脚本合并，同名覆盖）。 */
  scripts?: Record<string, ScriptStep[]>;
  configOverrides?: Record<string, unknown>;
  requestProcessShutdown?: (reason: string) => void;
}

export interface Rig {
  runtime: PlayerRuntimeHandle;
  parent: FakeParent;
  fake: FakeAdapterHandleEx;
  stores: PlayerStores;
  clock: ManualClock;
  config: IConfigStore;
  logs: LogSink;
}

export function createRig(opts?: RigOpts): Rig {
  const clock = new ManualClock(1_000_000);
  let n = 0;
  const idGen = (): string => `id-${++n}`;
  const logs: LogSink = [];
  const logger = collectingLogger(logs);

  const parent = createFakeParent({ clock });
  const defaultScripts: Record<string, ScriptStep[]> = {
    "main-brain": [{ kind: "structured", value: decision() }],
    gatekeeper: [
      {
        kind: "structured",
        value: { disposition: "BUFFER", priority: "normal", importance: 0.5, reason: "默认缓冲" },
      },
    ],
    "chat-persona": [{ kind: "text", text: "（润色后的话）" }],
    "memory-extract": [{ kind: "structured", value: { memories: [] } }],
  };
  for (const [key, steps] of Object.entries({ ...defaultScripts, ...(opts?.scripts ?? {}) })) {
    parent.script(key, steps);
  }

  const stores = opts?.stores ?? createInMemoryPlayerStores();
  const fake = createFakeAdapter();
  const adapter = opts?.wrapAdapter !== undefined ? opts.wrapAdapter(fake.adapter) : fake.adapter;
  const config = unwrapOk(loadConfig({ env: {}, overrides: [opts?.configOverrides ?? {}] }));

  const runtime = createPlayerRuntime({
    playerId: "p1",
    parentLink: parent.link,
    adapter,
    stores,
    config,
    clock,
    rng: seededRng(7),
    idGen,
    logger,
    promptsDir: PROMPTS_DIR,
    knowledge: testKnowledge(),
    sleeper: immediateSleeper,
    connectBackoffMs: 1,
    ...(opts?.requestProcessShutdown !== undefined
      ? { requestProcessShutdown: opts.requestProcessShutdown }
      : {}),
  });

  return { runtime, parent, fake, stores, clock, config, logs };
}
