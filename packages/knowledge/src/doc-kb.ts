/**
 * B 层：攻略全文检索（docs/07.4）——自研纯 JS BM25 倒排索引。
 * 刻意不用 SQLite：数据库驱动只准出现在 persistence 包（架构铁律）；本层语料量小
 * （策展 markdown），内存倒排足够，且与 persistence 共用同一个 ftsTokenize
 * （Intl.Segmenter 中文分词，文档侧/查询侧同函数，token 粒度一致）。
 *
 * 语料：包内 corpus/*.md（import.meta.url 定位），frontmatter 携带
 * title/tags/lang/source/license 元数据，正文按「## 小节」分块，每小节一个索引块。
 * BM25 参数 k1=1.2、b=0.75；文档得分取最佳小节；snippet 取命中词所在句 ±40 字符。
 * suggestKeywords：内置中英同义表 + 索引词项前缀匹配，频率降序+字典序排序，
 * 确定性且不含原词（docs/07.4.2）。
 * @doc docs/07-knowledge-base.md#74-非结构化攻略层b离线全文检索
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ftsTokenize } from "@voxmind/persistence";
import type { DocContent, IDocKB, SearchHit } from "./contracts";
import { SYNONYM_GROUPS } from "./synonyms";

const BM25_K1 = 1.2;
const BM25_B = 0.75;

interface DocRecord {
  docId: string;
  title: string;
  tags: string[];
  lang: string;
  source: string;
  license: string;
  sections: Array<{ heading: string; text: string }>;
}

interface ChunkRecord {
  docIdx: number;
  sectionIdx: number;
  /** term → 词频（term 已小写化）。 */
  tf: Map<string, number>;
  len: number;
}

export interface DocKB extends IDocKB {
  readonly docCount: number;
}

function tokenize(text: string): string[] {
  const norm = ftsTokenize(text).toLowerCase();
  return norm === "" ? [] : norm.split(" ");
}

