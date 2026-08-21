/**
 * ToolRegistry 最小权限 + 只读工具清单测试。
 * 注册表直测 + registerCognitionTools 组真实现（knowledge/memory/goalStack/skillRegistry）。
 */
import { describe, expect, it } from "vitest";
import { ManualClock, noopLogger } from "@voxmind/core";
import { createInMemoryPlayerStores } from "@voxmind/persistence";
import { createLongTermMemory } from "@voxmind/memory";
import { createSkillRegistry, registerBuiltinSkills } from "@voxmind/skills";
import {
  MAIN_BRAIN_TOOL_NAMES,
  RESEARCH_TOOL_NAMES,
  createGoalStack,
  createToolRegistry,
  registerCognitionTools,
  type IToolRegistry,
} from "@voxmind/cognition";
import { createPerceptionStub, testKnowledge, type PerceptionStub } from "./helpers";

const CTX = { correlationId: "corr-1" };

interface ToolRig {
  registry: IToolRegistry;
  audits: Array<{ action: string; detail: Record<string, unknown> }>;
  perception: PerceptionStub;
  memory: ReturnType<typeof createLongTermMemory>;
  stores: ReturnType<typeof createInMemoryPlayerStores>;
}

function setupTools(): ToolRig {
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const registry = createToolRegistry({ logger: noopLogger, audit: (action, detail) => audits.push({ action, detail }) });
  const stores = createInMemoryPlayerStores();
  const clock = new ManualClock(1_000_000);
  let n = 0;
  const memory = createLongTermMemory({
    repo: stores.memories,
    clock,
    idGen: () => `m-${++n}`,
    logger: noopLogger,
    playerId: "p1",
  });
  const perception = createPerceptionStub({ inventory: [{ name: "oak_log", count: 3 }] });
  const skillRegistry = createSkillRegistry();
  registerBuiltinSkills(skillRegistry);
  registerCognitionTools({
    registry,
    perceptionQuery: perception.query,
    knowledge: testKnowledge(),
    memory,
    goalStack: createGoalStack({ repo: stores.goals }),
    skillRegistry,
    logger: noopLogger,
  });
  return { registry, audits, perception, memory, stores };
}

describe("ToolRegistry 最小权限", () => {
  it("grant 未注册工具名直接抛错（启动期暴露配置错误）", () => {
    const r = createToolRegistry({ logger: noopLogger, audit: () => {} });
    expect(() => r.grant("main-brain", ["no.such.tool"])).toThrow(/未注册/);
  });

  it("重复注册同名工具抛错", () => {
    const r = createToolRegistry({ logger: noopLogger, audit: () => {} });
    const def = {
      name: "t1",
      description: "d",
      parameters: {},
      readonly_: true as const,
      execute: async () => "ok",
    };
    r.register(def);
    expect(() => r.register(def)).toThrow(/重复注册/);
  });

  it("越权调用被拒绝并记审计", async () => {
    const { registry, audits } = setupTools();
    await expect(registry.invoke("research", "perception.query", { what: "self" }, CTX)).rejects.toThrow(/越权/);
    expect(audits.some((a) => a.action === "tool.denied" && a.detail["tool"] === "perception.query")).toBe(true);
  });

  it("工具执行异常 → 返回错误观察文本（不抛出）", async () => {
    const r = createToolRegistry({ logger: noopLogger, audit: () => {} });
    r.register({
      name: "boom",
      description: "总是炸",
      parameters: {},
      readonly_: true,
      execute: async () => {
        throw new Error("内部炸了");
      },
    });
    r.grant("main-brain", ["boom"]);
    const out = await r.invoke("main-brain", "boom", {}, CTX);
    expect(out).toContain("执行失败");
    expect(out).toContain("内部炸了");
  });

  it("main-brain 授权全量只读工具；research 仅 kb.* + memory.recall", () => {
    const { registry } = setupTools();
    const main = registry.forAgent("main-brain").map((t) => t.name).sort();
    expect(main).toEqual([...MAIN_BRAIN_TOOL_NAMES].sort());
    const research = registry.forAgent("research").map((t) => t.name).sort();
    expect(research).toEqual([...RESEARCH_TOOL_NAMES].sort());
    expect(research).not.toContain("perception.query");
    expect(research).not.toContain("server.commandPreview");
  });
});

