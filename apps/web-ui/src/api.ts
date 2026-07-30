/**
 * 控制面访问层：REST 客户端（fetch 包装 + 响应归一化）与 WS 客户端
 * （subscribe/resume/自动重连带 lastSeq，docs/11.3）。
 * UI 只经 /api/v1 与 WS 访问后端，不 import 后端模块（docs/11.1）；
 * 后端响应形状在集成期可能微调，这里对边界数据做防御性归一化后再进类型世界。
 * @doc docs/11-web-ui-api.md#112-后端-apirest
 */

export const API_BASE = "/api/v1";
const MAX_TIMESTAMP_MS = 8_640_000_000_000_000;

// ── 领域类型（与 @voxmind/protocol 的线上形状对齐，但不 import 后端包）──

export const PLAYER_STATUSES = [
  "starting",
  "running",
  "stopped",
  "crashed",
  "restarting",
  "quarantined",
] as const;
export type PlayerStatus = (typeof PLAYER_STATUSES)[number];

export const CONNECTION_STATES = ["connecting", "connected", "disconnected", "kicked"] as const;
export type ConnectionState = (typeof CONNECTION_STATES)[number];

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface PlayerSummary {
  id: string;
  name: string;
  status: PlayerStatus;
  connection?: ConnectionState;
  health?: number;
  food?: number;
  position?: Vec3;
  /** 朝向（弧度；后端暂未上报时缺省，3D 视图回退为移动方向推导）。 */
  yaw?: number;
  dimension?: string;
  currentGoal?: string;
  currentSkill?: string;
  /** 玩家进程最近一次有界世界观测；仅包含实际采集到的数据。 */
  worldView?: WorldViewSnapshot;
  costPerHourUsd?: number;
  lastHeartbeatTs?: number;
}

/** WS state 频道快照的 UI 子集（protocol.StateSummary 对齐）。 */
export interface StateSummaryLite {
  connection?: ConnectionState;
  health?: number;
  food?: number;
  position?: Vec3;
  yaw?: number;
  dimension?: string;
  currentGoal?: string;
  currentSkill?: string;
  worldView?: WorldViewSnapshot;
}

export type EntityCategory =
  | "player"
  | "hostile"
  | "passive"
  | "neutral"
  | "other"
  | "unknown";

export interface NearbyEntityView {
  id: number;
  kind: string;
  category: EntityCategory;
  position: Vec3;
  distance: number;
  health?: number;
  username?: string;
  aimingAtMe?: boolean | "unknown";
}

export interface WorldViewSelf {
  yaw: number;
  pitch: number;
  velocity: Vec3;
  air: number;
  onGround: boolean;
  inWater: boolean;
  inLava: boolean;
  gameMode: string;
}

export interface WorldViewEnvironment {
  timeOfDay: number;
  phase: "day" | "dusk" | "night" | "dawn";
  weather: "clear" | "rain" | "thunder";
  dimension: string;
  biome?: string;
  lightLevel?: number;
}

export interface WorldViewSnapshot {
  observedAt: number;
  worldVersion: number;
  self?: WorldViewSelf;
  env?: WorldViewEnvironment;
  nearbyEntities?: NearbyEntityView[];
}

/** 最近一次死亡信息（protocol.PlayerStats.lastDeath 对齐）。 */
export interface PlayerDeathInfo {
  ts: number;
  message?: string;
  position?: Vec3;
}

/** 成就条目（protocol.PlayerStats.advancements[] 对齐）。 */
export interface PlayerAdvancement {
  id: string;
  title: string;
  achievedAt: number;
}

/** 玩家累计统计（protocol.PlayerStatsSchema 对齐，但不 import 后端包）。 */
export interface PlayerStats {
  /** 统计起算时间戳。 */
  since: number;
  deaths: number;
  lastDeath?: PlayerDeathInfo;
  /** 成就列表（归一化后按达成时间降序，最新在前）。 */
  advancements: PlayerAdvancement[];
  decisions: number;
  skillsSucceeded: number;
  skillsFailed: number;
  /** 已连接世界累计毫秒。 */
  playTimeMs: number;
  /** 累计移动距离（格）。 */
  distanceTraveled: number;
  /** 累计获得物品（canonical id → 数量）。 */
  itemsGained: Record<string, number>;
}

