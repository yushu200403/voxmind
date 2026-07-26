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
    expect(cfg.model.defaults.timeoutMs).toBe(60000);
    expect(cfg.telemetry.decisionTraceLimitPerPlayer).toBe(200);
    expect(cfg.gatekeeper.minDecisionIntervalMs).toBe(2000);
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
});

describe("overrides 层顺序", () => {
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
