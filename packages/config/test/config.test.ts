/**
 * @voxmind/config 测试：分层加载（默认/文件/env/overrides）、热更 update、deepMerge。
 * @doc docs/12-persistence-config.md#124-配置系统分层--校验--热更必须
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Result } from "@voxmind/core";
import { deepMerge, loadConfig, type AppConfig, type IConfigStore } from "@voxmind/config";

function unwrap<T>(r: Result<T>): T {
  if (!r.ok) throw new Error(`expected ok, got err: ${JSON.stringify(r.error)}`);
  return r.value;
}

/** 统一传 env: {}，避免机器上的真实 VOXMIND_* 环境变量污染测试。 */
function load(opts: Parameters<typeof loadConfig>[0] = {}): IConfigStore {
  return unwrap(loadConfig({ env: {}, ...opts }));
}

const tmpDirs: string[] = [];
function makeTmpFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "voxmind-config-test-"));
  tmpDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, content, "utf8");
  return file;
}

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("默认层", () => {
  it("空输入得到全默认值（含 .prefault 嵌套 section 默认）", () => {
    const cfg = load().current();
    expect(cfg.server.port).toBe(25565);
    expect(cfg.server.host).toBe("127.0.0.1");
    expect(cfg.server.auth).toBe("offline");
    expect(cfg.server.version).toBe("1.21.1");
    expect(cfg.model.budgets.perPlayerPerHourUsd).toBe(2.0);
    expect(cfg.model.budgets.perPlayerPerHourTokens).toBe(2_400_000);
    expect(cfg.model.defaults.timeoutMs).toBe(60000);
    expect(cfg.telemetry.decisionTraceLimitPerPlayer).toBe(200);
    expect(cfg.gatekeeper.minDecisionIntervalMs).toBe(2000);
    expect(cfg.gatekeeper.hostileObserveRadius).toBe(32);
    expect(cfg.gatekeeper.hostileDangerRadius).toBe(20);
    expect(cfg.gatekeeper.hostileUrgentRadius).toBe(12);
    expect(cfg.gatekeeper.hostileLeaveRadius).toBe(40);
    expect(cfg.gatekeeper.drowningAirThreshold).toBe(180);
    expect(cfg.gatekeeper.schedulerTickMs).toBe(100);
    expect(cfg.gatekeeper.p1MaxWaitMs).toBe(300);
    expect(cfg.gatekeeper.situationCallsPerMinute).toBe(12);
    expect(cfg.cognition.maxToolSteps).toBe(3);
    expect(cfg.cognition.maxModelRounds).toBe(4);
    expect(cfg.cognition.decisionTimeoutSec).toBe(40);
    expect(cfg.cognition.decisionOutputReserveTokens).toBe(1536);
    expect(cfg.cognition.researchMaxToolSteps).toBe(2);
    expect(cfg.cognition.researchMaxModelRounds).toBe(3);
    expect(cfg.cognition.reflexPolicyEnabled).toBe(true);
    expect(cfg.cognition.reflexPolicyDebounceMs).toBe(5000);
    expect(cfg.cognition.reflexPolicyMinIntervalSec).toBe(60);
    expect(cfg.cognition.reflexPolicyTtlSec).toBe(300);
    expect(cfg.cognition.reflexPolicyWaterBreathingSafetyTicks).toBe(200);
    expect(cfg.cognition.reflexPolicyEmergencyAir).toBe(60);
    expect(cfg.cognition.reflexPolicyHardMinHealth).toBe(10);
    expect(cfg.cognition.reflexPolicyHardMaxHostiles).toBe(2);
    expect(cfg.cognition.reflexPolicyCombatMaxAttacks).toBe(6);
    expect(cfg.cognition.reflexPolicyCombatTimeoutSec).toBe(10);
    expect(cfg.cognition.unconditionalWaitBackoffStartCount).toBe(2);
    expect(cfg.cognition.unconditionalWaitBackoffMultiplier).toBe(2);
    expect(cfg.cognition.unconditionalWaitBackoffMaxSec).toBe(120);
    expect(cfg.cognition.allowServerCommands).toBe(false);
    expect(cfg.memory.recentHistoryLimit).toBe(32);
    expect(cfg.player.owners).toEqual([]);
    expect(cfg.control.apiPort).toBe(7860);
  });

  it("部分嵌套输入时，同 section 其余字段仍取默认", () => {
    const cfg = load({ overrides: [{ server: { host: "0.0.0.0" } }] }).current();
    expect(cfg.server.host).toBe("0.0.0.0");
    expect(cfg.server.port).toBe(25565); // 兄弟字段默认仍在
  });
});

