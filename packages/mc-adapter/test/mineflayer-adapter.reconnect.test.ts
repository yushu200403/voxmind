import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { Bot, BotOptions } from "mineflayer";
import { Vec3 } from "vec3";
import { immediateSleeper } from "@voxmind/core";
import type { WorldStateBatch } from "@voxmind/core";
import {
  createMineflayerAdapter,
  stopPathfinderNow,
  type MineflayerAdapterOpts,
} from "@voxmind/mc-adapter";

const cfg = {
  host: "127.0.0.1",
  port: 25565,
  username: "VoxMindTest",
  auth: "offline" as const,
  version: "1.21.1" as const,
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const failedBot = (message: string): Bot => {
  const bot = new EventEmitter();
  queueMicrotask(() => bot.emit("error", new Error(message)));
  return bot as unknown as Bot;
};

const readyBot = (): Bot => {
  const bot = new EventEmitter() as EventEmitter & {
    loadPlugin: () => void;
    pathfinder: { setMovements: () => void; stop: () => void; setGoal: () => void };
    quit: () => void;
  };
  bot.loadPlugin = () => {};
  bot.pathfinder = { setMovements: () => {}, stop: () => {}, setGoal: () => {} };
  bot.quit = () => {};
  queueMicrotask(() => bot.emit("spawn"));
  return bot as unknown as Bot;
};

const statefulReadyBot = (): Bot => {
  const bot = readyBot();
  const entity = {
    id: 1,
    position: new Vec3(2, 64, 3),
    velocity: new Vec3(0, 0, 0),
    yaw: 0,
    pitch: 0,
    onGround: true,
    effects: {},
  };
  Object.assign(bot, {
    entity,
    entities: { 1: entity },
    health: 20,
    food: 14,
    foodSaturation: 3,
    oxygenLevel: 300,
    experience: { level: 2 },
    game: { gameMode: "survival", dimension: "overworld" },
    isSleeping: false,
    heldItem: null,
    inventory: {
      slots: [],
      items: () => [],
      emptySlotCount: () => 36,
    },
    getEquipmentDestSlot: () => 0,
    blockAt: () => null,
    time: { timeOfDay: 1000 },
    thunderState: 0,
    isRaining: false,
    registry: { effects: {}, entitiesByName: {} },
  });
  return bot;
};

const factory = (fn: (options: BotOptions) => Bot): NonNullable<MineflayerAdapterOpts["botFactory"]> => fn;

describe("MineflayerAdapter · 初次连接失败后的重连", () => {
  it("先置 pathfinder stop 标志再清目标，避免下一次导航误收迟到的 path_stop", () => {
    const calls: string[] = [];
    stopPathfinderNow({
      stop: () => calls.push("stop"),
      setGoal: () => calls.push("setGoal"),
    });
    expect(calls).toEqual(["stop", "setGoal"]);
  });

  it("spawn 后先发布首个完整状态批，再暴露 connected", async () => {
    const adapter = createMineflayerAdapter({
      botFactory: factory(statefulReadyBot),
      reconnect: { enabled: false },
    });
    const batches: WorldStateBatch[] = [];
    let batchesSeenAtConnected = -1;
    adapter.world.onState((batch) => batches.push(batch));
    adapter.lifecycle.onConnected(() => {
      batchesSeenAtConnected = batches.length;
    });

    const result = await adapter.lifecycle.connect(cfg);

    expect(result.ok).toBe(true);
    expect(batchesSeenAtConnected).toBe(1);
    expect(batches[0]).toMatchObject({
      self: { health: 20, food: 14, position: { x: 2, y: 64, z: 3 } },
      inventory: { items: [] },
      env: { phase: "day", dimension: "overworld" },
    });
    await adapter.lifecycle.disconnect();
  });

  it("首次握手失败后继续退避尝试，并在服务器恢复时回到 connected", async () => {
    let attempts = 0;
    const adapter = createMineflayerAdapter({
      botFactory: factory(() => {
        attempts += 1;
        return attempts === 1 ? failedBot("ECONNRESET") : readyBot();
      }),
      sleeper: immediateSleeper,
      reconnect: { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0 },
    });
    let connected = 0;
    adapter.lifecycle.onConnected(() => {
      connected += 1;
    });

    const first = await adapter.lifecycle.connect(cfg);
    expect(first.ok).toBe(false);
    await flush();

    expect(attempts).toBe(2);
    expect(connected).toBe(1);
    expect(adapter.lifecycle.status()).toBe("connected");
    await adapter.lifecycle.disconnect();
  });

  it("手动断开会取消等待中的重连，不创建新 bot", async () => {
    let attempts = 0;
    const waiters: Array<() => void> = [];
    const adapter = createMineflayerAdapter({
      botFactory: factory(() => {
        attempts += 1;
        return failedBot("ECONNRESET");
      }),
      sleeper: () =>
        new Promise<void>((resolve) => {
          waiters.push(resolve);
        }),
      reconnect: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 },
    });

    const first = await adapter.lifecycle.connect(cfg);
    expect(first.ok).toBe(false);
    expect(attempts).toBe(1);
    expect(waiters).toHaveLength(1);

    await adapter.lifecycle.disconnect();
    waiters[0]?.();
    await flush();

    expect(attempts).toBe(1);
    expect(adapter.lifecycle.status()).toBe("disconnected");
  });

  it("迟到的旧 bot spawn 不会覆盖已恢复连接状态", async () => {
    let attempts = 0;
    let stale: EventEmitter | null = null;
    const adapter = createMineflayerAdapter({
      botFactory: factory(() => {
        attempts += 1;
        if (attempts === 1) {
          const bot = new EventEmitter();
          stale = bot;
          queueMicrotask(() => bot.emit("error", new Error("ECONNRESET")));
          return bot as unknown as Bot;
        }
        return readyBot();
      }),
      sleeper: immediateSleeper,
      reconnect: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    });

    const first = await adapter.lifecycle.connect(cfg);
    expect(first.ok).toBe(false);
    await flush();
    expect(adapter.lifecycle.status()).toBe("connected");

    const staleBot = stale as EventEmitter | null;
    staleBot?.emit("spawn");
    staleBot?.emit("end", "迟到的旧连接结束");
    expect(adapter.lifecycle.status()).toBe("connected");
    await adapter.lifecycle.disconnect();
  });
});
