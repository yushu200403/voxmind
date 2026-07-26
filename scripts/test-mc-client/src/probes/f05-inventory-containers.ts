/**
 * F-05 背包与容器：craft(crafting_table，若背包有木板) + openContainer(找 chest)；
 * 核心是「失败不得误标成功」：craft 声称 ok 后必须对照背包增量核验；另跑一个
 * 必失败负例（材料不足的合成）确认返回 err 而非假 ok。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
import type { ProbeDef } from "../probe";
import { withConnectedAdapter } from "../mc-helpers";

interface SubStep {
  name: string;
  status: "PASS" | "FAIL" | "SKIP";
  detail?: string;
}

export const probeF05: ProbeDef = {
  id: "F-05",
  title: "背包合成与容器（含假成功核验）",
  requiresServer: true,
  run(ctx) {
    return withConnectedAdapter(ctx.env, async (adapter) => {
      const steps: SubStep[] = [];
      const view = adapter.world.view();
      const countOf = (name: string): number =>
        (view.inventory()?.items ?? [])
          .filter((i) => i.name === name)
          .reduce((n, i) => n + i.count, 0);

      // 1) craft crafting_table（需 ≥4 木板；核验背包增量，防假成功）
      {
        const inv = view.inventory();
        const planks = (inv?.items ?? []).filter((i) => i.name.endsWith("_planks"));
        const planksTotal = planks.reduce((n, i) => n + i.count, 0);
        if (planksTotal < 4) {
          steps.push({
            name: "craft:crafting_table",
            status: "SKIP",
            detail: `背包木板不足（${planksTotal}/4）；真机测试请先给测试账户 4 块木板`,
          });
        } else {
          const before = countOf("crafting_table");
          const r = await adapter.act.craft("crafting_table", 1, { timeoutMs: 20_000 });
          const after = countOf("crafting_table");
          if (r.ok && after > before) {
            steps.push({ name: "craft:crafting_table", status: "PASS", detail: `${before}→${after}` });
          } else if (r.ok && after <= before) {
            steps.push({
              name: "craft:crafting_table",
              status: "FAIL",
              detail: `假成功：craft 返回 ok 但背包数量未增（${before}→${after}）`,
            });
          } else if (!r.ok) {
            steps.push({
              name: "craft:crafting_table",
              status: "FAIL",
              detail: `craft 失败：${r.error.reason.kind}`,
            });
          }
        }
      }

      // 2) 负例：材料不足的合成必须返回 err（未误标成功）
      {
        const before = countOf("netherite_hoe");
        const r = await adapter.act.craft("netherite_hoe", 1, { timeoutMs: 10_000 });
        const after = countOf("netherite_hoe");
        if (!r.ok && after === before) {
          steps.push({
            name: "craft:impossible-negative",
            status: "PASS",
            detail: `如实返回失败（${r.error.reason.kind}），背包无变化`,
          });
        } else {
          steps.push({
            name: "craft:impossible-negative",
            status: "FAIL",
            detail: `材料不足的合成未如实报错（ok=${String(r.ok)}，数量 ${before}→${after}）`,
          });
        }
      }

      // 3) openContainer：16 格内找 chest
      {
        const chest = view.findBlocks(["chest"], { maxDist: 16, count: 1 })[0];
        if (chest === undefined) {
          steps.push({ name: "openContainer:chest", status: "SKIP", detail: "16 格内无箱子" });
        } else {
          await adapter.act.moveTo(
            { kind: "pos", pos: chest.position, range: 2 },
            { timeoutMs: 30_000 },
          );
          const r = await adapter.act.openContainer(chest.position, { timeoutMs: 15_000 });
          if (r.ok) {
            const items = r.value.list();
            await r.value.close();
            steps.push({
              name: "openContainer:chest",
              status: "PASS",
              detail: `打开成功，容器内 ${items.length} 种物品`,
            });
          } else {
            steps.push({
              name: "openContainer:chest",
              status: "FAIL",
              detail: `打开失败：${r.error.reason.kind}`,
            });
          }
        }
      }

      const anyFail = steps.some((s) => s.status === "FAIL");
      return {
        status: anyFail ? ("FAIL" as const) : ("PASS" as const),
        evidence: {
          steps,
          note: "smelt/furnace 需预置熔炉与燃料，未自动执行；负例已核验失败不误标成功",
        },
      };
    });
  },
};
