/**
 * 分层加载：默认 → 全局文件 → 环境变量 → 覆盖层；热更走 IConfigStore.update。
 * @doc docs/12-persistence-config.md#1241-分层合并
 */
import { existsSync, readFileSync } from "node:fs";
import type { Result, Unsub } from "@voxmind/core";
import { domainError, err, ok } from "@voxmind/core";
import {
  AppConfigSchema,
  type AppConfig,
  type IConfigStore,
  type LoadConfigOptions,
} from "./contracts";

/** 环境变量别名表：VOXMIND_<别名> → 配置路径。 */
const ENV_ALIASES: Record<string, { path: string[]; kind: "string" | "number" | "boolean" }> = {
  SERVER_HOST: { path: ["server", "host"], kind: "string" },
  SERVER_PORT: { path: ["server", "port"], kind: "number" },
  SERVER_USERNAME: { path: ["server", "username"], kind: "string" },
  SERVER_AUTH: { path: ["server", "auth"], kind: "string" },
  API_PORT: { path: ["control", "apiPort"], kind: "number" },
  BIND_HOST: { path: ["control", "bindHost"], kind: "string" },
  DATA_DIR: { path: ["control", "dataDir"], kind: "string" },
  LOG_LEVEL: { path: ["telemetry", "logLevel"], kind: "string" },
  PLAYER_LANG: { path: ["player", "lang"], kind: "string" },
  HOSTILE_OBSERVE_RADIUS: { path: ["gatekeeper", "hostileObserveRadius"], kind: "number" },
  HOSTILE_DANGER_RADIUS: { path: ["gatekeeper", "hostileDangerRadius"], kind: "number" },
  HOSTILE_URGENT_RADIUS: { path: ["gatekeeper", "hostileUrgentRadius"], kind: "number" },
  HOSTILE_LEAVE_RADIUS: { path: ["gatekeeper", "hostileLeaveRadius"], kind: "number" },
  HOSTILE_DISTANCE_HYSTERESIS: { path: ["gatekeeper", "hostileDistanceHysteresis"], kind: "number" },
  HOSTILE_DANGER_COUNT: { path: ["gatekeeper", "hostileDangerCount"], kind: "number" },
  HOSTILE_URGENT_COUNT: { path: ["gatekeeper", "hostileUrgentCount"], kind: "number" },
  DROWNING_AIR_THRESHOLD: { path: ["gatekeeper", "drowningAirThreshold"], kind: "number" },
  TRIGGER_TICK_MS: { path: ["gatekeeper", "schedulerTickMs"], kind: "number" },
  TRIGGER_P1_DEBOUNCE_MS: { path: ["gatekeeper", "p1DebounceMs"], kind: "number" },
  TRIGGER_P1_MAX_WAIT_MS: { path: ["gatekeeper", "p1MaxWaitMs"], kind: "number" },
  TRIGGER_P2_DEBOUNCE_MS: { path: ["gatekeeper", "p2DebounceMs"], kind: "number" },
  TRIGGER_P2_MAX_WAIT_MS: { path: ["gatekeeper", "p2MaxWaitMs"], kind: "number" },
  TRIGGER_P3_DEBOUNCE_MS: { path: ["gatekeeper", "p3DebounceMs"], kind: "number" },
  TRIGGER_P3_MAX_WAIT_MS: { path: ["gatekeeper", "p3MaxWaitMs"], kind: "number" },
  TRIGGER_MAX_SITUATIONS: { path: ["gatekeeper", "maxSituations"], kind: "number" },
  TRIGGER_CALLS_PER_MINUTE: { path: ["gatekeeper", "situationCallsPerMinute"], kind: "number" },
  TRIGGER_BURST: { path: ["gatekeeper", "situationBurst"], kind: "number" },
  MODEL_TOKENS_PER_HOUR: { path: ["model", "budgets", "perPlayerPerHourTokens"], kind: "number" },
  AGENT_MAX_TOOL_STEPS: { path: ["cognition", "maxToolSteps"], kind: "number" },
  AGENT_MAX_MODEL_ROUNDS: { path: ["cognition", "maxModelRounds"], kind: "number" },
  AGENT_DECISION_TIMEOUT_SEC: { path: ["cognition", "decisionTimeoutSec"], kind: "number" },
  AGENT_MAX_INPUT_TOKENS: { path: ["cognition", "maxDecisionTokens"], kind: "number" },
  AGENT_OUTPUT_RESERVE_TOKENS: {
    path: ["cognition", "decisionOutputReserveTokens"],
    kind: "number",
  },
  RESEARCH_MAX_TOOL_STEPS: { path: ["cognition", "researchMaxToolSteps"], kind: "number" },
  RESEARCH_MAX_MODEL_ROUNDS: { path: ["cognition", "researchMaxModelRounds"], kind: "number" },
  REFLEX_POLICY_ENABLED: { path: ["cognition", "reflexPolicyEnabled"], kind: "boolean" },
  REFLEX_POLICY_DEBOUNCE_MS: { path: ["cognition", "reflexPolicyDebounceMs"], kind: "number" },
  REFLEX_POLICY_MIN_INTERVAL_SEC: {
    path: ["cognition", "reflexPolicyMinIntervalSec"],
    kind: "number",
  },
  REFLEX_POLICY_TTL_SEC: { path: ["cognition", "reflexPolicyTtlSec"], kind: "number" },
  REFLEX_WATER_BREATHING_SAFETY_TICKS: {
    path: ["cognition", "reflexPolicyWaterBreathingSafetyTicks"],
    kind: "number",
  },
  REFLEX_EMERGENCY_AIR: { path: ["cognition", "reflexPolicyEmergencyAir"], kind: "number" },
  REFLEX_COMBAT_HARD_MIN_HEALTH: {
    path: ["cognition", "reflexPolicyHardMinHealth"],
    kind: "number",
  },
  REFLEX_COMBAT_HARD_MAX_HOSTILES: {
    path: ["cognition", "reflexPolicyHardMaxHostiles"],
    kind: "number",
  },
  REFLEX_COMBAT_MAX_ATTACKS: {
    path: ["cognition", "reflexPolicyCombatMaxAttacks"],
    kind: "number",
  },
  REFLEX_COMBAT_TIMEOUT_SEC: {
    path: ["cognition", "reflexPolicyCombatTimeoutSec"],
    kind: "number",
  },
  AGENT_WAIT_BACKOFF_START_COUNT: {
    path: ["cognition", "unconditionalWaitBackoffStartCount"],
    kind: "number",
  },
  AGENT_WAIT_BACKOFF_MULTIPLIER: {
    path: ["cognition", "unconditionalWaitBackoffMultiplier"],
    kind: "number",
  },
  AGENT_WAIT_BACKOFF_MAX_SEC: {
    path: ["cognition", "unconditionalWaitBackoffMaxSec"],
    kind: "number",
  },
  ALLOW_SERVER_COMMANDS: { path: ["cognition", "allowServerCommands"], kind: "boolean" },
  MEMORY_RECENT_HISTORY_LIMIT: { path: ["memory", "recentHistoryLimit"], kind: "number" },
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 深合并：对象递归、数组与标量整体替换。 */
export function deepMerge(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) return patch === undefined ? base : patch;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

function setPath(target: Record<string, unknown>, path: string[], value: unknown): void {
  let cur = target;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i] as string;
    if (!isPlainObject(cur[seg])) cur[seg] = {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[path[path.length - 1] as string] = value;
}

function envOverlay(env: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [alias, spec] of Object.entries(ENV_ALIASES)) {
    const raw = env[`VOXMIND_${alias}`];
    if (raw === undefined || raw === "") continue;
    const value =
      spec.kind === "number"
        ? Number(raw)
        : spec.kind === "boolean"
          ? raw === "true" || raw === "1"
            ? true
            : raw === "false" || raw === "0"
              ? false
              : raw
          : raw;
    if (spec.kind === "number" && !Number.isFinite(value as number)) continue;
    setPath(out, spec.path, value);
  }
  return out;
}