function parseDoc(docId: string, rawInput: string): DocRecord {
  const raw = rawInput.replaceAll("\r\n", "\n");
  const meta: Record<string, string> = {};
  let body = raw;
  if (raw.startsWith("---")) {
    const end = raw.indexOf("\n---", 3);
    if (end !== -1) {
      const header = raw.slice(raw.indexOf("\n") + 1, end);
      const afterMarker = raw.indexOf("\n", end + 1);
      body = afterMarker === -1 ? "" : raw.slice(afterMarker + 1);
      for (const line of header.split("\n")) {
        const idx = line.indexOf(":");
        if (idx > 0) meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
  }
  const tags = (meta["tags"] ?? "")
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t !== "");

  const sections: Array<{ heading: string; text: string }> = [];
  let heading = "";
  let buf: string[] = [];
  const flush = (): void => {
    const text = buf.join("\n").trim();
    if (heading !== "" || text !== "") sections.push({ heading, text });
    buf = [];
  };
  for (const line of body.split("\n")) {
    const m = /^##\s+(.+)$/.exec(line);
    const h = m?.[1];
    if (h !== undefined) {
      flush();
      heading = h.trim();
    } else {
      buf.push(line);
    }
  }
  flush();

  return {
    docId,
    title: meta["title"] ?? docId,
    tags,
    lang: meta["lang"] ?? "zh",
    source: meta["source"] ?? "voxmind-curated",
    license: meta["license"] ?? "CC-BY-4.0",
    sections,
  };
}

function makeSnippet(text: string, qTokens: string[]): string {
  const flat = text.replaceAll("\n", " ");
  const lower = flat.toLowerCase();
  let hitPos = -1;
  let hitLen = 0;
  for (const q of qTokens) {
    const p = lower.indexOf(q);
    if (p !== -1 && (hitPos === -1 || p < hitPos)) {
      hitPos = p;
      hitLen = q.length;
    }
  }
  if (hitPos === -1) {
    return flat.slice(0, 80).trim() + (flat.length > 80 ? "…" : "");
  }
  const boundary = /[。！？!?.；;]/;
  let sentStart = 0;
  for (let i = hitPos - 1; i >= 0; i--) {
    const ch = flat[i];
    if (ch !== undefined && boundary.test(ch)) {
      sentStart = i + 1;
      break;
    }
  }
  let sentEnd = flat.length;
  for (let i = hitPos + hitLen; i < flat.length; i++) {
    const ch = flat[i];
    if (ch !== undefined && boundary.test(ch)) {
      sentEnd = i + 1;
      break;
    }
  }
  const winStart = Math.max(sentStart, hitPos - 40);
  const winEnd = Math.min(sentEnd, hitPos + hitLen + 40);
  const prefix = winStart > 0 ? "…" : "";
  const suffix = winEnd < flat.length ? "…" : "";
  return prefix + flat.slice(winStart, winEnd).trim() + suffix;
}

export function createDocKB(options?: { corpusDir?: string }): DocKB {
  const corpusDir = options?.corpusDir ?? fileURLToPath(new URL("../corpus/", import.meta.url));

  // ── 启动扫描 + 建索引（确定性：文件名排序）─────────────
  const docs: DocRecord[] = [];
  const chunks: ChunkRecord[] = [];
  const df = new Map<string, number>(); // term → 含该词的块数
  const termFreq = new Map<string, number>(); // term → 全库出现次数（suggest 排序用）

  const files = readdirSync(corpusDir)
    .filter((f) => f.endsWith(".md"))
    .sort();
  for (const file of files) {
    const rec = parseDoc(file.slice(0, -".md".length), readFileSync(join(corpusDir, file), "utf8"));
    docs.push(rec);
    const docIdx = docs.length - 1;
    rec.sections.forEach((sec, sectionIdx) => {
      // 标题词计入每个小节块：查标题词可命中该文档任意小节（略抬 df，可接受）。
      const toks = tokenize(`${rec.title} ${sec.heading} ${sec.text}`);
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      for (const [t, c] of tf) {
        df.set(t, (df.get(t) ?? 0) + 1);
        termFreq.set(t, (termFreq.get(t) ?? 0) + c);
      }
      chunks.push({ docIdx, sectionIdx, tf, len: toks.length });
    });
  }
  const avgLen = chunks.reduce((s, c) => s + c.len, 0) / Math.max(1, chunks.length);
  const totalChunks = chunks.length;

  function search(
    keywords: string,
    opts?: { topK?: number; tags?: string[]; lang?: "zh" | "en" | "auto" },
  ): SearchHit[] {
    const topK = opts?.topK ?? 5;
    const lang = opts?.lang ?? "auto";
    const wantTags = opts?.tags ?? [];
    const qTokens = [...new Set(tokenize(keywords))];
    if (qTokens.length === 0 || topK <= 0) return [];

    const bestByDoc = new Map<number, { score: number; chunk: ChunkRecord }>();
    for (const chunk of chunks) {
      const doc = docs[chunk.docIdx];
      if (doc === undefined) continue;
      if (lang !== "auto" && doc.lang !== lang) continue;
      if (!wantTags.every((t) => doc.tags.includes(t))) continue;
      let score = 0;
      for (const q of qTokens) {
        const tf = chunk.tf.get(q);
        if (tf === undefined) continue;
        const dfq = df.get(q) ?? 0;
        const idf = Math.log(1 + (totalChunks - dfq + 0.5) / (dfq + 0.5));
        score +=
          (idf * (tf * (BM25_K1 + 1))) /
          (tf + BM25_K1 * (1 - BM25_B + BM25_B * (chunk.len / avgLen)));
      }
      if (score <= 0) continue;
      const prev = bestByDoc.get(chunk.docIdx);
      if (prev === undefined || score > prev.score) bestByDoc.set(chunk.docIdx, { score, chunk });
    }

    const hits: SearchHit[] = [];
    for (const [docIdx, { score, chunk }] of bestByDoc) {
      const doc = docs[docIdx];
      if (doc === undefined) continue;
      const sec = doc.sections[chunk.sectionIdx];
      hits.push({
        docId: doc.docId,
        title: doc.title,
        snippet: makeSnippet(sec?.text ?? "", qTokens),
        score: Math.round(score * 1000) / 1000,
        tags: [...doc.tags],
        source: doc.source,
        lang: doc.lang,
      });
    }
    hits.sort((a, b) => b.score - a.score || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
    return hits.slice(0, topK);
  }

  function read(docId: string, section?: string): DocContent | null {
    const doc = docs.find((d) => d.docId === docId);
    if (doc === undefined) return null;
    let sections = doc.sections.map((s) => ({ ...s }));
    if (section !== undefined) {
      const match =
        doc.sections.find((s) => s.heading === section) ??
        doc.sections.find((s) => s.heading.includes(section));
      if (match === undefined) return null; // 小节不存在：诚实返回 null，不退化为全文。
      sections = [{ ...match }];
    }
    return {
      docId: doc.docId,
      title: doc.title,
      sections,
      source: doc.source,
      license: doc.license,
      lang: doc.lang,
    };
  }

  function suggestKeywords(topic: string): string[] {
    const t = topic.trim().toLowerCase();
    if (t === "") return [];
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (w: string): void => {
      const key = w.toLowerCase();
      if (key === t || seen.has(key)) return; // 换词建议不含原词。
      seen.add(key);
      out.push(w);
    };
    const qTokens = tokenize(topic);

    // 1) 同义词组：整词相等 / 查询 token 相等 / 与整个查询互为前缀（≥2 字符时）。
    for (const group of SYNONYM_GROUPS) {
      const hit = group.some((m) => {
        const ml = m.toLowerCase();
        return ml === t || qTokens.includes(ml) || (t.length >= 2 && (ml.startsWith(t) || t.startsWith(ml)));
      });
      if (hit) for (const m of group) push(m);
    }

    // 2) 索引词项前缀匹配：频率降序 + 字典序（确定性），最多补 5 个。
    const prefixes = [t, ...qTokens.filter((q) => q.length >= 2 && q !== t)];
    const cands: Array<{ term: string; freq: number }> = [];
    for (const [term, freq] of termFreq) {
      if (term === t || seen.has(term)) continue;
      if (prefixes.some((p) => term !== p && term.startsWith(p))) cands.push({ term, freq });
    }
    cands.sort((a, b) => b.freq - a.freq || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
    for (const c of cands.slice(0, 5)) push(c.term);

    return out.slice(0, 10);
  }

  return { search, read, suggestKeywords, docCount: docs.length };
}