describe("全局文件层", () => {
  it("临时 JSON 文件里的值生效", () => {
    const file = makeTmpFile("config.json", JSON.stringify({ server: { host: "192.168.1.5" } }));
    const cfg = load({ globalFile: file }).current();
    expect(cfg.server.host).toBe("192.168.1.5");
    expect(cfg.server.port).toBe(25565); // 未写的字段用默认
  });

  it("模型端点能力覆盖被完整保留", () => {
    const file = makeTmpFile(
      "model-capabilities.json",
      JSON.stringify({
        model: {
          endpoints: {
            zen: {
              baseUrl: "https://example.test/v1",
              capabilities: {
                jsonMode: false,
                reasoningEffort: false,
                forcedToolChoice: false,
              },
            },
          },
        },
      }),
    );

    expect(load({ globalFile: file }).current().model.endpoints["zen"]?.capabilities).toEqual({
      jsonMode: false,
      reasoningEffort: false,
      forcedToolChoice: false,
    });
  });

  it("文件不存在则静默跳过", () => {
    const cfg = load({ globalFile: join(tmpdir(), "voxmind-no-such-file.json") }).current();
    expect(cfg.server.host).toBe("127.0.0.1");
  });

  it("文件内容非法 JSON 返回 err（config.bad-file）", () => {
    const file = makeTmpFile("bad.json", "{ not json !!!");
    const r = loadConfig({ globalFile: file, env: {} });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("config.bad-file");
  });
});

