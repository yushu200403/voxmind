/**
 * 中文/混合文本 FTS 预分词（docs/07.4.1 [必须]）。
 * Intl.Segmenter('zh') 词粒度分词，仅保留 word-like token（含英文/数字/下划线标识符），词间单空格。
 * 本机 Node 24.18.0 实测：'在河边发现了铁矿' → '在 河 边 发现 了 铁 矿'；'铁矿' → '铁 矿'
 * ——文档侧与查询侧走同一分词函数，token 粒度一致，MATCH 命中不依赖分词器的上下文歧义。
 * @doc docs/12-persistence-config.md#121-存储选型原则
 */
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

export function ftsTokenize(text: string): string {
  const tokens: string[] = [];
  for (const seg of segmenter.segment(text)) {
    if (seg.isWordLike) tokens.push(seg.segment);
  }
  return tokens.join(" ");
}

/**
 * 把查询文本转成 FTS5 MATCH 表达式：逐 token 加双引号（防 FTS 查询语法注入），
 * 空格连接（隐式 AND）。分词后无有效 token 时返回 null（调用方走结构化过滤路径）。
 */
export function buildFtsMatch(text: string): string | null {
  const tok = ftsTokenize(text);
  if (tok === "") return null;
  return tok
    .split(" ")
    .map((t) => `"${t.replaceAll('"', '""')}"`)
    .join(" ");
}
