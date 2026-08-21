/**
 * FakeAdapter（10.6.3）：可编排的纯内存 McAdapter 实现，供 perception/skills/cognition
 * 离线测试使用。契约见 ./contracts.ts。
 *
 * 语义约定（下游测试依赖，改动需同步 README 与测试）：
 * - 虚拟时间：内部从 0 开始，仅 `ctl.tick(ms)` 推进；tick 依次做三件事——
 *   1) 结算到期的延迟动作（delayNext 注入）；2) 结算已到 timeoutMs 的动作（返回 timeout 失败）；
 *   3) 发布一个全量状态批（seq 递增，含 self/entities/inventory/env）。
 * - 动作默认同步成功并写 actionLog；副作用立即生效。被 delayNext 注入延迟的动作，
 *   其副作用推迟到虚拟时间到点结算的那一刻才生效。
 * - failNext/delayNext 按动作名排队（FIFO），二者可叠加：延迟到点后返回注入的失败。
 * - 中断语义：AbortSignal 触发或 stopAll() 时，未结算的延迟动作立即以
 *   err({ reason: { kind: "unknown", detail: "aborted" }, recoverable: true }) 结算
 *   （契约的 FailureReason 无专门 aborted 枚举，Wave B 统一用 unknown/aborted 编码，
 *   Mineflayer 适配器同此约定；若下游需要机械区分可提契约变更）。
 * - 事件（incomingChat/forceKick/damageSelf…）同步立即分发，不等 tick——测试直接断言即可。
 * - craft：未注入配方表时允许任意合成（只加不减，聚焦流程）；注入后按配方增减物品、
 *   校验缺料与 requiresTable。smelt 需要 furnacePos 处存在名字含 "furnace" 的方块。
 */
import type {
  ActFailure,
  ActOk,
  ActResult,
  BlockObs,
  EntityObs,
  EnvState,
  InventoryState,
  ItemReq,
  ItemStack,
  NormalizedMcEvent,
  Result,
  SelfState,
  Unsub,
  Vec3,
  WorldStateBatch,
} from "@voxmind/core";
import type {
  ActOpts,
  ContainerHandle,
  FakeAdapterHandle,
  FakeCtl,
  FakeWorldSetup,
  McAdapter,
  McFeature,
  NavGoal,
} from "./contracts";
import { dist, err, ok, VOXMIND_VERSION } from "@voxmind/core";
import {
  inspectTargetWithSampler,
  observeSpatialContext,
  type SpatialCell,
} from "./spatial-observation";

// ── 新增导出（契约补充提案：不改动已有签名，只做扩展）────────────────

/** 注入 FakeAdapter 的简化配方（真值配方由 game-data 提供，这里只为编排测试）。 */
export interface FakeRecipe {
  result: ItemReq;
  ingredients: ItemReq[];
  requiresTable?: boolean;
}

export interface FakeAdapterOpts {
  /** 初始配方表；不提供 = 允许任意合成（只加不减）。 */
  recipes?: FakeRecipe[];
  /** 熔炼表补充/覆盖（input → output）；与内置常见映射合并。 */
  smelts?: Record<string, string>;
}

/** FakeCtl 扩展：额外编排能力（不改动 FakeCtl 已有签名）。 */
export interface FakeCtlEx extends FakeCtl {
  setRecipes(recipes: FakeRecipe[]): void;
  /** 扣血并发 health 事件；扣到 0 追加 death 事件。 */
  damageSelf(amount: number): void;
  /** 预置/覆盖某位置容器内容（openContainer 无需该处有方块即可打开）。 */
  setContainer(pos: Vec3, items: ItemStack[]): void;
  /** 读取容器内容快照；该处无容器返回 null。 */
  containerItems(pos: Vec3): ItemStack[] | null;
  /** 当前虚拟时间（ms，从 0 起）。 */
  now(): number;
}

export interface FakeAdapterHandleEx extends FakeAdapterHandle {
  ctl: FakeCtlEx;
}