describe("环境变量层", () => {
  it("VOXMIND_SERVER_PORT 覆盖且转为 number", () => {
    const cfg = load({ env: { VOXMIND_SERVER_PORT: "25570" } }).current();
    expect(cfg.server.port).toBe(25570);
    expect(typeof cfg.server.port).toBe("number");
  });

  it("非法数字被忽略，保留默认值", () => {
    const cfg = load({ env: { VOXMIND_SERVER_PORT: "abc" } }).current();
    expect(cfg.server.port).toBe(25565);
  });

  it("空字符串被忽略", () => {
    const cfg = load({ env: { VOXMIND_SERVER_HOST: "" } }).current();
    expect(cfg.server.host).toBe("127.0.0.1");
  });

  it("env 层覆盖文件层", () => {
    const file = makeTmpFile("config.json", JSON.stringify({ server: { port: 25001 } }));
    const cfg = load({ globalFile: file, env: { VOXMIND_SERVER_PORT: "25002" } }).current();
    expect(cfg.server.port).toBe(25002);
  });

  it("服务器命令闸门与记忆窗口可由环境变量覆盖", () => {
    const cfg = load({
      env: {
        VOXMIND_ALLOW_SERVER_COMMANDS: "true",
        VOXMIND_MEMORY_RECENT_HISTORY_LIMIT: "28",
      },
    }).current();
    expect(cfg.cognition.allowServerCommands).toBe(true);
    expect(cfg.memory.recentHistoryLimit).toBe(28);
  });

  it("模型成本与认知往返护栏可由环境变量覆盖", () => {
    const cfg = load({
      env: {
        VOXMIND_MODEL_TOKENS_PER_HOUR: "3000000",
        VOXMIND_AGENT_MAX_TOOL_STEPS: "2",
        VOXMIND_AGENT_MAX_MODEL_ROUNDS: "3",
        VOXMIND_AGENT_DECISION_TIMEOUT_SEC: "35",
        VOXMIND_AGENT_MAX_INPUT_TOKENS: "30000",
        VOXMIND_AGENT_OUTPUT_RESERVE_TOKENS: "1200",
        VOXMIND_RESEARCH_MAX_TOOL_STEPS: "1",
        VOXMIND_RESEARCH_MAX_MODEL_ROUNDS: "2",
        VOXMIND_AGENT_WAIT_BACKOFF_START_COUNT: "3",
        VOXMIND_AGENT_WAIT_BACKOFF_MULTIPLIER: "1.5",
        VOXMIND_AGENT_WAIT_BACKOFF_MAX_SEC: "180",
      },
    }).current();
    expect(cfg.model.budgets.perPlayerPerHourTokens).toBe(3_000_000);
    expect(cfg.cognition.maxToolSteps).toBe(2);
    expect(cfg.cognition.maxModelRounds).toBe(3);
    expect(cfg.cognition.decisionTimeoutSec).toBe(35);
    expect(cfg.cognition.maxDecisionTokens).toBe(30_000);
    expect(cfg.cognition.decisionOutputReserveTokens).toBe(1200);
    expect(cfg.cognition.researchMaxToolSteps).toBe(1);
    expect(cfg.cognition.researchMaxModelRounds).toBe(2);
    expect(cfg.cognition.unconditionalWaitBackoffStartCount).toBe(3);
    expect(cfg.cognition.unconditionalWaitBackoffMultiplier).toBe(1.5);
    expect(cfg.cognition.unconditionalWaitBackoffMaxSec).toBe(180);
  });

  it("低频反射策略的成本与安全护栏可由环境变量覆盖", () => {
    const cfg = load({
      env: {
        VOXMIND_REFLEX_POLICY_ENABLED: "false",
        VOXMIND_REFLEX_POLICY_DEBOUNCE_MS: "3000",
        VOXMIND_REFLEX_POLICY_MIN_INTERVAL_SEC: "90",
        VOXMIND_REFLEX_POLICY_TTL_SEC: "420",
        VOXMIND_REFLEX_WATER_BREATHING_SAFETY_TICKS: "260",
        VOXMIND_REFLEX_EMERGENCY_AIR: "75",
        VOXMIND_REFLEX_COMBAT_HARD_MIN_HEALTH: "12",
        VOXMIND_REFLEX_COMBAT_HARD_MAX_HOSTILES: "1",
        VOXMIND_REFLEX_COMBAT_MAX_ATTACKS: "4",
        VOXMIND_REFLEX_COMBAT_TIMEOUT_SEC: "8",
      },
    }).current();
    expect(cfg.cognition.reflexPolicyEnabled).toBe(false);
    expect(cfg.cognition.reflexPolicyDebounceMs).toBe(3000);
    expect(cfg.cognition.reflexPolicyMinIntervalSec).toBe(90);
    expect(cfg.cognition.reflexPolicyTtlSec).toBe(420);
    expect(cfg.cognition.reflexPolicyWaterBreathingSafetyTicks).toBe(260);
    expect(cfg.cognition.reflexPolicyEmergencyAir).toBe(75);
    expect(cfg.cognition.reflexPolicyHardMinHealth).toBe(12);
    expect(cfg.cognition.reflexPolicyHardMaxHostiles).toBe(1);
    expect(cfg.cognition.reflexPolicyCombatMaxAttacks).toBe(4);
    expect(cfg.cognition.reflexPolicyCombatTimeoutSec).toBe(8);
  });

  it("拒绝反射策略 TTL 短于最小刷新间隔", () => {
    expect(
      loadConfig({
        env: {
          VOXMIND_REFLEX_POLICY_MIN_INTERVAL_SEC: "120",
          VOXMIND_REFLEX_POLICY_TTL_SEC: "60",
        },
      }).ok,
    ).toBe(false);
  });

  it("必须给主 Agent 与研究 Agent 保留最终收束轮", () => {
    expect(
      loadConfig({
        env: {
          VOXMIND_AGENT_MAX_TOOL_STEPS: "3",
          VOXMIND_AGENT_MAX_MODEL_ROUNDS: "3",
        },
      }).ok,
    ).toBe(false);
    expect(
      loadConfig({
        env: {
          VOXMIND_RESEARCH_MAX_TOOL_STEPS: "2",
          VOXMIND_RESEARCH_MAX_MODEL_ROUNDS: "2",
        },
      }).ok,
    ).toBe(false);
  });

  it("拒绝含糊的布尔值与越界记忆窗口", () => {
    expect(loadConfig({ env: { VOXMIND_ALLOW_SERVER_COMMANDS: "yes" } }).ok).toBe(false);
    expect(loadConfig({ env: { VOXMIND_MEMORY_RECENT_HISTORY_LIMIT: "24" } }).ok).toBe(false);
    expect(loadConfig({ env: { VOXMIND_MEMORY_RECENT_HISTORY_LIMIT: "51" } }).ok).toBe(false);
  });

  it("拒绝会缩短连续等待或导致过激增长的退避配置", () => {
    expect(loadConfig({ env: { VOXMIND_AGENT_WAIT_BACKOFF_MULTIPLIER: "0.9" } }).ok).toBe(false);
    expect(loadConfig({ env: { VOXMIND_AGENT_WAIT_BACKOFF_MULTIPLIER: "4.1" } }).ok).toBe(false);
    expect(loadConfig({ env: { VOXMIND_AGENT_WAIT_BACKOFF_START_COUNT: "0" } }).ok).toBe(false);
    expect(loadConfig({ env: { VOXMIND_AGENT_WAIT_BACKOFF_MAX_SEC: "0" } }).ok).toBe(false);
  });

  it("拒绝小数形式的路由 Token 预算", () => {
    expect(
      loadConfig({
        env: {},
        overrides: [
          {
            model: {
              routes: {
                main: {
                  adapter: "openai-chat-completions",
                  endpointId: "openai",
                  model: "test-model",
                  budget: { perCallTokens: 100.5 },
                },
              },
            },
          },
        ],
      }).ok,
    ).toBe(false);
  });

  it("态势距离、时间窗和调用额度可由环境变量覆盖", () => {
    const cfg = load({
      env: {
        VOXMIND_HOSTILE_OBSERVE_RADIUS: "36",
        VOXMIND_HOSTILE_DANGER_RADIUS: "22",
        VOXMIND_HOSTILE_URGENT_RADIUS: "13",
        VOXMIND_HOSTILE_LEAVE_RADIUS: "44",
        VOXMIND_DROWNING_AIR_THRESHOLD: "210",
        VOXMIND_TRIGGER_TICK_MS: "80",
        VOXMIND_TRIGGER_P1_DEBOUNCE_MS: "60",
        VOXMIND_TRIGGER_P1_MAX_WAIT_MS: "240",
        VOXMIND_TRIGGER_CALLS_PER_MINUTE: "18",
        VOXMIND_TRIGGER_BURST: "4",
      },
    }).current();
    expect(cfg.gatekeeper.hostileObserveRadius).toBe(36);
    expect(cfg.gatekeeper.hostileDangerRadius).toBe(22);
    expect(cfg.gatekeeper.hostileUrgentRadius).toBe(13);
    expect(cfg.gatekeeper.hostileLeaveRadius).toBe(44);
    expect(cfg.gatekeeper.drowningAirThreshold).toBe(210);
    expect(cfg.gatekeeper.schedulerTickMs).toBe(80);
    expect(cfg.gatekeeper.p1DebounceMs).toBe(60);
    expect(cfg.gatekeeper.p1MaxWaitMs).toBe(240);
    expect(cfg.gatekeeper.situationCallsPerMinute).toBe(18);
    expect(cfg.gatekeeper.situationBurst).toBe(4);
  });

  it("溺水阈值必须位于 1–299 air ticks", () => {
    expect(loadConfig({ env: { VOXMIND_DROWNING_AIR_THRESHOLD: "0" } }).ok).toBe(false);
    expect(loadConfig({ env: { VOXMIND_DROWNING_AIR_THRESHOLD: "300" } }).ok).toBe(false);
  });

  it("危险距离与双时间窗组合矛盾时拒绝配置", () => {
    const badRadius = loadConfig({
      env: {
        VOXMIND_HOSTILE_OBSERVE_RADIUS: "18",
        VOXMIND_HOSTILE_DANGER_RADIUS: "20",
      },
    });
    expect(badRadius.ok).toBe(false);

    const badWindow = loadConfig({
      env: {
        VOXMIND_TRIGGER_P1_DEBOUNCE_MS: "500",
        VOXMIND_TRIGGER_P1_MAX_WAIT_MS: "300",
      },
    });
    expect(badWindow.ok).toBe(false);
  });

  it.each([
    {
      env: {
        VOXMIND_HOSTILE_URGENT_RADIUS: "17",
        VOXMIND_HOSTILE_DISTANCE_HYSTERESIS: "3",
      },
      name: "紧急半径加滞回触及危险半径",
    },
    {
      env: {
        VOXMIND_HOSTILE_DANGER_RADIUS: "20",
        VOXMIND_HOSTILE_LEAVE_RADIUS: "23",
        VOXMIND_HOSTILE_DISTANCE_HYSTERESIS: "3",
      },
      name: "危险半径加滞回触及解除半径",
    },
    {
      env: {
        VOXMIND_TRIGGER_TICK_MS: "301",
        VOXMIND_TRIGGER_P1_MAX_WAIT_MS: "300",
      },
      name: "调度 tick 慢于 P1 最迟唤醒",
    },
  ])("$name 时拒绝配置", ({ env }) => {
    expect(loadConfig({ env }).ok).toBe(false);
  });
});

