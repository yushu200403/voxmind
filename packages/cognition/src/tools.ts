/**
 * 只读工具注册清单（docs/03 · 3.5.2；kb 命名以 docs/07.10 为单一事实源）。
 * 主决策授权全部下述工具；研究子代理仅 kb.* + memory.recall。全部只读，无写工具。
 */
import { z } from "zod";
import type { ILogger, ItemReq } from "@voxmind/core";
import type { IKnowledgeBase } from "@voxmind/knowledge";
import type { ILongTermMemory } from "@voxmind/memory";
import type { IPerceptionQuery, LandmarkKind } from "@voxmind/perception";
import type { ISkillRegistry, SkillContext } from "@voxmind/skills";
import type { CognitionToolDef, IGoalStack, IToolRegistry } from "./contracts";
import { errMsg, preview, safeJsonStringify } from "./util";

/** skills.precheck 用只读 SkillContext 基座（signal/reportProgress/checkpoint 由本层补齐）。 */
export type SkillCtxBase = Omit<SkillContext, "signal" | "reportProgress" | "checkpoint">;

const PERCEPTION_RESULT_MAX = 800;
const SPATIAL_RESULT_MAX = 1600;
const DOC_READ_MAX = 4000;
const SERVER_COMMAND_MAX = 256;

const LANDMARK_KINDS: readonly string[] = [
  "spawn",
  "bed",
  "home",
  "chest",
  "crafting_table",
  "furnace",
  "ore_vein",
  "village",
  "portal",
  "custom",
];

export const RESEARCH_TOOL_NAMES: readonly string[] = [
  "kb.exists",
  "kb.getItem",
  "kb.getBlock",
  "kb.getRecipe",
  "kb.getSmelting",
  "kb.requirementsFor",
  "kb.getMob",
  "kb.getFood",
  "kb.getBiome",
  "kb.whatCanCraftFrom",
  "kb.search",
  "kb.read",
  "kb.suggestKeywords",
  "kb.techPathTo",
  "kb.nextAchievable",
  "kb.validateGoal",
  "memory.recall",
];

export const MAIN_BRAIN_TOOL_NAMES: readonly string[] = [
  "perception.query",
  ...RESEARCH_TOOL_NAMES,
  "goal.view",
  "skills.describe",
  "skills.precheck",
  "server.commandPreview",
];

interface ToolDeps {
  registry: IToolRegistry;
  perceptionQuery: IPerceptionQuery;
  knowledge: IKnowledgeBase;
  memory: ILongTermMemory;
  goalStack: IGoalStack;
  skillRegistry: ISkillRegistry;
  logger: ILogger;
  skillCtxBase?: SkillCtxBase;
}

/** zod schema → CognitionToolDef（execute 内先 safeParse，参数错误回观察文本）。 */
function tool<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  run: (args: z.output<S>, ctx: { correlationId: string }) => Promise<string> | string,
): CognitionToolDef {
  return {
    name,
    description,
    parameters: z.toJSONSchema(schema) as Record<string, unknown>,
    readonly_: true,
    async execute(args, ctx) {
      const parsed = schema.safeParse(args ?? {});
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((i) => `${i.path.map((p) => String(p)).join(".") || "(root)"}: ${i.message}`)
          .join("; ");
        return `参数校验失败：${detail}`;
      }
      return await run(parsed.data as z.output<S>, ctx);
    },
  };
}

/** 无注入 skillCtxBase 时的降级只读上下文（act 为抛错代理：预检不得产生世界动作）。 */
function fallbackCtxBase(deps: ToolDeps): SkillCtxBase {
  const act = new Proxy(
    {},
    {
      get: (_t, prop) => () => {
        throw new Error(`只读预检上下文不可执行动作：${String(prop)}`);
      },
    },
  ) as SkillCtxBase["act"];
  return {
    world: deps.perceptionQuery,
    act,
    caps: {
      has: () => false,
      mcVersion: () => "1.21.1",
      libVersions: () => ({}),
    },
    kb: {
      exists: (name) => deps.knowledge.facts.exists(name).exists,
      getBlock: (name) => deps.knowledge.facts.getBlock(name),
      getRecipe: (item) => deps.knowledge.facts.getRecipe(item),
      getSmelting: (item) => deps.knowledge.facts.getSmelting(item),
      requirementsFor: (item, count = 1) => {
        const tree = deps.knowledge.facts.requirementsFor(item, count);
        if (tree === null) return null;
        const first = tree.recipes[0];
        const needed: ItemReq[] =
          first !== undefined ? first.ingredients.map((i) => ({ name: i.name, count: i.count })) : [];
        const missing = deps.perceptionQuery.hasItems(needed).missing;
        return { needed, missing };
      },
    },
    log: deps.logger,
    registerLandmark: () => {},
  };
}

