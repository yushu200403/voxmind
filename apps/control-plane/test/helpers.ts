/**
 * control-plane 测试装配：fastify.inject + InMemory ControlStores + 假 hostLink
 * （EventEmitter 对）+ createModelGateway(FakeProvider) + 真 knowledge + 假文件系统。
 * ManualClock 注入，不依赖真实时间。
 */
import { EventEmitter } from "node:events";
import {
  ManualClock,
  createIdGenerator,
  immediateSleeper,
  noopLogger,
  seededRng,
  type IdGenerator,
  type Result,
} from "@voxmind/core";
import { loadConfig, type IConfigStore } from "@voxmind/config";
import { createInMemoryControlStores, type ControlStores } from "@voxmind/persistence";
import {
  createFakeProvider,
  createModelGateway,
  type FakeProviderHandle,
  type FakeProviderScript,
  type ModelGatewayHandle,
} from "@voxmind/model-gateway";
import { createGameData } from "@voxmind/game-data";
import { createKnowledgeBase, type IKnowledgeBase } from "@voxmind/knowledge";
import { makeEnvelope, type Envelope, type EnvelopeKind, type PlayerStats } from "@voxmind/protocol";
import type { PlayerRow } from "@voxmind/persistence";
import {
  createControlPlane,
  createCostMeterSink,
  createWebAuthConfig,
  type ControlFs,
  type ControlPlaneHandle,
  type HostLink,
  type WebAuthConfig,
} from "../src/index";

export function unwrapOk<T, E>(r: Result<T, E>): T {
  if (!r.ok) throw new Error(`expected ok, got err: ${JSON.stringify(r.error)}`);
  return r.value;
}

export const TEST_DATA_DIR = "data-test";
export const FAKE_ENDPOINT = "fake-ep";
export const FAKE_ROUTE = "cognition.decision";
export const TEST_WEB_PASSWORD = "VoxMind-Test-Password-2026";

type InjectFn = ControlPlaneHandle["fastify"]["inject"];

export interface TestEnv {
  cp: ControlPlaneHandle;
  app: ControlPlaneHandle["fastify"];
  config: IConfigStore;
  stores: ControlStores;
  clock: ManualClock;
  idGen: IdGenerator;
  gateway: ModelGatewayHandle;
  knowledge: IKnowledgeBase;
  fake: FakeProviderHandle;
  webAuth: WebAuthConfig;
  /** 未自动附加管理员凭据的原始注入函数，供鉴权边界测试使用。 */
  rawInject: InjectFn;
  adminCookie: string;
  csrfToken: string;
  /** 控制面发往 host 的全部 envelope（按序）。 */
  sentToHost: Envelope[];
  sentEmitter: EventEmitter;
  /** 模拟 host 上行一条消息。 */
  emitFromHost(raw: unknown): void;
  /** 假文件系统当前存在的目录集合。 */
  dirs: Set<string>;
  close(): Promise<void>;
}

export async function makeTestEnv(opts?: {
  script?: FakeProviderScript;
  configOverrides?: unknown[];
  webAuth?: WebAuthConfig;
}): Promise<TestEnv> {
  const clock = new ManualClock(1_700_000_000_000);
  const idGen = createIdGenerator(clock, seededRng(11), "t-");
  const config = unwrapOk(
    loadConfig({
      env: {},
      overrides: [
        {
          control: { dataDir: TEST_DATA_DIR },
          model: {
            routes: {
              [FAKE_ROUTE]: {
                adapter: "openai-chat-completions",
                endpointId: FAKE_ENDPOINT,
                model: "fake-model",
              },
            },
          },
        },
        ...(opts?.configOverrides ?? []),
      ],
    }),
  );
  const stores = createInMemoryControlStores();
  const fake = createFakeProvider(
    FAKE_ENDPOINT,
    opts?.script ?? { steps: [{ kind: "text", text: "hello from fake" }] },
  );
  const gateway = createModelGateway({
    config,
    clock,
    rng: seededRng(3),
    logger: noopLogger,
    sleeper: immediateSleeper,
    extraProviders: { [FAKE_ENDPOINT]: fake },
    meterSink: createCostMeterSink({ stores, idGen, logger: noopLogger }),
  });
  const knowledge = createKnowledgeBase({ gameData: createGameData() });

  const sentToHost: Envelope[] = [];
  const sentEmitter = new EventEmitter();
  const fromHost = new EventEmitter();
  const hostLink: HostLink = {
    send: (env) => {
      sentToHost.push(env);
      sentEmitter.emit("sent", env);
    },
    onMessage: (cb) => {
      fromHost.on("message", cb);
    },
  };

  const dirs = new Set<string>();
  const cfs: ControlFs = {
    mkdirp: (p) => {
      dirs.add(p);
    },
    rmrf: (p) => {
      dirs.delete(p);
    },
    exists: (p) => dirs.has(p),
  };

  // 业务测试仍走真实 scrypt/会话/CSRF 链路，但降低工作因子，避免并行 worker 抢占线程池。
  // 专门的 auth.test.ts 会断言生产加载器固定使用 N=16384。
  const webAuth =
    opts?.webAuth ?? createWebAuthConfig(TEST_WEB_PASSWORD, { scryptN: 1024 });
  const cp = createControlPlane({
    config,
    stores,
    gateway,
    hostLink,
    knowledge,
    clock,
    idGen,
    logger: noopLogger,
    webAuth,
    fs: cfs,
  });
  await cp.fastify.ready();
  const rawInject = cp.fastify.inject.bind(cp.fastify) as InjectFn;
  const login = await rawInject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { password: TEST_WEB_PASSWORD },
  });
  if (login.statusCode !== 200) {
    throw new Error(`测试管理员登录失败：${login.statusCode} ${login.body}`);
  }
  const setCookie = login.headers["set-cookie"];
  const cookieLine = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const adminCookie = cookieLine?.split(";", 1)[0];
  const loginBody = login.json<{ csrfToken?: unknown }>();
  const csrfToken =
    typeof loginBody.csrfToken === "string" && loginBody.csrfToken !== ""
      ? loginBody.csrfToken
      : undefined;
  if (adminCookie === undefined || csrfToken === undefined) {
    throw new Error("测试管理员登录未返回 Cookie 和 CSRF Token");
  }
  type InjectRequest = {
    method?: string;
    headers?: Record<string, string | string[] | undefined>;
    [key: string]: unknown;
  };
  const authenticatedInject = ((options: InjectRequest) => {
    const headers = options.headers ?? {};
    return rawInject({
      ...options,
      headers: {
        ...headers,
        cookie: headers["cookie"] ?? adminCookie,
        "x-voxmind-csrf": headers["x-voxmind-csrf"] ?? csrfToken,
      },
    } as never);
  }) as unknown as InjectFn;
  cp.fastify.inject = authenticatedInject;

  return {
    cp,
    app: cp.fastify,
    config,
    stores,
    clock,
    idGen,
    gateway,
    knowledge,
    fake,
    webAuth,
    rawInject,
    adminCookie,
    csrfToken,
    sentToHost,
    sentEmitter,
    emitFromHost: (raw) => {
      fromHost.emit("message", raw);
    },
    dirs,
    close: async () => {
      await cp.fastify.close();
    },
  };
}