export interface TokenUsageBreakdown {
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
}

export interface PlayerTokenUsage {
  hour: TokenUsageBreakdown;
  day: TokenUsageBreakdown;
  week: TokenUsageBreakdown;
  total: TokenUsageBreakdown;
}

export interface WebAuthSession {
  role: "admin" | "guest";
  csrfToken?: string;
  expiresAt?: number;
}

/** 决策追踪条目（protocol.TraceItem 对齐）。 */
export interface TraceItem {
  id: string;
  seq: number;
  ts: number;
  summary: Record<string, unknown>;
  detail?: Record<string, unknown>;
  correlationId?: string;
}

export interface CreatePlayerInput {
  name: string;
  host: string;
  port: number;
  owners: string[];
  locale: "zh-CN" | "en";
}

// ── 基础工具：边界数据归一化 ───────────────────────────

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function nonNegative(v: unknown): number | undefined {
  const value = num(v);
  return value !== undefined && value >= 0 ? value : undefined;
}

function nonNegativeInteger(v: unknown): number | undefined {
  const value = num(v);
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function timestamp(v: unknown): number | undefined {
  const value = nonNegative(v);
  return value !== undefined && value <= MAX_TIMESTAMP_MS ? value : undefined;
}

function integerInRange(v: unknown, min: number, max: number): number | undefined {
  const value = num(v);
  return value !== undefined && Number.isInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
}

function vec3(v: unknown): Vec3 | undefined {
  const r = asRecord(v);
  if (r === null) return undefined;
  const x = num(r["x"]);
  const y = num(r["y"]);
  const z = num(r["z"]);
  return x !== undefined && y !== undefined && z !== undefined ? { x, y, z } : undefined;
}

const ENTITY_CATEGORIES: readonly EntityCategory[] = [
  "player",
  "hostile",
  "passive",
  "neutral",
  "other",
  "unknown",
];
const DAY_PHASES = ["day", "dusk", "night", "dawn"] as const;
const WEATHER_STATES = ["clear", "rain", "thunder"] as const;

function normalizeNearbyEntity(raw: unknown): NearbyEntityView | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const id = nonNegativeInteger(rec["id"]);
  const kind = str(rec["kind"]);
  const category = oneOf(rec["category"], ENTITY_CATEGORIES);
  const position = vec3(rec["position"]);
  const distance = nonNegative(rec["distance"]);
  if (
    id === undefined ||
    kind === undefined ||
    category === undefined ||
    position === undefined ||
    distance === undefined
  ) {
    return null;
  }
  const health = num(rec["health"]);
  const username = str(rec["username"]);
  const aimingRaw = rec["aimingAtMe"];
  const aimingAtMe =
    aimingRaw === "unknown" ? "unknown" : typeof aimingRaw === "boolean" ? aimingRaw : undefined;
  return {
    id,
    kind,
    category,
    position,
    distance,
    ...(health !== undefined ? { health } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(aimingAtMe !== undefined ? { aimingAtMe } : {}),
  };
}

function normalizeWorldView(raw: unknown): WorldViewSnapshot | undefined {
  const rec = asRecord(raw);
  if (rec === null) return undefined;
  const observedAt = timestamp(rec["observedAt"]);
  const worldVersion = nonNegativeInteger(rec["worldVersion"]);
  if (observedAt === undefined || worldVersion === undefined) return undefined;

  const selfRec = asRecord(rec["self"]);
  const yaw = num(selfRec?.["yaw"]);
  const pitch = num(selfRec?.["pitch"]);
  const velocity = vec3(selfRec?.["velocity"]);
  const air = num(selfRec?.["air"]);
  const onGround = bool(selfRec?.["onGround"]);
  const inWater = bool(selfRec?.["inWater"]);
  const inLava = bool(selfRec?.["inLava"]);
  const gameMode = str(selfRec?.["gameMode"]);
  const self =
    yaw !== undefined &&
    pitch !== undefined &&
    velocity !== undefined &&
    air !== undefined &&
    onGround !== undefined &&
    inWater !== undefined &&
    inLava !== undefined &&
    gameMode !== undefined
      ? { yaw, pitch, velocity, air, onGround, inWater, inLava, gameMode }
      : undefined;

  const envRec = asRecord(rec["env"]);
  const timeOfDay = num(envRec?.["timeOfDay"]);
  const phase = oneOf(envRec?.["phase"], DAY_PHASES);
  const weather = oneOf(envRec?.["weather"], WEATHER_STATES);
  const dimension = str(envRec?.["dimension"]);
  const biome = str(envRec?.["biome"]);
  const lightLevel = integerInRange(envRec?.["lightLevel"], 0, 15);
  const env =
    timeOfDay !== undefined &&
    phase !== undefined &&
    weather !== undefined &&
    dimension !== undefined
      ? {
          timeOfDay,
          phase,
          weather,
          dimension,
          ...(biome !== undefined ? { biome } : {}),
          ...(lightLevel !== undefined ? { lightLevel } : {}),
        }
      : undefined;

  const entitiesRaw = rec["nearbyEntities"];
  let nearbyEntities: NearbyEntityView[] | undefined;
  if (Array.isArray(entitiesRaw)) {
    nearbyEntities = [];
    for (const rawEntity of entitiesRaw) {
      const entity = normalizeNearbyEntity(rawEntity);
      if (entity === null) continue;
      nearbyEntities.push(entity);
      if (nearbyEntities.length === 32) break;
    }
  }

  return {
    observedAt,
    worldVersion,
    ...(self !== undefined ? { self } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(nearbyEntities !== undefined ? { nearbyEntities } : {}),
  };
}

/** 列表响应可能是裸数组或 { data|items|players: [...] } 包装。 */
function toArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const r = asRecord(raw);
  if (r !== null) {
    for (const key of ["data", "items", "players", "traces"]) {
      const v = r[key];
      if (Array.isArray(v)) return v;
    }
  }
  return [];
}

/** 单对象响应可能带 { data: ... } 包装。 */
function unwrapObject(raw: unknown): unknown {
  const r = asRecord(raw);
  if (r !== null && "data" in r && asRecord(r["data"]) !== null) return r["data"];
  return raw;
}

export function normalizeStateSummary(raw: unknown): StateSummaryLite | null {
  const outer = asRecord(raw);
  if (outer === null) return null;
  // 兼容 { op:'state', snapshot } / { snapshot } / 裸快照 三种形状
  const rec = asRecord(outer["snapshot"]) ?? outer;
  const connection = oneOf(rec["connection"], CONNECTION_STATES);
  const health = num(rec["health"]);
  const food = num(rec["food"]) ?? num(rec["hunger"]);
  const position = vec3(rec["position"]);
  const yaw = num(rec["yaw"]);
  const dimension = str(rec["dimension"]);
  const currentGoal = str(rec["currentGoal"]) ?? str(rec["goal"]);
  const currentSkill = str(rec["currentSkill"]) ?? str(rec["skill"]);
  const worldView = normalizeWorldView(rec["worldView"]);
  return {
    ...(connection !== undefined ? { connection } : {}),
    ...(health !== undefined ? { health } : {}),
    ...(food !== undefined ? { food } : {}),
    ...(position !== undefined ? { position } : {}),
    ...(yaw !== undefined ? { yaw } : {}),
    ...(dimension !== undefined ? { dimension } : {}),
    ...(currentGoal !== undefined ? { currentGoal } : {}),
    ...(currentSkill !== undefined ? { currentSkill } : {}),
    ...(worldView !== undefined ? { worldView } : {}),
  };
}

export function normalizePlayer(raw: unknown): PlayerSummary | null {
  const rec = asRecord(unwrapObject(raw));
  if (rec === null) return null;
  const id = str(rec["id"]) ?? str(rec["playerId"]);
  if (id === undefined) return null;
  const name = str(rec["name"]) ?? id;
  // control-plane 实际形状（事实源）：PlayerRow 平铺字段 +
  // runtime:{state,health,lastHeartbeatTs,hostStatus} + costLastHour:{usd,...}
  const runtime = asRecord(rec["runtime"]);
  // hostStatus 含 starting/restarting/crashed 等瞬态（落库 status 只有稳态），更即时，优先采用
  const status =
    oneOf(runtime?.["hostStatus"], PLAYER_STATUSES) ??
    oneOf(rec["status"], PLAYER_STATUSES) ??
    "stopped";
  // 状态快照：实际在 runtime.state；兼容旧的 state 字段内嵌或平铺形状
  const state = normalizeStateSummary(runtime?.["state"] ?? rec["state"] ?? rec) ?? {};
  const cost = asRecord(rec["costLastHour"]);
  const costPerHourUsd =
    num(rec["costPerHourUsd"]) ??
    num(rec["usdPerHour"]) ??
    num(rec["costPerHour"]) ??
    (cost !== null ? num(cost["usd"]) : undefined);
  const lastHeartbeatTs =
    (runtime !== null ? num(runtime["lastHeartbeatTs"]) : undefined) ??
    num(rec["lastHeartbeatTs"]) ??
    num(rec["lastHeartbeatAt"]) ??
    num(rec["lastHeartbeat"]);
  const currentGoal = str(rec["currentGoal"]) ?? state.currentGoal;
  return {
    id,
    name,
    status,
    ...(state.connection !== undefined ? { connection: state.connection } : {}),
    ...(state.health !== undefined ? { health: state.health } : {}),
    ...(state.food !== undefined ? { food: state.food } : {}),
    ...(state.position !== undefined ? { position: state.position } : {}),
    ...(state.yaw !== undefined ? { yaw: state.yaw } : {}),
    ...(state.dimension !== undefined ? { dimension: state.dimension } : {}),
    ...(currentGoal !== undefined ? { currentGoal } : {}),
    ...(state.currentSkill !== undefined ? { currentSkill: state.currentSkill } : {}),
    ...(state.worldView !== undefined ? { worldView: state.worldView } : {}),
    ...(costPerHourUsd !== undefined ? { costPerHourUsd } : {}),
    ...(lastHeartbeatTs !== undefined ? { lastHeartbeatTs } : {}),
  };
}

/** 应用一份 state 快照到玩家卡片（exactOptionalPropertyTypes 安全合并）。 */
export function mergePlayerState(p: PlayerSummary, s: StateSummaryLite): PlayerSummary {
  return {
    ...p,
    ...(s.connection !== undefined ? { connection: s.connection } : {}),
    ...(s.health !== undefined ? { health: s.health } : {}),
    ...(s.food !== undefined ? { food: s.food } : {}),
    ...(s.position !== undefined ? { position: s.position } : {}),
    ...(s.yaw !== undefined ? { yaw: s.yaw } : {}),
    ...(s.dimension !== undefined ? { dimension: s.dimension } : {}),
    ...(s.currentGoal !== undefined ? { currentGoal: s.currentGoal } : {}),
    ...(s.currentSkill !== undefined ? { currentSkill: s.currentSkill } : {}),
    ...(s.worldView !== undefined ? { worldView: s.worldView } : {}),
  };
}

export function normalizeTrace(raw: unknown): TraceItem | null {
  const outer = asRecord(raw);
  if (outer === null) return null;
  // 兼容 { op:'trace', item } / { item } / 裸 TraceItem
  const rec = asRecord(outer["item"]) ?? outer;
  // control-plane 实际键名：REST 用 seq/corrId，WS traces 频道用 traceSeq/corrId
  const seq = num(rec["seq"]) ?? num(rec["traceSeq"]) ?? 0;
  const ts = num(rec["ts"]) ?? 0;
  const id = str(rec["id"]) ?? `${String(seq)}-${String(ts)}`;
  const summary = asRecord(rec["summary"]) ?? {};
  const detail = asRecord(rec["detail"]);
  const correlationId = str(rec["correlationId"]) ?? str(rec["corrId"]);
  return {
    id,
    seq,
    ts,
    summary,
    ...(detail !== null ? { detail } : {}),
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
}

function nonNegInt(v: unknown): number {
  const n = num(v);
  return n === undefined ? 0 : Math.max(0, Math.round(n));
}

function nonNeg(v: unknown): number {
  const n = num(v);
  return n === undefined ? 0 : Math.max(0, n);
}

/**
 * 归一化玩家统计。宽容三种形状：
 * {op:'stats', stats}（WS Telemetry）/ {stats}（REST 包装）/ 裸 PlayerStats 对象；
 * REST 的 {stats: null}（Runtime 尚未上报）归一化为 null。
 */
export function normalizePlayerStats(raw: unknown): PlayerStats | null {
  const outer = asRecord(raw);
  if (outer === null) return null;
  let rec: Record<string, unknown>;
  if ("stats" in outer) {
    const inner = asRecord(outer["stats"]);
    if (inner === null) return null; // {stats: null} = 尚未上报
    rec = inner;
  } else {
    rec = outer;
  }
  // 至少要有一个已知统计字段，避免把任意对象误当成全零统计
  if (
    num(rec["since"]) === undefined &&
    num(rec["deaths"]) === undefined &&
    num(rec["decisions"]) === undefined &&
    num(rec["playTimeMs"]) === undefined
  ) {
    return null;
  }

  let lastDeath: PlayerDeathInfo | undefined;
  const deathRec = asRecord(rec["lastDeath"]);
  if (deathRec !== null) {
    const ts = num(deathRec["ts"]);
    if (ts !== undefined) {
      const message = str(deathRec["message"]);
      const position = vec3(deathRec["position"]);
      lastDeath = {
        ts,
        ...(message !== undefined ? { message } : {}),
        ...(position !== undefined ? { position } : {}),
      };
    }
  }

  const advancements: PlayerAdvancement[] = [];
  const advRaw = rec["advancements"];
  if (Array.isArray(advRaw)) {
    for (const item of advRaw) {
      const a = asRecord(item);
      if (a === null) continue;
      const title = str(a["title"]) ?? str(a["id"]);
      if (title === undefined) continue;
      advancements.push({
        id: str(a["id"]) ?? title,
        title,
        achievedAt: num(a["achievedAt"]) ?? 0,
      });
    }
  }
  advancements.sort((a, b) => b.achievedAt - a.achievedAt); // 最新在前

  const itemsGained: Record<string, number> = {};
  const itemsRec = asRecord(rec["itemsGained"]);
  if (itemsRec !== null) {
    for (const [k, v] of Object.entries(itemsRec)) {
      const n = num(v);
      if (n !== undefined && n > 0) itemsGained[k] = n;
    }
  }

  return {
    since: num(rec["since"]) ?? 0,
    deaths: nonNegInt(rec["deaths"]),
    ...(lastDeath !== undefined ? { lastDeath } : {}),
    advancements,
    decisions: nonNegInt(rec["decisions"]),
    skillsSucceeded: nonNegInt(rec["skillsSucceeded"]),
    skillsFailed: nonNegInt(rec["skillsFailed"]),
    playTimeMs: nonNeg(rec["playTimeMs"]),
    distanceTraveled: nonNeg(rec["distanceTraveled"]),
    itemsGained,
  };
}

function normalizeTokenUsageBreakdown(raw: unknown): TokenUsageBreakdown | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  if (
    num(rec["cachedInputTokens"]) === undefined ||
    num(rec["uncachedInputTokens"]) === undefined ||
    num(rec["outputTokens"]) === undefined
  ) {
    return null;
  }
  return {
    cachedInputTokens: nonNegInt(rec["cachedInputTokens"]),
    uncachedInputTokens: nonNegInt(rec["uncachedInputTokens"]),
    outputTokens: nonNegInt(rec["outputTokens"]),
  };
}

export function normalizePlayerTokenUsage(raw: unknown): PlayerTokenUsage | null {
  const outer = asRecord(raw);
  const windows = outer === null ? null : asRecord(outer["windows"]);
  if (windows === null) return null;
  const hour = normalizeTokenUsageBreakdown(windows["hour"]);
  const day = normalizeTokenUsageBreakdown(windows["day"]);
  const week = normalizeTokenUsageBreakdown(windows["week"]);
  const total = normalizeTokenUsageBreakdown(windows["total"]);
  if (hour === null || day === null || week === null || total === null) return null;
  return { hour, day, week, total };
}

/** 从 events 频道 payload 里提取玩家状态（host.player-status 事件）。 */
export function extractPlayerStatus(raw: unknown): PlayerStatus | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const inner = asRecord(rec["milestone"]) ?? asRecord(rec["event"]) ?? rec;
  return oneOf(inner["status"], PLAYER_STATUSES) ?? null;
}

