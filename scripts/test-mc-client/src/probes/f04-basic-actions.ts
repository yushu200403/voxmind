/**
 * F-04 基础动作：连接后依序 lookAt → moveTo(自身旁 2 格) → dig(脚旁可挖方块) →
 * placeBlock(若背包有可放置方块) → equip(若背包有物品)；每动作 withTimeout（由
 * IActuator 内建）并记录 ActResult；无合适条件的子项记 SKIP 子证据。
 * attack/useItem 未自动执行（避免对真实服务器实体/物品造成不可控副作用），
 * 证据中如实标注 not-covered——F-04 完整通过标准（0.4）仍需人工监督场景补测。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import type { ActResult, Vec3 } from "@voxmind/core";
import type { ProbeDef } from "../probe";
import { sleep, withConnectedAdapter } from "../mc-helpers";

interface SubStep {
  action: string;
  status: "PASS" | "FAIL" | "SKIP";
  ms: number;
  detail?: string;
}

const DIGGABLE = ["grass_block", "dirt", "stone", "sand", "gravel", "netherrack"];
const PLACEABLE = [
  "dirt",
  "cobblestone",
  "grass_block",
  "sand",
  "gravel",
  "stone",
  "netherrack",
  "cobbled_deepslate",
  "oak_planks",
];

function recordAct(action: string, t0: number, r: ActResult): SubStep {
  const ms = Math.round(performance.now() - t0);
  if (r.ok) return { action, status: "PASS", ms };
  return {
    action,
    status: "FAIL",
    ms,
    detail: `${r.error.reason.kind}${"detail" in r.error.reason ? `: ${String(r.error.reason.detail)}` : ""}${
      "missing" in r.error.reason ? `: ${r.error.reason.missing}` : ""
    }`,
  };
}

export const probeF04: ProbeDef = {
  id: "F-04",
  title: "基础动作（lookAt/moveTo/dig/place/equip）",
  requiresServer: true,
  run(ctx) {
    return withConnectedAdapter(ctx.env, async (adapter) => {
      const steps: SubStep[] = [];
      const view = adapter.world.view();
      const self = view.self();
      if (self === null) throw new Error("spawn 后 view.self() 为 null");
      const home: Vec3 = { ...self.position };

      // 1) lookAt：看向自身旁 2 格
      {
        const t0 = performance.now();
        const r = await adapter.act.lookAt({ x: home.x + 2, y: home.y, z: home.z });
        steps.push(recordAct("lookAt", t0, r));
      }

      // 2) moveTo：自身旁 2 格（range 1）
      {
        const t0 = performance.now();
        const r = await adapter.act.moveTo(
          { kind: "pos", pos: { x: home.x + 2, y: home.y, z: home.z }, range: 1 },
          { timeoutMs: 20_000 },
        );
        steps.push(recordAct("moveTo", t0, r));
      }

      // 3) dig：脚旁可挖方块（不挖自己正下方支撑块，避免坠落）
      let dugPos: Vec3 | undefined;
      {
        const cur = view.self()?.position ?? home;
        const support: Vec3 = { x: Math.floor(cur.x), y: Math.floor(cur.y) - 1, z: Math.floor(cur.z) };
        const candidates = view
          .findBlocks(DIGGABLE, { maxDist: 4, count: 16 })
          .filter(
            (b) =>
              !(b.position.x === support.x && b.position.y === support.y && b.position.z === support.z),
          );
        const target = candidates[0];
        if (target === undefined) {
          steps.push({ action: "dig", status: "SKIP", ms: 0, detail: "4 格内无可挖候选方块" });
        } else {
          const t0 = performance.now();
          const r = await adapter.act.dig(target.position, { timeoutMs: 20_000 });
          steps.push({ ...recordAct("dig", t0, r), detail: `${target.name}@(${target.position.x},${target.position.y},${target.position.z})` });
          if (r.ok) dugPos = target.position;
          await sleep(1500); // 等掉落物拾取
        }
      }

      // 4) placeBlock：背包有可放置方块时放回挖掉的位置（ref=其下方块，face 朝上）
      {
        const inv = view.inventory();
        const item = inv?.items.find((i) => PLACEABLE.includes(i.name));
        if (item === undefined) {
          steps.push({ action: "placeBlock", status: "SKIP", ms: 0, detail: "背包无可放置方块" });
        } else if (dugPos === undefined) {
          steps.push({ action: "placeBlock", status: "SKIP", ms: 0, detail: "无已挖空位可放置" });
        } else {
          const ref: Vec3 = { x: dugPos.x, y: dugPos.y - 1, z: dugPos.z };
          const t0 = performance.now();
          const r = await adapter.act.placeBlock(ref, { x: 0, y: 1, z: 0 }, item.name, {
            timeoutMs: 15_000,
          });
          steps.push({ ...recordAct("placeBlock", t0, r), detail: item.name });
        }
      }

      // 5) equip：背包任意物品装到手上
      {
        const inv = view.inventory();
        const item = inv?.items[0];
        if (item === undefined) {
          steps.push({ action: "equip", status: "SKIP", ms: 0, detail: "背包为空" });
        } else {
          const t0 = performance.now();
          const r = await adapter.act.equip(item.name, "hand");
          steps.push({ ...recordAct("equip", t0, r), detail: item.name });
        }
      }

      // 6) 复位：探针不得把测试玩家永久留在移动终点，避免污染后续长距寻路基准。
      {
        const t0 = performance.now();
        const r = await adapter.act.moveTo(
          { kind: "pos", pos: home, range: 0 },
          { timeoutMs: 20_000 },
        );
        await adapter.act.stopAll();
        await sleep(250);
        const restored = view.self();
        const sameBlock =
          restored !== null &&
          Math.floor(restored.position.x) === Math.floor(home.x) &&
          Math.floor(restored.position.y) === Math.floor(home.y) &&
          Math.floor(restored.position.z) === Math.floor(home.z);
        const recorded = recordAct("restorePosition", t0, r);
        steps.push(
          r.ok && !sameBlock
            ? {
                ...recorded,
                status: "FAIL",
                detail: `动作成功但停稳后未回到起点方块；home=${JSON.stringify(home)} actual=${JSON.stringify(restored?.position)}`,
              }
            : recorded,
        );
      }

      const anyFail = steps.some((s) => s.status === "FAIL");
      return {
        status: anyFail ? ("FAIL" as const) : ("PASS" as const),
        evidence: {
          steps,
          notCovered: {
            actions: ["attack", "useItem"],
            reason: "避免对真实服务器实体/物品的不可控副作用；需人工监督场景补测（0.4 F-04 完整标准）",
          },
        },
      };
    });
  },
};