describe("只读工具行为", () => {
  it("perception.query self/inventory 返回 JSON 文本", async () => {
    const { registry } = setupTools();
    const self = await registry.invoke("main-brain", "perception.query", { what: "self" }, CTX);
    expect(self).toContain('"health":20');
    const inv = await registry.invoke("main-brain", "perception.query", { what: "inventory" }, CTX);
    expect(inv).toContain("oak_log");
    const env = await registry.invoke("main-brain", "perception.query", { what: "environment" }, CTX);
    expect(env).toContain("plains");
    const path = await registry.invoke(
      "main-brain",
      "perception.query",
      { what: "path_probe", target: { x: 3, y: 64, z: 0 }, budgetMs: 40 },
      CTX,
    );
    expect(path).toContain("unknown");
  });

  it("perception.query 暴露有界空间与目标检查，并对缺失/超限参数明确报错", async () => {
    const { registry } = setupTools();
    const spatial = await registry.invoke(
      "main-brain",
      "perception.query",
      { what: "spatial_context", radius: 2 },
      CTX,
    );
    expect(spatial).toBe("null");

    const tooWide = await registry.invoke(
      "main-brain",
      "perception.query",
      { what: "spatial_context", radius: 5 },
      CTX,
    );
    expect(tooWide).toContain("1–4");

    const fractionalRadius = await registry.invoke(
      "main-brain",
      "perception.query",
      { what: "spatial_context", radius: 1.5 },
      CTX,
    );
    expect(fractionalRadius).toContain("1–4");

    const missingEntity = await registry.invoke(
      "main-brain",
      "perception.query",
      { what: "target_inspect", targetKind: "entity", entityId: 404 },
      CTX,
    );
    expect(missingEntity).toContain("已不在当前观测");

    const missingPosition = await registry.invoke(
      "main-brain",
      "perception.query",
      { what: "target_inspect", targetKind: "block" },
      CTX,
    );
    expect(missingPosition).toContain("需要 target 坐标");
  });

  it("perception.query 结果截断到 800 字符", async () => {
    const { registry, perception } = setupTools();
    perception.setHostiles(
      Array.from({ length: 50 }, (_, i) => ({
        id: i,
        kind: "zombie",
        category: "hostile" as const,
        position: { x: i, y: 64, z: i },
        distance: 5,
      })),
    );
    const out = await registry.invoke("main-brain", "perception.query", { what: "hostiles", radius: 16 }, CTX);
    expect(out.length).toBeLessThanOrEqual(801); // 800 + 省略号
  });

  it("perception.query 参数不合法 → 观察文本报错（不抛出）", async () => {
    const { registry } = setupTools();
    const out = await registry.invoke("main-brain", "perception.query", { what: "nearest_block" }, CTX);
    expect(out).toContain("names");
  });

  it("kb.exists：真实物品 true / 臆造物品 false", async () => {
    const { registry } = setupTools();
    expect(await registry.invoke("main-brain", "kb.exists", { name: "iron_pickaxe" }, CTX)).toContain('"exists":true');
    expect(await registry.invoke("main-brain", "kb.exists", { name: "generator" }, CTX)).toContain('"exists":false');
  });

  it("kb.getItem / getBlock / getFood / getBiome 暴露结构化常识", async () => {
    const { registry } = setupTools();
    expect(await registry.invoke("main-brain", "kb.getItem", { name: "iron_pickaxe" }, CTX)).toContain("stackSize");
    expect(await registry.invoke("main-brain", "kb.getBlock", { name: "iron_ore" }, CTX)).toContain("stone_pickaxe");
    expect(await registry.invoke("main-brain", "kb.getFood", { name: "bread" }, CTX)).toContain("foodPoints");
    expect(await registry.invoke("main-brain", "kb.getBiome", { name: "plains" }, CTX)).toContain("overworld");
  });

  it("kb.getRecipe / kb.getSmelting / kb.whatCanCraftFrom 返回结构化事实", async () => {
    const { registry } = setupTools();
    expect(await registry.invoke("main-brain", "kb.getRecipe", { item: "iron_pickaxe" }, CTX)).toContain("iron_ingot");
    expect(await registry.invoke("main-brain", "kb.getSmelting", { item: "raw_iron" }, CTX)).toContain("iron_ingot");
    const craftable = await registry.invoke("main-brain", "kb.whatCanCraftFrom", { items: ["oak_log"] }, CTX);
    const parsed = JSON.parse(craftable) as {
      candidates: string[];
      quantityChecked: boolean;
      note: string;
    };
    expect(parsed.candidates).toContain("oak_planks");
    expect(parsed.quantityChecked).toBe(false);
    expect(parsed.note).toContain("仍需结合背包数量");
  });

  it("kb.techPathTo / kb.validateGoal / kb.nextAchievable（背包+已完成里程碑聚合）", async () => {
    const { registry } = setupTools();
    const path = await registry.invoke("main-brain", "kb.techPathTo", { goal: "iron_pickaxe" }, CTX);
    expect(path).toContain("iron_pickaxe");
    expect(path).toContain("crafting_table"); // 前置链
    const invalid = await registry.invoke("main-brain", "kb.validateGoal", { goal: "generator" }, CTX);
    expect(invalid).toContain('"valid":false');
    const next = await registry.invoke("main-brain", "kb.nextAchievable", {}, CTX);
    expect(typeof next).toBe("string");
    expect(next.length).toBeGreaterThan(0);
  });

  it("memory.recall 召回长期记忆", async () => {
    const { registry, memory } = setupTools();
    await memory.writeFact({ content: "营地在 [12, 64, -8]，有床和箱子", source: "observed", entities: ["home"] });
    const out = await registry.invoke("main-brain", "memory.recall", { keywords: ["营地"] }, CTX);
    expect(out).toContain("营地在");
  });

  it("skills.describe 渐进披露技能目录与单项参数契约；skills.precheck 只读预检", async () => {
    const { registry } = setupTools();
    const desc = await registry.invoke("main-brain", "skills.describe", {}, CTX);
    expect(desc).toContain("mine.block");
    expect(desc).toContain("craft.item");
    expect(desc).toContain("survive.sleep");
    expect(desc).toContain("equip.bestArmor");
    expect(desc).toContain("参数不确定时");
    expect(desc).not.toContain('"properties"');
    const detail = await registry.invoke("main-brain", "skills.describe", { name: "mine.block" }, CTX);
    expect(detail).toContain("技能：mine.block");
    expect(detail).toContain("longrunning");
    expect(detail).toContain("参数 JSON Schema");
    expect(detail).toContain('"block"');
    expect(detail).toContain('"count"');
    const unknown = await registry.invoke("main-brain", "skills.describe", { name: "no.such.skill" }, CTX);
    expect(unknown).toContain("技能不存在");
    expect(unknown).toContain("省略 name");
    const reversed = await registry.invoke("main-brain", "skills.describe", { name: "block.place" }, CTX);
    expect(reversed).toContain("名称顺序写反");
    expect(reversed).toContain("place.block");
    const missing = await registry.invoke("main-brain", "skills.precheck", { name: "no.such.skill", args: {} }, CTX);
    expect(missing).toContain("技能不存在");
    // survive.eat 前置：背包无食物 → 预检未通过
    const eat = await registry.invoke("main-brain", "skills.precheck", { name: "survive.eat", args: {} }, CTX);
    expect(eat).toContain("预检未通过");
    expect(eat).toContain("no-food");
  });

  it("server.commandPreview：合法 ok / 非法给原因", async () => {
    const { registry } = setupTools();
    expect(await registry.invoke("main-brain", "server.commandPreview", { command: "/time set day" }, CTX)).toContain("ok");
    expect(await registry.invoke("main-brain", "server.commandPreview", { command: "time set day" }, CTX)).toContain(
      "必须以 /",
    );
    expect(
      await registry.invoke("main-brain", "server.commandPreview", { command: `/${"x".repeat(300)}` }, CTX),
    ).toContain("超过 256");
  });
});