/** 让挂起的 promise 链（写库/代理调用）跑完。 */
export const flushAsync = (): Promise<void> => new Promise((r) => setImmediate(r));

/** 轮询等待条件成立（真实定时器；仅用于等异步链路完成，不代表业务时间）。 */
export async function waitFor(pred: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** 等待控制面向 host 发出满足条件的 envelope。 */
export function waitForSent(
  env: TestEnv,
  pred: (e: Envelope) => boolean,
  timeoutMs = 5000,
): Promise<Envelope> {
  const already = env.sentToHost.find(pred);
  if (already !== undefined) return Promise.resolve(already);
  return new Promise((resolveP, rejectP) => {
    const timer = setTimeout(() => {
      env.sentEmitter.off("sent", on);
      rejectP(new Error("timeout waiting for host send"));
    }, timeoutMs);
    const on = (e: Envelope): void => {
      if (pred(e)) {
        clearTimeout(timer);
        env.sentEmitter.off("sent", on);
        resolveP(e);
      }
    };
    env.sentEmitter.on("sent", on);
  });
}

/** REST 建玩家（默认 mc.local:25565）。 */
export async function createPlayer(
  env: TestEnv,
  overrides?: Partial<{
    name: string;
    serverHost: string;
    serverPort: number;
    owners: string[];
    lang: string;
    personaStyle: string;
  }>,
): Promise<PlayerRow> {
  const res = await env.app.inject({
    method: "POST",
    url: "/api/v1/players",
    payload: {
      name: "Alice",
      serverHost: "mc.local",
      serverPort: 25565,
      ...overrides,
    },
  });
  if (res.statusCode !== 201) {
    throw new Error(`createPlayer failed: ${res.statusCode} ${res.body}`);
  }
  return res.json() as PlayerRow;
}

/** 以「玩家子进程」身份构造 envelope。 */
export function playerEnvelope(env: TestEnv, kind: EnvelopeKind, payload: unknown): Envelope {
  return makeEnvelope(kind, payload, { clock: env.clock, idGen: env.idGen });
}

/** host 上行包装：Envelope{kind=inner.kind, payload: FromPlayer{playerId, inner}}。 */
export function wrapFromPlayer(env: TestEnv, playerId: string, inner: Envelope): Envelope {
  return makeEnvelope(
    inner.kind,
    { op: "from-player", playerId, inner: inner as unknown as Record<string, unknown> },
    { clock: env.clock, idGen: env.idGen },
  );
}

/** 一份合法的 PlayerStats 样例（PlayerStatsSchema 全字段；可覆盖）。 */
export function sampleStats(env: TestEnv, overrides?: Partial<PlayerStats>): PlayerStats {
  return {
    since: env.clock.now() - 60_000,
    deaths: 2,
    lastDeath: { ts: env.clock.now() - 5_000, message: "被苦力怕炸死", position: { x: 10, y: 64, z: -3 } },
    advancements: [{ id: "石器时代", title: "石器时代", achievedAt: env.clock.now() - 30_000 }],
    decisions: 42,
    skillsSucceeded: 17,
    skillsFailed: 3,
    playTimeMs: 55_000,
    distanceTraveled: 321.5,
    itemsGained: { "minecraft:oak_log": 24, "minecraft:cobblestone": 40 },
    ...overrides,
  };
}

/** 构造一条 stats 遥测上行消息（stats 传 unknown 以便测非法载荷）。 */
export function statsFromPlayer(env: TestEnv, playerId: string, stats: unknown): Envelope {
  return wrapFromPlayer(env, playerId, playerEnvelope(env, "telemetry", { op: "stats", stats }));
}

/** 构造一条 trace 遥测上行消息。 */
export function traceFromPlayer(
  env: TestEnv,
  playerId: string,
  n: number,
  summary?: Record<string, unknown>,
): Envelope {
  const inner = playerEnvelope(env, "telemetry", {
    op: "trace",
    item: {
      id: `trace-${playerId}-${n}`,
      seq: n,
      ts: env.clock.now(),
      summary: summary ?? { n, reason: `决策 ${n}` },
      detail: { full: `detail-${n}` },
    },
  });
  return wrapFromPlayer(env, playerId, inner);
}
