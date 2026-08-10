/**
 * B 层检索黄金集测试（docs/07.11：问题→期望命中文档，中英双语，含中文整句查询）。
 * 纯 JS BM25 + ftsTokenize 分词；全部离线、确定性。
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createGameData } from "@voxmind/game-data";
import type { IKnowledgeBase } from "../src/index";
import { createKnowledgeBase } from "../src/index";

let kb: IKnowledgeBase;
beforeAll(() => {
  kb = createKnowledgeBase({ gameData: createGameData() });
});

describe("检索黄金集（中文整句）", () => {
  it("「怎么找到铁矿」命中铁主题文档，snippet 含命中词上下文", () => {
    const hits = kb.docs.search("怎么找到铁矿");
    expect(hits[0]?.docId).toBe("iron-age.zh");
    expect(hits[0]?.snippet).toContain("铁");
  });

  it("「晚上怎么活下来」命中过夜主题文档", () => {
    const hits = kb.docs.search("晚上怎么活下来");
    expect(hits[0]?.docId).toBe("first-night.zh");
  });

  it("「how to survive the first night」命中英文过夜文档", () => {
    const hits = kb.docs.search("how to survive the first night");
    expect(hits[0]?.docId).toBe("first-night.en");
  });

  it("无关词「量子物理」无命中（不硬凑结果）", () => {
    expect(kb.docs.search("量子物理")).toEqual([]);
  });

  it("「下界 传送门」命中下界主题", () => {
    const hits = kb.docs.search("下界 传送门");
    expect(hits[0]?.docId).toBe("nether-portal.zh");
  });

  it("「实体触及距离」命中通用交互知识", () => {
    const hits = kb.docs.search("实体触及距离");
    expect(hits[0]?.docId).toBe("interaction-basics.zh");
  });

  it("「泥土 临时庇护」命中基础建造材料知识", () => {
    const hits = kb.docs.search("泥土 临时庇护");
    expect(hits[0]?.docId).toBe("building-materials.zh");
  });
});

describe("search 选项", () => {
  it("lang:'en' 只返回英文文档", () => {
    const hits = kb.docs.search("iron", { lang: "en" });
    expect(hits.length).toBeGreaterThan(0);
    for (const h of hits) expect(h.lang).toBe("en");
  });

  it("tags 过滤：只命中带 food 标签的文档", () => {
    const hits = kb.docs.search("食物", { tags: ["food"] });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.docId).toBe("food-basics.zh");
    for (const h of hits) expect(h.tags).toContain("food");
  });

  it("topK 截断生效且结果按分数降序", () => {
    const hits = kb.docs.search("the night", { lang: "en", topK: 2 });
    expect(hits.length).toBeLessThanOrEqual(2);
    for (let i = 1; i < hits.length; i++) {
      const prev = hits[i - 1];
      const cur = hits[i];
      expect(prev !== undefined && cur !== undefined && prev.score >= cur.score).toBe(true);
    }
  });

  it("命中结果携带 source/license 元数据（voxmind-curated）", () => {
    const hits = kb.docs.search("怎么找到铁矿");
    expect(hits[0]?.source).toBe("voxmind-curated");
  });
});

describe("read（全文/单节）", () => {
  it("read(docId) 返回全文：≥3 小节 + 元数据", () => {
    const doc = kb.docs.read("bed-respawn.zh");
    expect(doc?.sections.length).toBeGreaterThanOrEqual(3);
    expect(doc?.license).toBe("CC-BY-4.0");
    expect(doc?.lang).toBe("zh");
  });

  it("read(docId, section) 只返回该小节", () => {
    const doc = kb.docs.read("bed-respawn.zh", "床与羊毛的来源");
    expect(doc?.sections).toHaveLength(1);
    expect(doc?.sections[0]?.heading).toBe("床与羊毛的来源");
  });

  it("床知识区分设置重生点与成功跳过整晚", () => {
    const zh = kb.docs.read("bed-respawn.zh", "重生点机制");
    expect(zh?.sections[0]?.text).toContain("不是同一件事");
    expect(zh?.sections[0]?.text).toContain("服务器消息和执行结果");
    const en = kb.docs.read("bed-respawn.en", "How respawn points work");
    expect(en?.sections[0]?.text).toContain("not the same outcome");
    expect(en?.sections[0]?.text).toContain("server message");
    expect(en?.sections[0]?.text).toContain("execution result");
  });

  it("未知 docId / 未知小节 → null（诚实，不退化为全文）", () => {
    expect(kb.docs.read("no-such-doc")).toBeNull();
    expect(kb.docs.read("bed-respawn.zh", "不存在的小节")).toBeNull();
  });
});

describe("suggestKeywords（确定性，不走模型）", () => {
  it("suggestKeywords('末影珍珠') 含 'ender pearl'，不含原词", () => {
    const sugg = kb.docs.suggestKeywords("末影珍珠");
    expect(sugg).toContain("ender pearl");
    expect(sugg).not.toContain("末影珍珠");
  });

  it("同一输入两次调用结果完全一致（确定性排序）", () => {
    expect(kb.docs.suggestKeywords("挖矿")).toEqual(kb.docs.suggestKeywords("挖矿"));
    expect(kb.docs.suggestKeywords("nether")).toEqual(kb.docs.suggestKeywords("nether"));
  });

  it("语料双语覆盖：14 个主题 × 中英 = 28 篇", () => {
    expect(kb.status().docCount).toBe(28);
  });
});
