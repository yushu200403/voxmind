/**
 * 快照投影器（docs/04 · 4.4）：把世界模型裁剪成 Token 友好的紧凑中文快照。
 * - 六档 profile 按 4.4.3 侧重；确定性（同状态同配置同输出，排序稳定）；
 * - tokenBudget 超预算按优先级丢段：威胁 > 自身 > 目标资源 > 背包 > 地标 > 环境 > 细节；
 * - 过期信念标注「(可能已过期)」；掉线附加连接提示段（不参与裁剪）。
 */
import type { BlockObs, Clock, EntityObs } from "@voxmind/core";
import { fmtVec } from "@voxmind/core";
import type { WorldSourceView } from "@voxmind/mc-adapter";
import type {
  Belief,
  ISnapshotProjector,
  PerceptionTuning,
  ProjectionProfile,
  Snapshot,
} from "./contracts";
import type { WorldModelStore } from "./world-model";
import { resolveTuning } from "./aggregator";

/** Token 估算：ceil(ascii/4 + cjk/1.6)。CJK 判定按码点 ≥ 0x2E80（含标点全角区）。 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80) cjk += 1;
    else ascii += 1;
  }
  return Math.ceil(ascii / 4 + cjk / 1.6);
}

// 段优先级：数值越小越重要（丢弃从大到小）。
const P_CONNECTION = 0;
const P_THREATS = 10;
const P_SELF = 20;
const P_SPATIAL = 25;
const P_RESOURCES = 30;
const P_INVENTORY = 35;
const P_LANDMARKS = 40;
const P_ENV = 50;
const P_DETAILS = 60;

const STATION_NAMES = ["crafting_table", "furnace", "blast_furnace", "smoker", "chest", "barrel"];

interface Section {
  id: string;
  priority: number;
  text: string;
}

const SNAPSHOT_CACHE_CAP = 16;

export function createProjector(deps: {
  model: WorldModelStore;
  view: WorldSourceView;
  clock: Clock;
  tuning?: PerceptionTuning;
}): ISnapshotProjector {
  const { model, view, clock } = deps;
  const tun = resolveTuning(deps.tuning);
  const cache = new Map<string, Snapshot>();

  const snapshot = (profile: ProjectionProfile, tokenBudget?: number): Snapshot => {
    const now = clock.now();
    const version = model.version();
    const cacheKey = `${version}|${now}|${profile}|${tokenBudget ?? -1}`;
    const cached = cache.get(cacheKey);
    if (cached !== undefined) return cached;

    const selfB = model.self();
    const invB = model.inventory();
    const envB = model.env();
    const threats = model.hostiles(tun.hostileNearRadius * 2);
    const entities = model.entities();
    const poi = model.pointsOfInterest();
    const lms = model.landmarks();
    const connStale = model.connectionStale();
    const includesSpatial =
      profile === "survival-decision" || profile === "combat" || profile === "navigation";
    const spatial = !includesSpatial || connStale ? null : view.spatialContext(2);

    const isStale = (b: Belief<unknown>): boolean => now - b.observedAt > b.staleAfterMs;
    const staleMark = (b: Belief<unknown> | null): string =>
      b !== null && isStale(b) ? "(可能已过期)" : "";

    // ── 段文本 ─────────────────────────────────────
    const selfLine = (opts?: { detail?: boolean; noCoords?: boolean }): string => {
      if (selfB === null) return "自身: 未知";
      const s = selfB.value;
      let t = `自身: HP${s.health}/20 饥饿${s.food}/20 饱和${Math.round(s.saturation * 10) / 10}`;
      if (opts?.noCoords !== true) t += ` 位置${fmtVec(s.position)}`;
      t += ` ${s.dimension} 模式${s.gameMode}`;
      if (s.air < 300) t += ` 氧${s.air}`;
      if (s.inLava) t += " 在岩浆中";
      else if (s.inWater) t += " 在水中";
      if (s.isSleeping) t += " 睡眠中";
      if (s.effects.length > 0) {
        t += ` 效果[${s.effects
          .map((e) => `${e.name}:${e.amplifier + 1}`)
          .sort()
          .join(",")}]`;
      }
      return t + staleMark(selfB);
    };

    const envLine = (): string => {
      if (envB === null) return "时间: 未知";
      const e = envB.value;
      let t = `时间: ${e.phase}(${e.timeOfDay}) 天气${e.weather} 维度${e.dimension}`;
      if (e.biome !== undefined) t += ` 生态${e.biome}`;
      if (e.lightLevel !== undefined) t += ` 亮度${e.lightLevel}`;
      return t + staleMark(envB);
    };

    const threatLine = (detail: boolean): string => {
      if (threats.length === 0) return "威胁: 无";
      const parts = threats.slice(0, 6).map((e: EntityObs) => {
        let t = `${e.kind}距${Math.round(e.distance)}${fmtVec(e.position)}`;
        if (detail) {
          if (e.health !== undefined) t += `HP${e.health}`;
          const aim = e.aimingAtMe === true ? "是" : e.aimingAtMe === false ? "否" : "未知";
          t += `瞄准${aim}`;
        }
        return t;
      });
      return `威胁: ${parts.join("; ")}`;
    };

    const blockList = (list: BlockObs[], label: string, empty: string): string => {
      if (list.length === 0) return `${label}: ${empty}`;
      return `${label}: ${list
        .slice(0, 8)
        .map((b) => `${b.name}${fmtVec(b.position)}`)
        .join("; ")}`;
    };

    const resourceLine = (): string => blockList(poi, "资源", "附近未发现兴趣点");
    const stationLine = (): string =>
      blockList(poi.filter((b) => STATION_NAMES.includes(b.name)), "工作站", "未发现");

    const invLine = (detail: boolean): string => {
      if (invB === null) return "背包: 未知";
      const inv = invB.value;
      let t: string;
      if (inv.items.length === 0) t = "背包: 空";
      else {
        const items = inv.items
          .slice(0, detail ? 20 : 10)
          .map((it) => {
            let s = `${it.name}×${it.count}`;
            if (detail && it.durabilityLeft !== undefined) s += `(耐久${Math.round(it.durabilityLeft * 100)}%)`;
            return s;
          })
          .join(", ");
        t = `背包: ${items}`;
      }
      t += ` 空位${inv.freeSlots}`;
      if (inv.heldItem !== undefined) t += ` 手持${inv.heldItem.name}`;
      const armor = [
        ["头", inv.armor.head],
        ["胸", inv.armor.chest],
        ["腿", inv.armor.legs],
        ["脚", inv.armor.feet],
      ] as const;
      const equipped = armor
        .filter((entry) => entry[1] !== undefined)
        .map(([label, item]) => `${label}${item?.name ?? ""}`);
      t += equipped.length > 0 ? ` 盔甲[${equipped.join(",")}]` : " 盔甲[无]";
      return t + staleMark(invB);
    };

    const landmarkLine = (): string => {
      if (lms.length === 0) return "地标: 无";
      return `地标: ${lms
        .map((l) => `${l.kind}${l.label !== undefined ? `(${l.label})` : ""}${fmtVec(l.position)}`)
        .join("; ")}`;
    };

    const playersLine = (): string => {
      const players = entities
        .filter((e) => e.category === "player")
        .sort((a, b) => a.distance - b.distance || a.id - b.id);
      if (players.length === 0) return "玩家: 附近无人";
      return `玩家: ${players
        .slice(0, 6)
        .map((p) => `${p.username ?? p.kind}距${Math.round(p.distance)}`)
        .join("; ")}`;
    };

    const detailsLine = (): string | null => {
      const others = entities.filter((e) => e.category !== "hostile" && e.category !== "player");
      if (others.length === 0) return null;
      const byKind = new Map<string, number>();
      for (const e of others) byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
      const parts = [...byKind.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([k, n]) => `${k}×${n}`);
      return `周边生物: ${parts.join(", ")}`;
    };

    const briefLine = (): string => {
      const nearest = threats[0];
      const hp = selfB !== null ? String(selfB.value.health) : "?";
      const food = selfB !== null ? String(selfB.value.food) : "?";
      const phase = envB !== null ? envB.value.phase : "?";
      let t = `威胁${threats.length}`;
      if (nearest !== undefined) t += `(最近${nearest.kind}距${Math.round(nearest.distance)})`;
      t += ` HP${hp} 饥饿${food} ${phase}`;
      if (connStale) t += " 断线";
      return t;
    };

    const spatialLine = (): string => {
      if (spatial === null) return "空间: 未知";
      const directionNames = {
        north: "北",
        south: "南",
        east: "东",
        west: "西",
      } as const;
      const stepNames = { level: "平", up: "上1", down: "下1" } as const;
      const safe = spatial.exits
        .filter((exit) => exit.safe === "yes")
        .map((exit) => `${directionNames[exit.direction]}${stepNames[exit.step]}`);
      const uncertain = spatial.exits
        .filter((exit) => exit.safe === "unknown")
        .map((exit) => directionNames[exit.direction]);
      const blocked = spatial.exits
        .filter((exit) => exit.safe === "no")
        .map((exit) =>
          `${directionNames[exit.direction]}${
            exit.hazard !== undefined
              ? `危:${exit.hazard.kind}`
              : exit.obstacle !== undefined
                ? `挡:${exit.obstacle.name}`
                : "不可走"
          }`,
        );
      const hazards = spatial.hazards
        .slice(0, 4)
        .map((hazard) => `${hazard.kind}距${hazard.distance}${fmtVec(hazard.block.position)}`);
      const support = spatial.supportBlock?.name ?? (spatial.complete ? "无" : "未知");
      const parts = [
        `空间: 姿态${spatial.stance} 立足${support} 净空${spatial.bodyClearance}`,
        `可走[${safe.join(",") || "无"}]`,
      ];
      if (uncertain.length > 0) parts.push(`待确认[${uncertain.join(",")}]`);
      if (blocked.length > 0) parts.push(`受限[${blocked.join(",")}]`);
      if (hazards.length > 0) parts.push(`近危[${hazards.join(";")}]`);
      if (!spatial.complete) parts.push("局部观测不完整");
      return parts.join(" ");
    };

    const connSection: Section[] = connStale
      ? [{ id: "connection", priority: P_CONNECTION, text: "连接: 已断开(以下为断线前信念)" }]
      : [];

    // ── 档位组装（显示顺序即数组顺序；裁剪按 priority）──
    let sections: Section[];
    switch (profile) {
      case "survival-decision": {
        const det = detailsLine();
        sections = [
          ...connSection,
          { id: "self", priority: P_SELF, text: selfLine() },
          { id: "spatial", priority: P_SPATIAL, text: spatialLine() },
          { id: "time", priority: P_ENV, text: envLine() },
          { id: "threats", priority: P_THREATS, text: threatLine(false) },
          { id: "resources", priority: P_RESOURCES, text: resourceLine() },
          { id: "inventory", priority: P_INVENTORY, text: invLine(false) },
          { id: "landmarks", priority: P_LANDMARKS, text: landmarkLine() },
          ...(det !== null ? [{ id: "details", priority: P_DETAILS, text: det }] : []),
        ];
        break;
      }
      case "combat":
        sections = [
          ...connSection,
          { id: "threats", priority: P_THREATS, text: threatLine(true) },
          { id: "self", priority: P_SELF, text: selfLine({ detail: true }) },
          { id: "spatial", priority: P_SPATIAL, text: spatialLine() },
          { id: "landmarks", priority: P_RESOURCES, text: landmarkLine() },
          { id: "time", priority: P_ENV, text: envLine() },
        ];
        break;
      case "navigation":
        sections = [
          ...connSection,
          { id: "threats", priority: P_THREATS, text: threatLine(false) },
          { id: "self", priority: P_SELF, text: selfLine() },
          { id: "spatial", priority: P_SPATIAL, text: spatialLine() },
          { id: "landmarks", priority: P_RESOURCES, text: landmarkLine() },
          { id: "poi", priority: P_INVENTORY, text: resourceLine() },
          { id: "time", priority: P_ENV, text: envLine() },
        ];
        break;
      case "crafting":
        sections = [
          ...connSection,
          { id: "threats", priority: P_THREATS, text: threatLine(false) },
          { id: "inventory", priority: P_SELF, text: invLine(true) },
          { id: "stations", priority: P_RESOURCES, text: stationLine() },
          { id: "self", priority: P_LANDMARKS, text: selfLine() },
        ];
        break;
      case "gatekeeper-brief":
        sections = [{ id: "brief", priority: P_THREATS, text: briefLine() }];
        break;
      case "chat":
        sections = [
          ...connSection,
          { id: "players", priority: P_THREATS, text: playersLine() },
          { id: "self", priority: P_SELF, text: selfLine({ noCoords: true }) },
          { id: "time", priority: P_ENV, text: envLine() },
        ];
        break;
    }

    // ── 预算裁剪：从优先级数值最大（最不重要）段开始丢 ──
    const dropped: string[] = [];
    if (tokenBudget !== undefined) {
      const joined = (): string => sections.map((s) => s.text).join("\n");
      while (sections.length > 1 && estimateTokens(joined()) > tokenBudget) {
        let idx = -1;
        let maxP = -1;
        for (let i = 0; i < sections.length; i++) {
          const s = sections[i];
          if (s !== undefined && s.priority >= maxP) {
            maxP = s.priority;
            idx = i;
          }
        }
        const [removed] = sections.splice(idx, 1);
        if (removed !== undefined) dropped.push(removed.id);
      }
    }

    const text = sections.map((s) => s.text).join("\n");
    const data: Record<string, unknown> = {
      connectionStale: connStale,
      self:
        selfB !== null
          ? {
              health: selfB.value.health,
              food: selfB.value.food,
              saturation: selfB.value.saturation,
              air: selfB.value.air,
              position: { ...selfB.value.position },
              dimension: selfB.value.dimension,
              gameMode: selfB.value.gameMode,
              onGround: selfB.value.onGround,
              inWater: selfB.value.inWater,
              inLava: selfB.value.inLava,
              effects: selfB.value.effects.map((effect) => ({ ...effect })),
              stale: isStale(selfB),
            }
          : null,
      env:
        envB !== null
          ? {
              phase: envB.value.phase,
              timeOfDay: envB.value.timeOfDay,
              weather: envB.value.weather,
              dimension: envB.value.dimension,
              ...(envB.value.biome !== undefined ? { biome: envB.value.biome } : {}),
              ...(envB.value.lightLevel !== undefined ? { lightLevel: envB.value.lightLevel } : {}),
              stale: isStale(envB),
            }
          : null,
      threats: threats.map((e) => ({
        id: e.id,
        kind: e.kind,
        distance: Math.round(e.distance),
        position: { ...e.position },
      })),
      resources: poi.slice(0, 16),
      inventory:
        invB !== null
          ? {
              freeSlots: invB.value.freeSlots,
              items: invB.value.items.map((it) => ({ ...it })),
              ...(invB.value.heldItem !== undefined ? { heldItem: { ...invB.value.heldItem } } : {}),
              armor: Object.fromEntries(
                Object.entries(invB.value.armor)
                  .filter((entry) => entry[1] !== undefined)
                  .map(([slot, item]) => [slot, { ...item }]),
              ),
              stale: isStale(invB),
            }
          : null,
      landmarks: lms,
      ...(includesSpatial ? { spatialContext: spatial } : {}),
      droppedSections: dropped,
    };

    const snap: Snapshot = { profile, text, data, generatedAt: now, worldVersion: version };
    cache.set(cacheKey, snap);
    while (cache.size > SNAPSHOT_CACHE_CAP) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    return snap;
  };

  return { snapshot };
}
