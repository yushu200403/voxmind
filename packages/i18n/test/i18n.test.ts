/**
 * @voxmind/i18n 测试：回退链 / 插值 / 缺键 / 语言检测 / 格式化 / 种子资源加载与键完整性。
 * @doc docs/14-i18n.md#146-本地化质量保障-必须
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { createI18n, loadLocaleDir } from "@voxmind/i18n";

const SYSTEM_LOCALES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "locales",
  "system",
);

function makeFixture() {
  return createI18n({
    resources: {
      "zh-CN": {
        "common.greet": "你好，{name}",
        "common.onlyZhCn": "只有简中",
      },
      "zh-TW": {
        "common.onlyZhTw": "只有繁中",
      },
      en: {
        "common.greet": "Hello, {name}",
        "common.onlyZhCn": "zh-CN wins first",
        "common.onlyEn": "English only",
      },
    },
    defaultLocale: "zh-CN",
    fallbacks: { "zh-TW": "zh-CN" },
  });
}

describe("回退链（zh-TW → zh-CN → en）", () => {
  const i18n = makeFixture();

  it("键在本 locale 命中时直接返回", () => {
    expect(i18n.t("common.onlyZhTw", undefined, "zh-TW")).toBe("只有繁中");
  });

  it("zh-TW 缺键走显式 fallback 到 zh-CN", () => {
    expect(i18n.t("common.onlyZhCn", undefined, "zh-TW")).toBe("只有简中");
  });

  it("zh-TW / zh-CN 都缺时兜底到 en", () => {
    expect(i18n.t("common.onlyEn", undefined, "zh-TW")).toBe("English only");
  });

  it("未知 locale 去区域码后仍缺则回退 en", () => {
    expect(i18n.t("common.onlyEn", undefined, "fr-FR")).toBe("English only");
  });

  it("has() 沿回退链判断", () => {
    expect(i18n.has("common.onlyEn", "zh-TW")).toBe(true);
    expect(i18n.has("common.nope", "zh-TW")).toBe(false);
  });
});

describe("插值", () => {
  const i18n = makeFixture();

  it("{var} 正常替换", () => {
    expect(i18n.t("common.greet", { name: "史蒂夫" })).toBe("你好，史蒂夫");
    expect(i18n.t("common.greet", { name: "Steve" }, "en")).toBe("Hello, Steve");
  });

  it("缺变量保留占位符且不抛错", () => {
    expect(i18n.t("common.greet", {})).toBe("你好，{name}");
    expect(i18n.t("common.greet")).toBe("你好，{name}");
  });

  it("非字符串变量转为字符串", () => {
    const i = createI18n({ resources: { en: { k: "n={n}" } }, defaultLocale: "en" });
    expect(i.t("k", { n: 42 })).toBe("n=42");
  });
});

describe("缺失键", () => {
  it("全链缺失时返回键名本身", () => {
    const i18n = makeFixture();
    expect(i18n.t("totally.missing.key")).toBe("totally.missing.key");
  });
});

describe("withLocale 绑定", () => {
  it("绑定后 t/has 默认使用该 locale，且可覆盖", () => {
    const i18n = makeFixture();
    const en = i18n.withLocale("en");
    expect(en.t("common.greet", { name: "Alex" })).toBe("Hello, Alex");
    expect(en.t("common.greet", { name: "小明" }, "zh-CN")).toBe("你好，小明");
    const zhTw = en.withLocale("zh-TW");
    expect(zhTw.t("common.onlyZhCn")).toBe("只有简中");
  });
});

describe("detectLanguage", () => {
  const i18n = makeFixture();

  it("中文长句 → zh 高置信", () => {
    const r = i18n.detectLanguage("帮我去矿洞里挖一组铁矿石回来");
    expect(r.lang).toBe("zh");
    expect(r.confidence).toBeGreaterThan(0.8);
  });

  it("英文长句 → en 高置信", () => {
    const r = i18n.detectLanguage("please go mine a stack of iron ore for me");
    expect(r.lang).toBe("en");
    expect(r.confidence).toBeGreaterThan(0.8);
  });

  it("中英混合但 CJK 占比 > 0.25 → zh", () => {
    const r = i18n.detectLanguage("帮我挖点 iron ore 吧谢谢啦");
    expect(r.lang).toBe("zh");
  });

  it("短文本（有效字符 < 4）置信度 < 0.5", () => {
    expect(i18n.detectLanguage("好的").confidence).toBeLessThan(0.5);
    expect(i18n.detectLanguage("ok").confidence).toBeLessThan(0.5);
  });

  it("空/纯符号文本 → 零置信", () => {
    const r = i18n.detectLanguage("!!! 123 ???");
    expect(r.confidence).toBe(0);
  });
});

describe("format（Intl）", () => {
  const i18n = makeFixture();

  it("number 按 locale 格式化", () => {
    expect(i18n.format.number(1234567.89, "en")).toBe("1,234,567.89");
  });

  it("date 输出含年份且不抛错", () => {
    // 1970-01-01T00:00:00Z；本地时区可能落在 1969-12-31，只断言包含合理年份
    expect(i18n.format.date(0, "en")).toMatch(/19(69|70)/);
    expect(i18n.format.date(0, "zh-CN")).toMatch(/19(69|70)/);
  });

  it("list 按 locale 连接（实测 en 用 and、zh 用 顿号/和）", () => {
    expect(i18n.format.list(["a", "b", "c"], "en")).toBe("a, b, and c");
    expect(i18n.format.list(["a", "b", "c"], "zh-CN")).toBe("a、b和c");
  });

  it("非法 locale 降级不抛错", () => {
    expect(() => i18n.format.number(1, "not a locale")).not.toThrow();
  });
});

describe("loadLocaleDir + 种子资源键完整性（docs/14.6）", () => {
  const resources = loadLocaleDir(SYSTEM_LOCALES_DIR);

  it("加载出 zh-CN 与 en 两个 locale", () => {
    expect(Object.keys(resources)).toEqual(expect.arrayContaining(["zh-CN", "en"]));
  });

  it("键以文件名为首段命名空间且 ≥ 15 键", () => {
    const zh = resources["zh-CN"];
    expect(zh).toBeDefined();
    const keys = Object.keys(zh ?? {});
    expect(keys.length).toBeGreaterThanOrEqual(15);
    for (const k of keys) expect(k.startsWith("common.")).toBe(true);
    expect(zh?.["common.player.status.idle"]).toBeTypeOf("string");
  });

  it("zh-CN 与 en 键集完全一致", () => {
    const zhKeys = Object.keys(resources["zh-CN"] ?? {}).sort();
    const enKeys = Object.keys(resources["en"] ?? {}).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(zhKeys.length).toBeGreaterThan(0);
  });

  it("同键的 {var} 占位符集合一致（占位符校验）", () => {
    const placeholders = (s: string): string[] =>
      [...s.matchAll(/\{([A-Za-z0-9_.-]+)\}/g)].map((m) => m[1] ?? "").sort();
    const zh = resources["zh-CN"] ?? {};
    const en = resources["en"] ?? {};
    for (const key of Object.keys(zh)) {
      expect(placeholders(en[key] ?? ""), `placeholders differ for ${key}`).toEqual(
        placeholders(zh[key] ?? ""),
      );
    }
  });

  it("种子资源可直接驱动 t()", () => {
    const i18n = createI18n({ resources, defaultLocale: "zh-CN" });
    expect(i18n.t("common.player.status.mining", { block: "铁矿石" })).toBe("正在挖掘 铁矿石");
    expect(i18n.t("common.skill.progress.step", { skill: "mine", step: 2, total: 5 }, "en")).toBe(
      "Skill mine in progress: step 2/5",
    );
  });
});