describe("overrides 层顺序", () => {
  it("剥离已移除的 knowledge 配置字段", () => {
    const cfg = load({
      overrides: [{ knowledge: { offlineOnly: false, kbDir: "private-kb" } }],
    }).current();
    expect(Object.prototype.hasOwnProperty.call(cfg, "knowledge")).toBe(false);
  });

  it("后层覆盖前层", () => {
    const cfg = load({
      overrides: [
        { server: { host: "1.1.1.1", port: 25001 } },
        { server: { host: "2.2.2.2" } },
      ],
    }).current();
    expect(cfg.server.host).toBe("2.2.2.2");
    expect(cfg.server.port).toBe(25001); // 前层未被后层覆盖的字段保留
  });

  it("overrides 覆盖 env 层", () => {
    const cfg = load({
      env: { VOXMIND_SERVER_PORT: "25002" },
      overrides: [{ server: { port: 25003 } }],
    }).current();
    expect(cfg.server.port).toBe(25003);
  });
});

describe("IConfigStore.update 热更", () => {
  it("合法 patch 生效且订阅者收到新配置", () => {
    const store = load();
    const seen: AppConfig[] = [];
    store.subscribe((c) => seen.push(c));
    const r = store.update({ player: { aggressiveness: 0.9 } });
    expect(r.ok).toBe(true);
    expect(store.current().player.aggressiveness).toBe(0.9);
    expect(store.current().player.mode).toBe("autonomous"); // 兄弟字段不受影响
    expect(seen).toHaveLength(1);
    expect(seen[0]?.player.aggressiveness).toBe(0.9);
  });

  it("非法 patch（decisionTraceLimitPerPlayer: 100）返回 err、旧值保留、不通知", () => {
    const store = load();
    let notified = 0;
    store.subscribe(() => notified++);
    const r = store.update({ telemetry: { decisionTraceLimitPerPlayer: 100 } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("config.invalid-patch");
    expect(store.current().telemetry.decisionTraceLimitPerPlayer).toBe(200);
    expect(notified).toBe(0);
  });

  it("非法 patch（server.port: 'abc'）返回 err 且旧值保留", () => {
    const store = load({ overrides: [{ server: { port: 25001 } }] });
    const r = store.update({ server: { port: "abc" } });
    expect(r.ok).toBe(false);
    expect(store.current().server.port).toBe(25001);
  });

  it("连续 update 基于合并后的 raw 层，之前 patch 的值保留", () => {
    const store = load();
    unwrap(store.update({ server: { host: "9.9.9.9" } }));
    unwrap(store.update({ server: { port: 25009 } }));
    expect(store.current().server.host).toBe("9.9.9.9");
    expect(store.current().server.port).toBe(25009);
  });

  it("退订后不再收到通知", () => {
    const store = load();
    let notified = 0;
    const unsub = store.subscribe(() => notified++);
    unwrap(store.update({ player: { lang: "en-US" } }));
    unsub();
    unwrap(store.update({ player: { lang: "zh-CN" } }));
    expect(notified).toBe(1);
  });
});

describe("deepMerge", () => {
  it("嵌套对象递归合并", () => {
    const out = deepMerge(
      { a: { x: 1, y: 2 }, keep: "base" },
      { a: { y: 3, z: 4 } },
    );
    expect(out).toEqual({ a: { x: 1, y: 3, z: 4 }, keep: "base" });
  });

  it("数组整体替换而非拼接", () => {
    const out = deepMerge({ list: [1, 2, 3] }, { list: [9] });
    expect(out).toEqual({ list: [9] });
  });

  it("patch 里的 undefined 字段不覆盖 base", () => {
    const out = deepMerge({ a: 1 }, { a: undefined, b: 2 });
    expect(out).toEqual({ a: 1, b: 2 });
  });

  it("标量对标量整体替换；patch 为 undefined 时保留 base", () => {
    expect(deepMerge(1, 2)).toBe(2);
    expect(deepMerge({ a: 1 }, undefined)).toEqual({ a: 1 });
  });
});