// ── 内部工具 ──────────────────────────────────────────

const INVENTORY_SLOTS = 36;

const DEFAULT_SMELTS: Record<string, string> = {
  raw_iron: "iron_ingot",
  raw_gold: "gold_ingot",
  raw_copper: "copper_ingot",
  iron_ore: "iron_ingot",
  gold_ore: "gold_ingot",
  sand: "glass",
  cobblestone: "stone",
  clay_ball: "brick",
  beef: "cooked_beef",
  porkchop: "cooked_porkchop",
  chicken: "cooked_chicken",
  mutton: "cooked_mutton",
  rabbit: "cooked_rabbit",
  cod: "cooked_cod",
  salmon: "cooked_salmon",
  potato: "baked_potato",
  kelp: "dried_kelp",
  oak_log: "charcoal",
};

const posKey = (v: Vec3): string => `${v.x},${v.y},${v.z}`;

const precondition = (missing: string): ActFailure => ({
  reason: { kind: "precondition", missing },
  recoverable: true,
});

const abortedFailure = (): ActFailure => ({
  reason: { kind: "unknown", detail: "aborted" },
  recoverable: true,
  observations: "action aborted (AbortSignal or stopAll)",
});

const timeoutFailure = (): ActFailure => ({
  reason: { kind: "timeout" },
  recoverable: true,
});

const blockedFailure = (detail: string): ActFailure => ({
  reason: { kind: "blocked", detail },
  recoverable: true,
});

const unsupportedFailure = (detail: string): ActFailure => ({
  reason: { kind: "unsupported", detail },
  recoverable: true,
});

function countOf(list: ItemStack[], name: string): number {
  let n = 0;
  for (const it of list) if (it.name === name) n += it.count;
  return n;
}

/** 从 list 移除 count 个 name；不足时不动并返回 false。 */
function removeFrom(list: ItemStack[], name: string, count: number): boolean {
  if (countOf(list, name) < count) return false;
  let left = count;
  for (let i = list.length - 1; i >= 0 && left > 0; i--) {
    const it = list[i];
    if (it === undefined || it.name !== name) continue;
    const take = Math.min(it.count, left);
    it.count -= take;
    left -= take;
    if (it.count === 0) list.splice(i, 1);
  }
  return true;
}

function addTo(list: ItemStack[], name: string, count: number): void {
  const existing = list.find((it) => it.name === name);
  if (existing) existing.count += count;
  else list.push({ name, count });
}

interface Pending {
  /** 延迟到点（虚拟 ms）。 */
  due: number;
  /** timeoutMs 到点（虚拟 ms）；未设置为 undefined。 */
  timeoutAt: number | undefined;
  settle(outcome: "effect" | "timeout" | "aborted"): void;
}

// ── 工厂 ──────────────────────────────────────────────