export function registerCognitionTools(deps: ToolDeps): void {
  const q = deps.perceptionQuery;
  const kb = deps.knowledge;

  const defs: CognitionToolDef[] = [
    tool(
      "perception.query",
      "查询世界模型：自身、环境、背包、敌对生物、方块、实体、地标、局部空间、指定目标即时可交互性或路径可达性。空间与目标检查只读且有界。",
      z.object({
        what: z.enum([
          "self",
          "environment",
          "inventory",
          "hostiles",
          "nearest_block",
          "blocks_in_radius",
          "nearest_entity",
          "landmark",
          "path_probe",
          "spatial_context",
          "target_inspect",
        ]),
        names: z.array(z.string()).optional(),
        radius: z.number().positive().optional(),
        limit: z.number().int().positive().max(128).optional(),
        category: z.enum(["player", "hostile", "passive", "neutral", "other", "unknown"]).optional(),
        target: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
        targetKind: z.enum(["block", "entity", "position"]).optional(),
        entityId: z.number().int().nonnegative().optional(),
        budgetMs: z.number().int().positive().max(200).optional(),
      }),
      async (a) => {
        let result: unknown;
        switch (a.what) {
          case "self":
            result = q.self();
            break;
          case "environment":
            result = q.env();
            break;
          case "inventory":
            result = q.inventory();
            break;
          case "hostiles":
            result = q.hostilesNear(a.radius ?? 16);
            break;
          case "nearest_block": {
            const names = a.names ?? [];
            if (names.length === 0) return "参数缺失：nearest_block 需要 names（方块 canonical 名列表）";
            result = q.nearestBlock({ names }, a.radius ?? 64);
            break;
          }
          case "blocks_in_radius": {
            const names = a.names ?? [];
            if (names.length === 0) return "参数缺失：blocks_in_radius 需要 names（方块 canonical 名列表）";
            result = q.blocksInRadius({ names }, a.radius ?? 16, a.limit ?? 32);
            break;
          }
          case "nearest_entity":
            result = q.nearestEntity({
              ...(a.names !== undefined ? { kinds: a.names } : {}),
              ...(a.category !== undefined ? { category: a.category } : {}),
              ...(a.radius !== undefined ? { maxDist: a.radius } : {}),
            });
            break;
          case "landmark": {
            const kind = a.names?.[0];
            if (kind === undefined || !LANDMARK_KINDS.includes(kind)) {
              return `参数缺失：landmark 需要 names[0] 为地标类型（${LANDMARK_KINDS.join("/")}）`;
            }
            result = q.landmark(kind as LandmarkKind);
            break;
          }
          case "path_probe":
            if (a.target === undefined) return "参数缺失：path_probe 需要 target 坐标";
            result = await q.pathProbe(a.target, a.budgetMs ?? 40);
            break;
          case "spatial_context":
            if (
              a.radius !== undefined &&
              (!Number.isInteger(a.radius) || a.radius < 1 || a.radius > 4)
            ) {
              return "参数无效：spatial_context 的 radius 只能为 1–4 的整数";
            }
            return preview(
              safeJsonStringify(q.spatialContext(a.radius ?? 2)),
              SPATIAL_RESULT_MAX,
            );
          case "target_inspect": {
            const kind = a.targetKind ?? (a.entityId !== undefined ? "entity" : "position");
            if (kind === "entity" && a.entityId === undefined && a.target === undefined) {
              return "参数缺失：实体 target_inspect 需要 entityId 或 target 坐标";
            }
            if (kind !== "entity" && a.target === undefined) {
              return "参数缺失：target_inspect 需要 target 坐标";
            }
            result =
              kind === "entity"
                ? a.entityId !== undefined
                  ? q.inspectTarget({
                      kind,
                      entityId: a.entityId,
                      ...(a.target !== undefined ? { position: a.target } : {}),
                    })
                  : q.inspectTarget({ kind, position: a.target! })
                : q.inspectTarget({ kind, position: a.target! });
            if (result === null && kind === "entity") return "目标实体已不在当前观测中";
            break;
          }
        }
        return preview(safeJsonStringify(result), PERCEPTION_RESULT_MAX);
      },
    ),

    // ── A 层结构化事实 ──
    tool("kb.exists", "查询某物品/方块/实体在原版 1.21.1 是否存在（canonical 名或中文名）。", z.object({ name: z.string() }), (a) =>
      safeJsonStringify(kb.facts.exists(a.name)),
    ),
    tool("kb.getItem", "查询物品名称、显示名、堆叠上限等结构化事实。", z.object({ name: z.string() }), (a) =>
      safeJsonStringify(kb.facts.getItem(a.name)),
    ),
    tool("kb.getBlock", "查询方块硬度、可采集工具、掉落物与可挖掘性。", z.object({ name: z.string() }), (a) =>
      safeJsonStringify(kb.facts.getBlock(a.name)),
    ),
    tool("kb.getRecipe", "查询物品的合成配方（无配方返回 null）。", z.object({ item: z.string() }), (a) =>
      safeJsonStringify(kb.facts.getRecipe(a.item)),
    ),
    tool("kb.getSmelting", "查询物品的熔炼配方（无返回 null）。", z.object({ item: z.string() }), (a) =>
      safeJsonStringify(kb.facts.getSmelting(a.item)),
    ),
    tool(
      "kb.requirementsFor",
      "递归展开合成某物品所需的材料树。",
      z.object({ item: z.string(), count: z.number().int().positive().optional() }),
      (a) => preview(safeJsonStringify(kb.facts.requirementsFor(a.item, a.count ?? 1)), 1600),
    ),
    tool("kb.getMob", "查询生物资料（敌对性/血量）。", z.object({ name: z.string() }), (a) =>
      safeJsonStringify(kb.facts.getMob(a.name)),
    ),
    tool("kb.getFood", "查询食物恢复的饥饿值与饱和度。", z.object({ name: z.string() }), (a) =>
      safeJsonStringify(kb.facts.getFood(a.name)),
    ),
    tool("kb.getBiome", "查询生态域的维度、类别、温度与降水信息。", z.object({ name: z.string() }), (a) =>
      safeJsonStringify(kb.facts.getBiome(a.name)),
    ),
    tool(
      "kb.whatCanCraftFrom",
      "给定材料种类列表，查询配方原料种类均包含在其中的候选产物；不核对库存数量，不能证明当前一定可合成。",
      z.object({ items: z.array(z.string()) }),
      (a) =>
        safeJsonStringify({
          candidates: kb.facts.whatCanCraftFrom(a.items),
          quantityChecked: false,
          note: "这里只匹配材料种类；提交合成前仍需结合背包数量、配方与工作台条件核实。",
        }),
    ),

    // ── B 层攻略全文 ──
    tool(
      "kb.search",
      "攻略知识库全文检索（中英皆可）。",
      z.object({ keywords: z.string(), topK: z.number().int().positive().max(10).optional() }),
      (a) => {
        const hits = kb.docs.search(a.keywords, a.topK !== undefined ? { topK: a.topK } : {});
        return hits.length === 0
          ? "（无检索结果；可用 kb.suggestKeywords 换词重查）"
          : hits.map((h) => `- [${h.docId}] ${h.title}：${h.snippet}`).join("\n");
      },
    ),
    tool(
      "kb.read",
      "阅读攻略文档全文或指定小节。",
      z.object({ docId: z.string(), section: z.string().optional() }),
      (a) => {
        const doc = kb.docs.read(a.docId, a.section);
        if (doc === null) return `文档不存在：${a.docId}`;
        const body = doc.sections.map((s) => `## ${s.heading}\n${s.text}`).join("\n");
        return preview(`# ${doc.title}\n${body}`, DOC_READ_MAX);
      },
    ),
    tool("kb.suggestKeywords", "检索无果时的同义/相关关键词建议。", z.object({ topic: z.string() }), (a) =>
      safeJsonStringify(kb.docs.suggestKeywords(a.topic)),
    ),

    // ── C 层常见进度参考图 ──
    tool("kb.techPathTo", "查询到目标的一条常见进度参考链；不是开放世界中的唯一或必要路线。", z.object({ goal: z.string() }), (a) => {
      const path = kb.tech.pathTo(a.goal);
      return path === null
        ? `目标不在科技树：${a.goal}（可用 kb.validateGoal 或 kb.exists 核实）`
        : path.map((n) => `- ${n.id}（${n.kind}）：${n.desc}`).join("\n");
    }),
    tool(
      "kb.nextAchievable",
      "根据当前背包与已完成里程碑，列出参考图中满足前置的候选节点；不替你选择下一步。",
      z.object({}),
      async () => {
        const inv: Record<string, number> = {};
        for (const it of q.inventory()?.items ?? []) inv[it.name] = (inv[it.name] ?? 0) + it.count;
        const nodes = await deps.goalStack.tree();
        const caps = new Set(
          nodes.filter((n) => n.kind === "milestone" && n.status === "completed").map((n) => n.id),
        );
        const next = kb.tech.nextAchievable(inv, caps);
        return next.length === 0 ? "（暂无可推进节点）" : next.map((n) => `- ${n.id}：${n.desc}`).join("\n");
      },
    ),
    tool("kb.validateGoal", "校验目标是否为已知科技节点或真实存在的原版对象；不证明具体路线可达。", z.object({ goal: z.string() }), (a) =>
      safeJsonStringify(kb.tech.validateGoal(a.goal)),
    ),

    // ── 记忆 / 目标栈 / 技能 / 服务器命令 ──
    tool(
      "memory.recall",
      "召回相关长期记忆。",
      z.object({
        text: z.string().optional(),
        keywords: z.array(z.string()).optional(),
        k: z.number().int().positive().max(20).optional(),
      }),
      async (a) => {
        const hits = await deps.memory.recall({
          ...(a.text !== undefined ? { text: a.text } : {}),
          ...(a.keywords !== undefined ? { keywords: a.keywords } : {}),
          k: a.k ?? 5,
        });
        return hits.length === 0
          ? "（无相关记忆）"
          : hits.map((h) => `- [${h.type}] ${h.content}（重要度 ${h.importance.toFixed(2)}，${h.ageNote}）`).join("\n");
      },
    ),
    tool("goal.view", "查看当前目标/任务栈。", z.object({}), () => deps.goalStack.projectText()),
    tool(
      "skills.describe",
      "不传 name 时列出技能目录；指定 name 时读取该技能的说明、标签与完整参数 JSON Schema。",
      z.object({ name: z.string().min(1).optional() }),
      (a) => {
        const skills = deps.skillRegistry.list();
        if (a.name === undefined) {
          return skills.length === 0
            ? "（无已注册技能）"
            : [
                "可用技能目录（参数不确定时，请用 skills.describe({ name }) 读取完整契约）：",
                ...skills.map((d) => `- ${d.name} [${d.tags.join(", ")}]：${d.description}`),
              ].join("\n");
        }
        const skill = skills.find((candidate) => candidate.name === a.name);
        if (skill === undefined) {
          const reversedName = a.name.split(".").reverse().join(".");
          const reversedSkill = skills.find((candidate) => candidate.name === reversedName);
          const suggestion =
            reversedSkill === undefined
              ? ""
              : ` 你可能把名称顺序写反了；可用技能是 ${reversedSkill.name}。`;
          return `技能不存在：${a.name}。${suggestion}省略 name 可列出当前可用技能目录。`;
        }
        return [
          `技能：${skill.name}`,
          `说明：${skill.description}`,
          `标签：${skill.tags.join(", ") || "（无）"}`,
          `参数 JSON Schema：${safeJsonStringify(skill.argsJsonSchema)}`,
        ].join("\n");
      },
    ),
    tool(
      "skills.precheck",
      "检查某技能在当前世界状态下的前置条件是否满足（只读，不执行任何动作）。",
      z.object({ name: z.string(), args: z.record(z.string(), z.unknown()).optional() }),
      (a) => {
        const skill = deps.skillRegistry.get(a.name);
        if (skill === null) return `技能不存在：${a.name}`;
        const parsed = (skill.argsSchema as z.ZodType).safeParse(a.args ?? {});
        if (!parsed.success) {
          return `技能参数校验失败：${parsed.error.issues.map((i) => i.message).join("; ")}`;
        }
        const base = deps.skillCtxBase ?? fallbackCtxBase(deps);
        const ctrl = new AbortController();
        const ctx: SkillContext = {
          ...base,
          signal: ctrl.signal,
          reportProgress: () => {},
          checkpoint: () => {},
        };
        try {
          const pre = skill.preconditions(parsed.data as never, ctx);
          return pre.ok
            ? `预检通过：${a.name} 当前可执行`
            : `预检未通过：${safeJsonStringify(pre.error)}`;
        } catch (e) {
          return `预检异常：${errMsg(e)}`;
        }
      },
    ),
    tool(
      "server.commandPreview",
      "校验服务器命令格式（长度≤256 且以 / 开头）；权限由服务器最终判定。",
      z.object({ command: z.string() }),
      (a) => {
        if (!a.command.startsWith("/")) return "无效：服务器命令必须以 / 开头";
        if (a.command.length > SERVER_COMMAND_MAX) return `无效：命令长度超过 ${SERVER_COMMAND_MAX} 字符`;
        return "ok：命令格式合法";
      },
    ),
  ];

  for (const d of defs) deps.registry.register(d);
  deps.registry.grant("main-brain", [...MAIN_BRAIN_TOOL_NAMES]);
  deps.registry.grant("research", [...RESEARCH_TOOL_NAMES]);
}
