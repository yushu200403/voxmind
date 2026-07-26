/**
 * 认知层内部工具：文本截断、安全 JSON、结构化文本解析、关键词切分。
 * 领域逻辑不在此（纯函数，无 I/O）。
 */
import type { ZodType } from "zod";

/** 截断文本（超长补省略号）。 */
export function preview(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

/** JSON.stringify 安全包装（循环引用等异常不抛出）。 */
export function safeJsonStringify(v: unknown): string {
  try {
    const s = JSON.stringify(v);
    return s === undefined ? "null" : s;
  } catch {
    // 序列化失败按占位文本处理（观测用途，不吞领域错误）
    return "[unserializable]";
  }
}

export type ParsedJson<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * 从模型正文里解析 JSON 并过 zod 校验：
 * 剥 markdown 代码围栏，宽容截取首个 '{' 到最后一个 '}'。
 */
export function parseJsonWithSchema<T>(text: string, schema: ZodType<T>): ParsedJson<T> {
  const stripped = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  const body = start >= 0 && end > start ? stripped.slice(start, end + 1) : stripped;
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch (e) {
    return { ok: false, error: `JSON 解析失败：${e instanceof Error ? e.message : String(e)}` };
  }
  const r = schema.safeParse(data);
  if (!r.success) {
    return {
      ok: false,
      error: r.error.issues
        .map((i) => `${i.path.map((p) => String(p)).join(".") || "(root)"}: ${i.message}`)
        .join("; "),
    };
  }
  return { ok: true, value: r.data };
}

/**
 * 中英混合分词取前 max 词（记忆召回关键词用）。
 * Intl.Segmenter('zh') 已在本机实测可用（ENGINEERING.md §6）；异常时退回按分隔符切分。
 */
export function splitKeywords(text: string, max: number): string[] {
  const t = text.trim();
  if (t === "") return [];
  let words: string[];
  try {
    const seg = new Intl.Segmenter("zh", { granularity: "word" });
    words = [...seg.segment(t)].filter((s) => s.isWordLike === true).map((s) => s.segment);
  } catch {
    // Segmenter 不可用时的降级切分（平台差异兜底，非吞错）
    words = t.split(/[\s,，。;；:：、]+/).filter((w) => w !== "");
  }
  return words.slice(0, max);
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