export function createFakeAdapter(setup?: FakeWorldSetup, opts?: FakeAdapterOpts): FakeAdapterHandleEx {
  // —— 世界状态 ——
  const self: SelfState = {
    position: { x: 0, y: 64, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    health: 20,
    food: 20,
    saturation: 5,
    air: 300,
    xpLevel: 0,
    onGround: true,
    inWater: false,
    inLava: false,
    effects: [],
    gameMode: "survival",
    isSleeping: false,
    dimension: "overworld",
    ...setup?.self,
  };
  const env: EnvState = {
    timeOfDay: 1000,
    phase: "day",
    weather: "clear",
    dimension: self.dimension,
    ...setup?.env,
  };
  const blocks = new Map<string, BlockObs>();
  for (const b of setup?.blocks ?? []) blocks.set(posKey(b.position), { name: b.name, position: { ...b.position } });
  const entities = new Map<number, EntityObs>();
  for (const e of setup?.entities ?? []) entities.set(e.id, { ...e, position: { ...e.position } });
  const inventory: ItemStack[] = (setup?.inventory ?? []).map((it) => ({ ...it }));
  const enabledFeatures = new Set<McFeature>(
    setup?.features ?? ["pathfinder", "offhand", "recipe-book"],
  );
  const containers = new Map<string, ItemStack[]>();
  let heldItem: ItemStack | undefined;
  let offHandItem: ItemStack | undefined; // InventoryState 无副手位，仅内部记录
  void offHandItem;
  const armor: { head?: ItemStack; chest?: ItemStack; legs?: ItemStack; feet?: ItemStack } = {};

  let recipes: FakeRecipe[] | null = opts?.recipes ? opts.recipes.map((r) => ({ ...r })) : null;
  const smelts: Record<string, string> = { ...DEFAULT_SMELTS, ...opts?.smelts };

  // —— 时间/编排状态 ——
  let now = 0;
  let seq = 0;
  let status: "idle" | "connecting" | "connected" | "disconnected" | "kicked" = "connected";
  const failQueues = new Map<string, ActFailure[]>();
  const delayQueues = new Map<string, number[]>();
  const pendings = new Set<Pending>();
  const actionLog: Array<{ action: string; args: unknown }> = [];

  // —— 订阅者 ——
  const stateCbs = new Set<(b: WorldStateBatch) => void>();
  const eventCbs = new Set<(e: NormalizedMcEvent) => void>();
  const chatCbs = new Set<(m: { username: string; text: string; ts: number }) => void>();
  const connectedCbs = new Set<() => void>();
  const kickedCbs = new Set<(reason: string) => void>();
  const endCbs = new Set<(reason?: string) => void>();

  const emitEvent = (e: NormalizedMcEvent): void => {
    for (const cb of [...eventCbs]) cb(e);
  };

  // —— 快照 ——
  const selfSnap = (): SelfState => ({
    ...self,
    position: { ...self.position },
    velocity: { ...self.velocity },
    effects: self.effects.map((e) => ({ ...e })),
  });
  const invSnap = (): InventoryState => ({
    items: inventory.map((it) => ({ ...it })),
    freeSlots: Math.max(0, INVENTORY_SLOTS - inventory.length),
    ...(heldItem !== undefined ? { heldItem: { ...heldItem } } : {}),
    armor: {
      ...(armor.head !== undefined ? { head: { ...armor.head } } : {}),
      ...(armor.chest !== undefined ? { chest: { ...armor.chest } } : {}),
      ...(armor.legs !== undefined ? { legs: { ...armor.legs } } : {}),
      ...(armor.feet !== undefined ? { feet: { ...armor.feet } } : {}),
    },
  });
  const envSnap = (): EnvState => ({ ...env });
  const entitiesSnap = (): EntityObs[] =>
    [...entities.values()].map((e) => ({
      ...e,
      position: { ...e.position },
      distance: dist(self.position, e.position),
    }));

  const publishBatch = (): void => {
    seq += 1;
    const batch: WorldStateBatch = {
      seq,
      ts: now,
      self: selfSnap(),
      entities: entitiesSnap(),
      inventory: invSnap(),
      env: envSnap(),
    };
    for (const cb of [...stateCbs]) cb(batch);
  };

  // —— 动作管线 ——
  const shiftQueue = <T,>(queues: Map<string, T[]>, action: string): T | undefined => {
    const q = queues.get(action);
    if (!q || q.length === 0) return undefined;
    const head = q.shift();
    if (q.length === 0) queues.delete(action);
    return head;
  };

  function runAction<T>(
    action: string,
    args: unknown,
    actOpts: ActOpts | undefined,
    effect: () => Result<T, ActFailure>,
  ): Promise<Result<T, ActFailure>> {
    actionLog.push({ action, args });
    if (actOpts?.signal?.aborted) return Promise.resolve(err(abortedFailure()));
    const injectedFailure = shiftQueue(failQueues, action);
    const delayMs = shiftQueue(delayQueues, action);
    const finalEffect = (): Result<T, ActFailure> =>
      injectedFailure !== undefined ? err(injectedFailure) : effect();
    if (delayMs === undefined) {
      const result = finalEffect();
      // 生产适配器会在动作期间持续采样；Fake 的同步动作也必须让副作用立即进入
      // onState，否则下游执行后核验会被测试替身锁在动作前快照。
      if (result.ok) publishBatch();
      return Promise.resolve(result);
    }

    return new Promise((resolve) => {
      const due = now + delayMs;
      const timeoutAt = actOpts?.timeoutMs !== undefined ? now + actOpts.timeoutMs : undefined;
      let settled = false;
      let detachAbort: (() => void) | undefined;
      const pending: Pending = {
        due,
        timeoutAt,
        settle(outcome) {
          if (settled) return;
          settled = true;
          pendings.delete(pending);
          detachAbort?.();
          if (outcome === "effect") resolve(finalEffect());
          else if (outcome === "timeout") resolve(err(timeoutFailure()));
          else resolve(err(abortedFailure()));
        },
      };
      const signal = actOpts?.signal;
      if (signal) {
        const onAbort = (): void => pending.settle("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
        detachAbort = (): void => signal.removeEventListener("abort", onAbort);
      }
      pendings.add(pending);
    });
  }

  const settleDue = (): void => {
    const due = [...pendings]
      .map((p) => ({ p, at: Math.min(p.due, p.timeoutAt ?? Number.POSITIVE_INFINITY) }))
      .filter(({ at }) => at <= now)
      .sort((a, b) => a.at - b.at);
    for (const { p } of due) {
      const timedOut = p.timeoutAt !== undefined && p.timeoutAt <= now && p.timeoutAt < p.due;
      p.settle(timedOut ? "timeout" : "effect");
    }
  };

  // —— IActuator ——
  const okAct = (observations?: string): Result<ActOk, ActFailure> =>
    ok(observations !== undefined ? { observations } : {});

  const act: McAdapter["act"] = {
    moveTo: (goal: NavGoal, o?: ActOpts) =>
      runAction("moveTo", { goal }, o, (): ActResult => {
        if (goal.kind === "pos" || goal.kind === "block-reach") {
          self.position = { ...goal.pos };
          return okAct();
        }
        if (goal.kind === "follow") {
          const e = entities.get(goal.entityId);
          if (!e) return err(precondition(`entity:${goal.entityId}`));
          self.position = { ...e.position };
          return okAct();
        }
        const d = dist(self.position, goal.from);
        const dir =
          d === 0
            ? { x: 1, y: 0, z: 0 }
            : {
                x: (self.position.x - goal.from.x) / d,
                y: (self.position.y - goal.from.y) / d,
                z: (self.position.z - goal.from.z) / d,
              };
        self.position = {
          x: goal.from.x + dir.x * goal.distance,
          y: goal.from.y + dir.y * goal.distance,
          z: goal.from.z + dir.z * goal.distance,
        };
        return okAct();
      }),

    surface: (o?: ActOpts) =>
      runAction("surface", {}, o, (): ActResult => {
        self.position = { ...self.position, y: self.position.y + 1 };
        self.velocity = { ...self.velocity, y: 0 };
        self.inWater = false;
        self.air = 300;
        return okAct("surfaced");
      }),

    collectBlock: (pos: Vec3, o?: ActOpts) =>
      runAction("collectBlock", { pos }, o, (): ActResult => {
        if (!enabledFeatures.has("collect-block")) {
          return err(unsupportedFailure("collect-block capability unavailable"));
        }
        const key = posKey(pos);
        const block = blocks.get(key);
        if (!block) return err(precondition(`block@${key}`));
        self.position = { ...pos };
        blocks.delete(key);
        addTo(inventory, block.name, 1);
        return okAct(`collected ${block.name}`);
      }),

    dig: (pos: Vec3, o?: ActOpts) =>
      runAction("dig", { pos }, o, (): ActResult => {
        const key = posKey(pos);
        const block = blocks.get(key);
        if (!block) return err(precondition(`block@${key}`));
        blocks.delete(key);
        addTo(inventory, block.name, 1); // 简化：掉落物与方块同名
        return okAct(`dug ${block.name}`);
      }),

    placeBlock: (refPos: Vec3, face: Vec3, itemName: string, o?: ActOpts) =>
      runAction("placeBlock", { refPos, face, itemName }, o, (): ActResult => {
        const target: Vec3 = { x: refPos.x + face.x, y: refPos.y + face.y, z: refPos.z + face.z };
        const key = posKey(target);
        if (blocks.has(key)) return err(blockedFailure(`block already at ${key}`));
        if (!removeFrom(inventory, itemName, 1)) return err(precondition(itemName));
        blocks.set(key, { name: itemName, position: target });
        return okAct(`placed ${itemName} at ${key}`);
      }),

    attack: (entityId: number, o?: ActOpts) =>
      runAction("attack", { entityId }, o, (): ActResult => {
        const e = entities.get(entityId);
        if (!e) return err({ reason: { kind: "target-missing", target: `entity:${entityId}` }, recoverable: true });
        emitEvent({ kind: "entityHurt", entityId, ts: now });
        if (e.health !== undefined) {
          e.health -= 2;
          if (e.health <= 0) entities.delete(entityId);
        }
        return okAct(`attacked ${e.kind}`);
      }),

    activateEntity: (entityId: number, o?: ActOpts) =>
      runAction("activateEntity", { entityId }, o, (): ActResult => {
        const e = entities.get(entityId);
        if (!e) return err({ reason: { kind: "target-missing", target: `entity:${entityId}` }, recoverable: true });
        return okAct(`interacted with ${e.kind}`);
      }),

    useItem: (o?: ActOpts & { hand?: "hand" | "off-hand" }) =>
      runAction("useItem", { hand: o?.hand ?? "hand" }, o, (): ActResult => okAct()),

    consume: (itemName: string, o?: ActOpts) =>
      runAction("consume", { itemName }, o, (): ActResult => {
        if (!removeFrom(inventory, itemName, 1)) return err(precondition(itemName));
        self.food = Math.min(20, self.food + 4);
        self.saturation = Math.min(20, self.saturation + 2);
        return okAct(`consumed ${itemName}`);
      }),

    equip: (itemName: string, dest, o?: ActOpts) =>
      runAction("equip", { itemName, dest }, o, (): ActResult => {
        if (countOf(inventory, itemName) < 1) return err(precondition(itemName));
        const stack: ItemStack = { name: itemName, count: 1 };
        if (dest === "hand") heldItem = stack;
        else if (dest === "off-hand") offHandItem = stack;
        else armor[dest] = stack;
        return okAct(`equipped ${itemName} to ${dest}`);
      }),

    craft: (itemName: string, crafts: number, o?: ActOpts & { craftingTable?: Vec3 }) =>
      runAction("craft", { itemName, crafts, craftingTable: o?.craftingTable }, o, (): ActResult => {
        if (recipes === null) {
          // 未注入配方表：允许任意合成，聚焦下游流程测试
          addTo(inventory, itemName, crafts);
          return okAct(`crafted ${crafts} ${itemName} (free mode)`);
        }
        const recipe = recipes.find((r) => r.result.name === itemName);
        if (!recipe) return err(precondition(`recipe:${itemName}`));
        if (recipe.requiresTable === true && o?.craftingTable === undefined) {
          return err(precondition("crafting_table"));
        }
        for (const ing of recipe.ingredients) {
          const need = ing.count * crafts;
          if (countOf(inventory, ing.name) < need) {
            return err(precondition(`${ing.name} x${need}`));
          }
        }
        for (const ing of recipe.ingredients) removeFrom(inventory, ing.name, ing.count * crafts);
        addTo(inventory, itemName, recipe.result.count * crafts);
        return okAct(`crafted ${recipe.result.count * crafts} ${itemName}`);
      }),

    smelt: (inputItem: string, count: number, furnacePos: Vec3, fuelItem: string, o?: ActOpts) =>
      runAction("smelt", { inputItem, count, furnacePos, fuelItem }, o, (): ActResult => {
        const furnace = blocks.get(posKey(furnacePos));
        if (!furnace || !furnace.name.includes("furnace")) {
          return err(precondition(`furnace@${posKey(furnacePos)}`));
        }
        const output = smelts[inputItem];
        if (output === undefined) return err(precondition(`smelting:${inputItem}`));
        if (countOf(inventory, inputItem) < count) return err(precondition(`${inputItem} x${count}`));
        if (countOf(inventory, fuelItem) < 1) return err(precondition(fuelItem));
        removeFrom(inventory, inputItem, count);
        removeFrom(inventory, fuelItem, 1);
        addTo(inventory, output, count);
        return okAct(`smelted ${count} ${inputItem} -> ${output}`);
      }),

    openContainer: (pos: Vec3, o?: ActOpts) =>
      runAction("openContainer", { pos }, o, (): Result<ContainerHandle, ActFailure> => {
        const key = posKey(pos);
        if (!containers.has(key) && !blocks.has(key)) {
          return err(precondition(`container@${key}`));
        }
        let content = containers.get(key);
        if (content === undefined) {
          content = [];
          containers.set(key, content);
        }
        const store = content;
        let closed = false;
        const handle: ContainerHandle = {
          list: () => store.map((it) => ({ ...it })),
          deposit: (itemName: string, count: number) =>
            runAction("deposit", { pos, itemName, count }, undefined, (): ActResult => {
              if (closed) return err(precondition("container-open"));
              if (!removeFrom(inventory, itemName, count)) return err(precondition(itemName));
              addTo(store, itemName, count);
              return okAct();
            }),
          withdraw: (itemName: string, count: number) =>
            runAction("withdraw", { pos, itemName, count }, undefined, (): ActResult => {
              if (closed) return err(precondition("container-open"));
              if (!removeFrom(store, itemName, count)) return err(precondition(itemName));
              addTo(inventory, itemName, count);
              return okAct();
            }),
          close: () => {
            closed = true;
            return Promise.resolve();
          },
        };
        return ok(handle);
      }),

    dropItem: (itemName: string, count?: number, o?: ActOpts) =>
      runAction("dropItem", { itemName, count }, o, (): ActResult => {
        const have = countOf(inventory, itemName);
        if (have === 0) return err(precondition(itemName));
        const dropCount = count ?? have;
        if (have < dropCount) return err(precondition(`${itemName} x${dropCount}`));
        removeFrom(inventory, itemName, dropCount);
        return okAct(`dropped ${dropCount} ${itemName}`);
      }),

    sleep: (bedPos: Vec3, o?: ActOpts) =>
      runAction("sleep", { bedPos }, o, (): ActResult => {
        const block = blocks.get(posKey(bedPos));
        if (!block || !block.name.includes("bed")) return err(precondition(`bed@${posKey(bedPos)}`));
        self.isSleeping = true;
        return okAct();
      }),

    wake: (o?: ActOpts) =>
      runAction("wake", {}, o, (): ActResult => {
        self.isSleeping = false;
        return okAct();
      }),

    lookAt: (pos: Vec3, o?: ActOpts) =>
      runAction("lookAt", { pos }, o, (): ActResult => {
        const dx = pos.x - self.position.x;
        const dy = pos.y - self.position.y;
        const dz = pos.z - self.position.z;
        self.yaw = Math.atan2(-dx, -dz);
        self.pitch = Math.atan2(dy, Math.sqrt(dx * dx + dz * dz));
        return okAct();
      }),

    activateBlock: (pos: Vec3, o?: ActOpts) =>
      runAction("activateBlock", { pos }, o, (): ActResult => {
        if (!blocks.has(posKey(pos))) return err(precondition(`block@${posKey(pos)}`));
        return okAct();
      }),

    stopAll: () => {
      actionLog.push({ action: "stopAll", args: {} });
      for (const p of [...pendings]) p.settle("aborted");
      return Promise.resolve();
    },
  };

  // —— IWorldSource ——
  const fakeSpatialCell = (position: Vec3): SpatialCell => {
    const normalized = {
      x: Math.floor(position.x),
      y: Math.floor(position.y),
      z: Math.floor(position.z),
    };
    const block = blocks.get(posKey(normalized));
    if (block === undefined) return { loaded: true, block: null, passable: true };
    const name = block.name;
    const passable =
      name === "air" ||
      name.endsWith("_air") ||
      name.includes("water") ||
      name.includes("lava") ||
      name === "fire" ||
      name === "soul_fire" ||
      name === "grass" ||
      name === "tall_grass" ||
      name.endsWith("_torch");
    const liquid = name.includes("lava")
      ? ("lava" as const)
      : name.includes("water")
        ? ("water" as const)
        : undefined;
    const collisionTop =
      name.endsWith("_fence") || name.endsWith("_wall") || name.includes("fence_gate")
        ? 1.5
        : 1;
    return {
      loaded: true,
      block: { name, position: { ...block.position } },
      passable,
      ...(!passable ? { collisionTop } : {}),
      ...(liquid !== undefined ? { liquid } : {}),
    };
  };

  const view: ReturnType<McAdapter["world"]["view"]> = {
    self: () => selfSnap(),
    inventory: () => invSnap(),
    env: () => envSnap(),
    entities: () => entitiesSnap(),
    blockAt: (pos) => {
      const b = blocks.get(posKey(pos));
      return b ? { name: b.name, position: { ...b.position } } : null;
    },
    findBlocks: (names, o) =>
      [...blocks.values()]
        .filter((b) => names.includes(b.name) && dist(self.position, b.position) <= o.maxDist)
        .sort((a, b) => dist(self.position, a.position) - dist(self.position, b.position))
        .slice(0, o.count)
        .map((b) => ({ name: b.name, position: { ...b.position } })),
    isChunkLoaded: () => true, // Fake 世界全量加载
    pathProbe: (to) =>
      Promise.resolve(dist(self.position, to) < 200 ? ("reachable" as const) : ("unknown" as const)),
    spatialContext: (radius = 2) =>
      status === "connected" ? observeSpatialContext(selfSnap(), fakeSpatialCell, radius) : null,
    inspectTarget: (target, kind, entityId) => {
      if (status !== "connected") return null;
      const targetEntity = kind === "entity" && entityId !== undefined
        ? entities.get(entityId)
        : undefined;
      const resolvedTarget = targetEntity?.position ?? target;
      const targetBlock = blocks.get(
        posKey({
          x: Math.floor(resolvedTarget.x),
          y: Math.floor(resolvedTarget.y),
          z: Math.floor(resolvedTarget.z),
        }),
      );
      return inspectTargetWithSampler({
        self: selfSnap(),
        target: resolvedTarget,
        kind,
        targetExists:
          kind === "block"
            ? targetBlock === undefined
              ? "no"
              : "yes"
            : kind === "entity"
              ? entityId === undefined
                ? "unknown"
                : targetEntity === undefined
                  ? "no"
                  : "yes"
              : "unknown",
        ...(kind === "block" && targetBlock !== undefined
          ? { targetBlock: { name: targetBlock.name, position: { ...targetBlock.position } } }
          : {}),
        sample: fakeSpatialCell,
      });
    },
  };

  const world: McAdapter["world"] = {
    onState: (cb): Unsub => {
      stateCbs.add(cb);
      return () => stateCbs.delete(cb);
    },
    onEvent: (cb): Unsub => {
      eventCbs.add(cb);
      return () => eventCbs.delete(cb);
    },
    view: () => view,
  };

  // —— IChatIO ——
  const chat: McAdapter["chat"] = {
    say: (text) => runAction("say", { text }, undefined, () => ok({ echoed: text })),
    command: (text) => runAction("command", { text }, undefined, () => ok({ echoed: text })),
    onMessage: (cb): Unsub => {
      chatCbs.add(cb);
      return () => chatCbs.delete(cb);
    },
  };

  // —— ILifecycle ——
  const lifecycle: McAdapter["lifecycle"] = {
    connect: () => {
      status = "connected";
      // 与 MineflayerAdapter 保持连接可见性契约：首个完整状态批先于 connected。
      publishBatch();
      for (const cb of [...connectedCbs]) cb();
      emitEvent({ kind: "connected", ts: now });
      return Promise.resolve(ok(undefined));
    },
    disconnect: () => {
      status = "disconnected";
      for (const cb of [...endCbs]) cb(undefined);
      emitEvent({ kind: "disconnected", ts: now });
      return Promise.resolve();
    },
    status: () => status,
    onConnected: (cb): Unsub => {
      connectedCbs.add(cb);
      return () => connectedCbs.delete(cb);
    },
    onKicked: (cb): Unsub => {
      kickedCbs.add(cb);
      return () => kickedCbs.delete(cb);
    },
    onEnd: (cb): Unsub => {
      endCbs.add(cb);
      return () => endCbs.delete(cb);
    },
    onError: () => () => {}, // Fake 不产生底层错误；保留订阅接口
  };

  // —— ICapabilities ——
  const caps: McAdapter["caps"] = {
    has: (feature) => enabledFeatures.has(feature),
    mcVersion: () => "1.21.1",
    libVersions: () => ({ "fake-adapter": VOXMIND_VERSION }),
  };

  const adapter: McAdapter = { world, act, chat, lifecycle, caps };

  // —— FakeCtl ——
  const ctl: FakeCtlEx = {
    tick: (ms = 0) => {
      now += ms;
      settleDue();
      publishBatch();
    },
    setSelf: (patch) => {
      Object.assign(self, patch);
    },
    setInventory: (items) => {
      inventory.length = 0;
      for (const it of items) inventory.push({ ...it });
    },
    addBlock: (b) => {
      blocks.set(posKey(b.position), { name: b.name, position: { ...b.position } });
    },
    removeBlock: (pos) => {
      blocks.delete(posKey(pos));
    },
    spawnEntity: (e) => {
      entities.set(e.id, { ...e, position: { ...e.position } });
    },
    despawnEntity: (id) => {
      entities.delete(id);
    },
    setEnv: (patch) => {
      Object.assign(env, patch);
    },
    incomingChat: (username, text) => {
      emitEvent({ kind: "chat", username, text, ts: now });
      for (const cb of [...chatCbs]) cb({ username, text, ts: now });
    },
    forceDisconnect: (reason) => {
      status = "disconnected";
      for (const cb of [...endCbs]) cb(reason);
      emitEvent({ kind: "disconnected", ...(reason !== undefined ? { reason } : {}), ts: now });
    },
    forceKick: (reason) => {
      status = "kicked";
      for (const cb of [...kickedCbs]) cb(reason);
      emitEvent({ kind: "kicked", reason, ts: now });
    },
    failNext: (action, failure) => {
      const q = failQueues.get(action) ?? [];
      q.push(failure);
      failQueues.set(action, q);
    },
    delayNext: (action, ms) => {
      const q = delayQueues.get(action) ?? [];
      q.push(ms);
      delayQueues.set(action, q);
    },
    actionLog: () => actionLog.map((l) => ({ ...l })),
    // —— FakeCtlEx 扩展 ——
    setRecipes: (r) => {
      recipes = r.map((x) => ({ ...x }));
    },
    damageSelf: (amount) => {
      self.health = Math.max(0, self.health - amount);
      emitEvent({ kind: "health", health: self.health, food: self.food, ts: now });
      if (self.health === 0) {
        emitEvent({ kind: "death", ts: now, deathPosition: { ...self.position } });
      }
    },
    setContainer: (pos, items) => {
      containers.set(posKey(pos), items.map((it) => ({ ...it })));
    },
    containerItems: (pos) => {
      const c = containers.get(posKey(pos));
      return c ? c.map((it) => ({ ...it })) : null;
    },
    now: () => now,
  };

  return { adapter, ctl };
}