// ── REST 客户端 ───────────────────────────────────────

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

let apiCsrfToken: string | undefined;
let apiAccessDeniedHandler: (() => void) | undefined;

/** CSRF 只保存在当前页面内存，不写入 localStorage/sessionStorage。 */
export function setApiCsrfToken(token: string | undefined): void {
  apiCsrfToken = token;
}

export function setApiAccessDeniedHandler(handler: (() => void) | undefined): void {
  apiAccessDeniedHandler = handler;
}

function extractErrorMessage(body: unknown): string | undefined {
  const rec = asRecord(body);
  if (rec === null) return undefined;
  return (
    str(rec["message"]) ??
    str(rec["error"]) ??
    (() => {
      const errRec = asRecord(rec["error"]);
      return errRec !== null ? str(errRec["message"]) : undefined;
    })()
  );
}

function extractErrorCode(body: unknown): string | undefined {
  const rec = asRecord(body);
  const errRec = rec === null ? null : asRecord(rec["error"]);
  return errRec === null ? undefined : str(errRec["code"]);
}

function normalizeWebAuthSession(raw: unknown): WebAuthSession | null {
  const rec = asRecord(raw);
  if (rec === null) return null;
  const role = oneOf(rec["role"], ["admin", "guest"] as const);
  if (role === undefined) return null;
  if (role === "guest") return { role };
  const csrfToken = str(rec["csrfToken"]);
  const expiresAt = timestamp(rec["expiresAt"]);
  if (csrfToken === undefined || expiresAt === undefined) return null;
  return { role, csrfToken, expiresAt };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  const method = (init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  if (
    method !== "GET" &&
    method !== "HEAD" &&
    method !== "OPTIONS" &&
    apiCsrfToken !== undefined
  ) {
    headers.set("x-voxmind-csrf", apiCsrfToken);
  }
  try {
    res = await fetch(API_BASE + path, {
      ...init,
      credentials: "same-origin",
      headers,
    });
  } catch (e) {
    throw new ApiError(0, e instanceof Error ? e.message : "network error");
  }
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => undefined);
    const code = extractErrorCode(body);
    if (code === "auth.read-only" || code === "auth.csrf") {
      apiAccessDeniedHandler?.();
    }
    throw new ApiError(
      res.status,
      extractErrorMessage(body) ?? `HTTP ${String(res.status)}`,
      code,
    );
  }
  if (res.status === 204) return undefined as T;
  const json: unknown = await res.json().catch(() => undefined);
  return json as T;
}

