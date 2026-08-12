/**
 * 成就广播解析验收：chat/serverMessage 归一化事件 → perception.advancement.made。
 * 覆盖：英文三型（advancement/goal/challenge）、中文三型（进度/目标/挑战 + [] 与【】）、
 * § 色码剥离、服务器前缀、用户名大小写不敏感、他人成就不触发、同 title 去重、
 * 未注入 selfUsername 时不解析。
 */
import { describe, expect, it } from "vitest";
import type { NormalizedMcEvent, VoxEvent } from "@voxmind/core";
import {
  ManualClock,
  createEventBus,
  createIdGenerator,
  noopLogger,
  seededRng,
} from "@voxmind/core";
import type { IWorldSource } from "@voxmind/mc-adapter";
import { createFakeAdapter } from "@voxmind/mc-adapter";
import { createPerception } from "../src/index";

function setup(selfUsername?: string): {
  serverMessage: (text: string) => void;
  chat: (username: string, text: string) => void;
  made: () => Array<{ title: string }>;
} {
  const clock = new ManualClock(0);
  const { adapter } = createFakeAdapter();
  const eventCbs = new Set<(e: NormalizedMcEvent) => void>();
  const source: IWorldSource = {
    onState: (cb) => adapter.world.onState(cb),
    onEvent: (cb) => {
      eventCbs.add(cb);
      return () => {
        eventCbs.delete(cb);
      };
    },
    view: () => adapter.world.view(),
  };
  const events: VoxEvent[] = [];
  const bus = createEventBus({ clock, idGen: createIdGenerator(clock, seededRng(7)) });
  bus.subscribePrefix("perception.", (e) => {
    events.push(e);
  });
  const perception = createPerception({
    source,
    bus,
    clock,
    logger: noopLogger,
    owners: ["Owner"],
    ...(selfUsername !== undefined ? { selfUsername } : {}),
  });
  perception.start();
  return {
    serverMessage: (text) => {
      for (const cb of [...eventCbs]) cb({ kind: "serverMessage", text, ts: clock.now() });
    },
    chat: (username, text) => {
      for (const cb of [...eventCbs]) cb({ kind: "chat", username, text, ts: clock.now() });
    },
    made: () =>
      events
        .filter((e) => e.type === "perception.advancement.made")
        .map((e) => e.payload as { title: string }),
  };
}

describe("perception · 成就广播解析", () => {
  it("英文三型 serverMessage（含 § 色码与 [Server] 前缀）→ advancement.made", () => {
    const ctx = setup("VoxMind");
    ctx.serverMessage("§e§lVoxMind has made the advancement §a[Stone Age]§r");
    ctx.serverMessage("VoxMind has reached the goal [Hot Stuff]");
    ctx.serverMessage("[Server] VoxMind has completed the challenge [Cover Me in Debris]");
    expect(ctx.made().map((p) => p.title)).toEqual([
      "Stone Age",
      "Hot Stuff",
      "Cover Me in Debris",
    ]);
  });

  it("中文三型（进度/目标/挑战；[] 与【】括号）→ advancement.made", () => {
    const ctx = setup("VoxMind");
    ctx.serverMessage("VoxMind 取得了进度 [石器时代]");
    ctx.serverMessage("VoxMind达成了目标【热腾腾的】");
    ctx.serverMessage("§6VoxMind 完成了挑战 【降落魔栗】");
    expect(ctx.made().map((p) => p.title)).toEqual(["石器时代", "热腾腾的", "降落魔栗"]);
  });

  it("用户名大小写不敏感匹配 selfUsername", () => {
    const ctx = setup("VoxMind");
    ctx.serverMessage("voxmind has made the advancement [Getting Wood]");
    expect(ctx.made()).toEqual([{ title: "Getting Wood" }]);
  });

  it("他人成就不触发", () => {
    const ctx = setup("VoxMind");
    ctx.serverMessage("Steve has made the advancement [Stone Age]");
    ctx.serverMessage("Alex 取得了进度 [石器时代]");
    expect(ctx.made()).toHaveLength(0);
  });

  it("同 title 去重：重复广播只发一次", () => {
    const ctx = setup("VoxMind");
    ctx.serverMessage("VoxMind has made the advancement [Stone Age]");
    ctx.serverMessage("VoxMind has made the advancement [Stone Age]");
    ctx.chat("Server", "VoxMind has made the advancement [Stone Age]");
    expect(ctx.made()).toHaveLength(1);
  });

  it("chat 通道转发的成就广播同样识别", () => {
    const ctx = setup("VoxMind");
    ctx.chat("Server", "VoxMind has made the advancement [Diamonds!]");
    expect(ctx.made()).toEqual([{ title: "Diamonds!" }]);
  });

  it("未注入 selfUsername 时不解析成就", () => {
    const ctx = setup();
    ctx.serverMessage("VoxMind has made the advancement [Stone Age]");
    expect(ctx.made()).toHaveLength(0);
  });
});
