/**
 * 感知查询（docs/04 · 4.5）：Agent Loop 的只读工具面，无游戏副作用。
 * nearestBlock/blocksInRadius 走 view.findBlocks（按距离排序）；实体类查询走世界模型；
 * pathProbe 透传 view（允许 'unknown'，预算耗尽不得误判为不可达）。
 */
import type { BlockObs, EntityObs, ItemReq, Vec3 } from "@voxmind/core";
import { dist } from "@voxmind/core";
import type { WorldSourceView } from "@voxmind/mc-adapter";
import type {
  BlockFilter,
  EntityFilter,
  IPerceptionQuery,
  ISnapshotProjector,
} from "./contracts";
import type { WorldModelStore } from "./world-model";

const DEFAULT_BLOCK_DIST = 32;
const DEFAULT_BLOCK_LIMIT = 32;

export function createQuery(deps: {
  model: WorldModelStore;
  view: WorldSourceView;
  projector: ISnapshotProjector;
}): IPerceptionQuery {
  const { model, view, projector } = deps;

  const origin = (): Vec3 => model.self()?.value.position ?? view.self()?.position ?? { x: 0, y: 0, z: 0 };

  const sortedBlocks = (names: string[], maxDist: number, count: number): BlockObs[] => {
    const o = origin();
    return view
      .findBlocks(names, { maxDist, count })
      .map((b) => ({ name: b.name, position: { ...b.position } }))
      .sort((a, b) => {
        const d = dist(o, a.position) - dist(o, b.position);
        return d !== 0 ? d : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
  };

  return {
    self: () => model.self()?.value ?? null,
    env: () => model.env()?.value ?? null,
    blockAt: (pos: Vec3) => view.blockAt(pos),

    nearestBlock: (filter: BlockFilter, maxDist = DEFAULT_BLOCK_DIST) =>
      sortedBlocks(filter.names, maxDist, 8)[0] ?? null,

    blocksInRadius: (filter: BlockFilter, r: number, limit = DEFAULT_BLOCK_LIMIT) =>
      sortedBlocks(filter.names, r, limit),

    nearestEntity: (filter: EntityFilter) => {
      let list: EntityObs[] = model.entities();
      if (filter.ids !== undefined) {
        const ids = new Set(filter.ids);
        list = list.filter((e) => ids.has(e.id));
      }
      if (filter.kinds !== undefined) {
        const kinds = filter.kinds;
        list = list.filter((e) => kinds.includes(e.kind));
      }
      if (filter.category !== undefined) list = list.filter((e) => e.category === filter.category);
      if (filter.maxDist !== undefined) {
        const md = filter.maxDist;
        list = list.filter((e) => e.distance <= md);
      }
      list.sort((a, b) => a.distance - b.distance || a.id - b.id);
      return list[0] ?? null;
    },

    hostilesNear: (r: number) => model.hostiles(r),

    inventory: () => model.inventory()?.value ?? null,

    hasItems: (req: ItemReq[]) => {
      const items = model.inventory()?.value.items ?? [];
      const counts = new Map<string, number>();
      for (const it of items) counts.set(it.name, (counts.get(it.name) ?? 0) + it.count);
      const missing: ItemReq[] = [];
      for (const r of req) {
        const have = counts.get(r.name) ?? 0;
        if (have < r.count) missing.push({ name: r.name, count: r.count - have });
      }
      return { ok: missing.length === 0, missing };
    },

    landmark: (kind) => model.landmark(kind),

    pathProbe: (to: Vec3, budgetMs: number) => view.pathProbe(to, budgetMs),

    spatialContext: (radius = 2) => view.spatialContext(radius),

    inspectTarget: (target) => {
      let position = target.position;
      if (target.kind === "entity" && target.entityId !== undefined) {
        const live = view.entities().find((entity) => entity.id === target.entityId);
        const known = live ?? model.entities().find((entity) => entity.id === target.entityId);
        if (known === undefined) return null;
        position = known.position;
      }
      return position === undefined
        ? null
        : view.inspectTarget(position, target.kind, target.entityId);
    },

    snapshot: (profile, tokenBudget) => projector.snapshot(profile, tokenBudget),
  };
}