/** 所有 POST 必须带 Content-Type: application/json 和 body（无参操作固定发 '{}'，REST 规格约定）。 */
function post<T>(path: string, body: unknown = {}): Promise<T> {
  return request<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const pid = (id: string): string => encodeURIComponent(id);

export const api = {
  async getAuthSession(): Promise<WebAuthSession> {
    const raw = await request<unknown>("/auth/session");
    const session = normalizeWebAuthSession(raw);
    if (session === null) throw new ApiError(0, "管理员会话响应格式无效");
    return session;
  },

  async login(password: string): Promise<WebAuthSession> {
    const raw = await post<unknown>("/auth/login", { password });
    const session = normalizeWebAuthSession(raw);
    if (session === null || session.role !== "admin") {
      throw new ApiError(0, "管理员登录响应格式无效");
    }
    return session;
  },

  logout: (): Promise<void> => post<void>("/auth/logout"),

  async listPlayers(): Promise<PlayerSummary[]> {
    const raw = await request<unknown>("/players");
    return toArray(raw)
      .map(normalizePlayer)
      .filter((p): p is PlayerSummary => p !== null);
  },

  async getPlayer(id: string): Promise<PlayerSummary | null> {
    const raw = await request<unknown>(`/players/${pid(id)}`);
    return normalizePlayer(raw);
  },

  /** 请求体与 control-plane CreatePlayerSchema 一致：serverHost/serverPort 平铺，语言字段名 lang。 */
  async createPlayer(input: CreatePlayerInput): Promise<PlayerSummary | null> {
    const raw = await post<unknown>("/players", {
      name: input.name,
      serverHost: input.host,
      serverPort: input.port,
      owners: input.owners,
      lang: input.locale,
    });
    return normalizePlayer(raw);
  },

  startPlayer: (id: string): Promise<unknown> => post(`/players/${pid(id)}/start`),
  stopPlayer: (id: string): Promise<unknown> => post(`/players/${pid(id)}/stop`),
  restartPlayer: (id: string): Promise<unknown> => post(`/players/${pid(id)}/restart`),

  /** 暂停 AI 决策（世界连接保持）→ relay ControlCommand{op:'lifecycle',action:'pause'}。 */
  pausePlayer: (id: string): Promise<unknown> => post(`/players/${pid(id)}/pause`),
  /** 恢复 AI 决策 → relay ControlCommand{op:'lifecycle',action:'resume'}。 */
  resumePlayer: (id: string): Promise<unknown> => post(`/players/${pid(id)}/resume`),
  /** 断开世界连接（进程与 AI 保留）→ relay ControlCommand{op:'world',action:'disconnect'}。 */
  worldDisconnect: (id: string): Promise<unknown> => post(`/players/${pid(id)}/world/disconnect`),
  /** 重连世界 → relay ControlCommand{op:'world',action:'connect'}。 */
  worldConnect: (id: string): Promise<unknown> => post(`/players/${pid(id)}/world/connect`),

  /** 累计统计；null = Runtime 尚未上报。 */
  async getStats(id: string): Promise<PlayerStats | null> {
    const raw = await request<unknown>(`/players/${pid(id)}/stats`);
    return normalizePlayerStats(raw);
  },

  async getTokenUsage(id: string): Promise<PlayerTokenUsage | null> {
    const raw = await request<unknown>(`/players/${pid(id)}/token-usage`);
    return normalizePlayerTokenUsage(raw);
  },

  /** ?purge=true：连玩家数据目录一并删除（与确认弹窗「数据目录将一并删除」文案一致）。 */
  deletePlayer: (id: string): Promise<unknown> =>
    request(`/players/${pid(id)}?purge=true`, { method: "DELETE" }),

  /** 请求体字段名是 text（服务端收到后才转为 ControlCommand 的 nl 下发）。 */
  sendCommand: (id: string, text: string): Promise<unknown> =>
    post(`/players/${pid(id)}/command`, { text }),

  sendChat: (id: string, text: string): Promise<unknown> =>
    post(`/players/${pid(id)}/chat`, { text }),

  async getTraces(id: string): Promise<TraceItem[]> {
    const raw = await request<unknown>(`/players/${pid(id)}/traces`);
    return toArray(raw)
      .map(normalizeTrace)
      .filter((t): t is TraceItem => t !== null);
  },
};

// ── WS 客户端（docs/11.3：subscribe / seq 补投 / resync_required / 自动重连）──

export type WsStatus = "connecting" | "open" | "closed";

export interface WsEvent {
  kind: "event" | "resync";
  channel: string;
  ts: number;
  seq: number;
  payload: unknown;
}

type EventListener = (ev: WsEvent) => void;
type StatusListener = (s: WsStatus) => void;

export function defaultWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${API_BASE}/ws`;
}

/**
 * 多路复用 WS：一条连接订阅多玩家多频道；频道按引用计数管理
 * （列表页与详情页可各自 subscribe/unsubscribe 同一频道互不干扰）。
 * 与 control-plane ws.ts 的实际协议对齐：客户端只有两种消息——
 * {type:'subscribe',channels} 与逐频道的 {type:'resume',channel,lastSeq}；
 * 服务端没有 unsubscribe 消息，退订只做本地引用计数与事件过滤。
 * 重连/重订阅时对已知 lastSeq 的频道发 resume 请求补投；收到
 * resync_required 时清 seq 并以 kind:'resync' 通知监听者重拉快照。
 */
export class WsClient {
  private ws: WebSocket | null = null;
  private readonly refCounts = new Map<string, number>();
  private readonly lastSeq = new Map<string, number>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly statusListeners = new Set<StatusListener>();
  private reconnectDelayMs = 1_000;
  private reconnectTimer: number | null = null;
  private stopped = true;
  private currentStatus: WsStatus = "closed";

  constructor(private readonly url: string) {}

  get status(): WsStatus {
    return this.currentStatus;
  }

  connect(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  close(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws !== null) ws.close();
    this.setStatus("closed");
  }

  subscribe(channels: readonly string[]): void {
    const fresh: string[] = [];
    for (const c of channels) {
      const n = this.refCounts.get(c) ?? 0;
      this.refCounts.set(c, n + 1);
      if (n === 0) fresh.push(c);
    }
    if (fresh.length > 0 && this.isOpen()) this.sendSubscriptions(fresh);
  }

  /**
   * 本地退订：服务端协议没有 unsubscribe 消息（发了只会收 ws.bad-message），
   * 因此只减引用计数；该频道后续事件在 handleMessage 里过滤不上抛，
   * 但 lastSeq 仍持续跟踪，便于重新订阅时无缝 resume。
   */
  unsubscribe(channels: readonly string[]): void {
    for (const c of channels) {
      const n = this.refCounts.get(c) ?? 0;
      if (n <= 1) this.refCounts.delete(c);
      else this.refCounts.set(c, n - 1);
    }
  }

  onEvent(fn: EventListener): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    fn(this.currentStatus);
    return () => this.statusListeners.delete(fn);
  }

  private isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  private open(): void {
    this.setStatus("connecting");
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectDelayMs = 1_000;
      this.setStatus("open");
      const all = [...this.refCounts.keys()];
      if (all.length > 0) this.sendSubscriptions(all);
    };
    ws.onmessage = (e: MessageEvent) => {
      if (this.ws === ws) this.handleMessage(e.data as unknown);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setStatus("closed");
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      ws.close();
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) this.open();
    }, this.reconnectDelayMs);
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 15_000);
  }

  /**
   * 按服务端实际协议（control-plane ws.ts ClientMsgSchema）发起订阅：
   *  - 已知 lastSeq 的频道逐条发 {type:'resume', channel, lastSeq}——服务端会
   *    把该频道加入订阅并在缓存窗口内补投缺失事件，缺口过大则回 resync_required；
   *  - 其余频道合并为一条 {type:'subscribe', channels}。
   */
  private sendSubscriptions(channels: readonly string[]): void {
    const noSeq: string[] = [];
    for (const c of channels) {
      const s = this.lastSeq.get(c);
      if (s !== undefined) this.send({ type: "resume", channel: c, lastSeq: s });
      else noSeq.push(c);
    }
    if (noSeq.length > 0) this.send({ type: "subscribe", channels: noSeq });
  }

  private send(msg: unknown): void {
    if (this.isOpen()) this.ws?.send(JSON.stringify(msg));
  }

  private handleMessage(data: unknown): void {
    if (typeof data !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return; // 非法 JSON：按协议纪律丢弃
    }
    const rec = asRecord(parsed);
    if (rec === null) return;
    const type = rec["type"];
    const channel = str(rec["channel"]);
    if (type === "event" && channel !== undefined) {
      const seq = num(rec["seq"]);
      if (seq === undefined) return;
      const prev = this.lastSeq.get(channel);
      if (prev === undefined || seq > prev) this.lastSeq.set(channel, seq);
      // 本地已退订的频道（服务端不支持退订，仍会推送）：只跟踪 seq，不上抛
      if (!this.refCounts.has(channel)) return;
      this.emit({
        kind: "event",
        channel,
        ts: num(rec["ts"]) ?? Date.now(),
        seq,
        payload: rec["payload"],
      });
    } else if (type === "resync_required" && channel !== undefined) {
      this.lastSeq.delete(channel);
      if (!this.refCounts.has(channel)) return;
      this.emit({ kind: "resync", channel, ts: Date.now(), seq: -1, payload: rec["snapshot"] });
    }
  }

  private emit(ev: WsEvent): void {
    for (const fn of this.eventListeners) fn(ev);
  }

  private setStatus(s: WsStatus): void {
    if (this.currentStatus === s) return;
    this.currentStatus = s;
    for (const fn of this.statusListeners) fn(s);
  }
}

export const playerChannel = (
  id: string,
  kind: "state" | "traces" | "events" | "logs" | "stats" | "cost",
): string => `player:${id}:${kind}`;
