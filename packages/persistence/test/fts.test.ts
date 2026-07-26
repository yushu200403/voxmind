import { describe, expect, it } from "vitest";
import { ftsTokenize } from "@voxmind/persistence";

describe("ftsTokenize", () => {
  it("中文按词切分、词间空格", () => {
    const out = ftsTokenize("在河边发现了铁矿");
    expect(out.split(" ")).toContain("发现");
    expect(out).not.toMatch(/ {2}/); // 无连续空格
    expect(out.length).toBeGreaterThan(0);
  });

  it("查询词与文档侧分词一致（'铁矿' 的 token 都出现在长句 token 中）", () => {
    const docToks = new Set(ftsTokenize("在河边发现了铁矿").split(" "));
    for (const t of ftsTokenize("铁矿").split(" ")) {
      expect(docToks.has(t)).toBe(true);
    }
  });

  it("保留英文/数字 token（含下划线标识符）", () => {
    const out = ftsTokenize("在 x=120 处有 iron_ore 和 abc123");
    const toks = out.split(" ");
    expect(toks).toContain("iron_ore");
    expect(toks).toContain("120");
    expect(toks).toContain("abc123");
  });

  it("空串与纯标点返回空串", () => {
    expect(ftsTokenize("")).toBe("");
    expect(ftsTokenize("！？。，,.!?")).toBe("");
  });
});