export function loadConfig(opts: LoadConfigOptions = {}): Result<IConfigStore> {
  let merged: unknown = {};

  if (opts.globalFile !== undefined) {
    if (existsSync(opts.globalFile)) {
      try {
        merged = deepMerge(merged, JSON.parse(readFileSync(opts.globalFile, "utf8")));
      } catch (e) {
        return err(
          domainError("config.bad-file", `cannot parse config file ${opts.globalFile}`, {
            cause: e,
          }),
        );
      }
    }
  }

  merged = deepMerge(merged, envOverlay(opts.env ?? process.env));

  for (const layer of opts.overrides ?? []) {
    merged = deepMerge(merged, layer);
  }

  const parsed = AppConfigSchema.safeParse(merged);
  if (!parsed.success) {
    return err(
      domainError("config.invalid", parsed.error.message, {
        meta: { issues: parsed.error.issues },
      }),
    );
  }

  return ok(createConfigStore(parsed.data, merged));
}

function createConfigStore(initial: AppConfig, initialRaw: unknown): IConfigStore {
  let cfg = initial;
  let raw = initialRaw;
  const subs = new Set<(c: AppConfig) => void>();

  return {
    current: () => cfg,
    update(patch: unknown): Result<AppConfig> {
      const candidateRaw = deepMerge(raw, patch);
      const parsed = AppConfigSchema.safeParse(candidateRaw);
      if (!parsed.success) {
        return err(
          domainError("config.invalid-patch", parsed.error.message, {
            meta: { issues: parsed.error.issues },
          }),
        );
      }
      cfg = parsed.data;
      raw = candidateRaw;
      for (const cb of [...subs]) cb(cfg);
      return ok(cfg);
    },
    subscribe(cb: (c: AppConfig) => void): Unsub {
      subs.add(cb);
      return () => subs.delete(cb);
    },
  };
}
