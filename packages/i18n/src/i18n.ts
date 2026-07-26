/**
 * i18n 运行时实现。契约见 ./contracts.ts。
 * @doc docs/14-i18n.md#143-资源组织与运行时
 *
 * 要点：
 *  - t()：{var} 插值（缺变量保留占位符不炸）；键沿回退链查找
 *    （locale → 显式 fallback → 去区域码 → 'en'），仍缺失返回键名本身；
 *  - detectLanguage：CJK 统一表意文字占比启发式 + 长度惩罚（短文本低置信）；
 *  - loadLocaleDir(dir)：读 dir/<locale>/*.json，嵌套对象压平为点分键，
 *    文件名作首段命名空间，合并为扁平资源。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { CreateI18nOptions, I18nResources, II18n, LanguageDetection } from "./contracts";

const ULTIMATE_FALLBACK = "en";

/** {var} 占位符插值；缺失变量保留 `{var}` 原样。 */
function interpolate(template: string, vars?: Record<string, unknown>): string {
  if (!vars) return template;
  return template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (match, name: string) => {
    const v = vars[name];
    return v === undefined ? match : String(v);
  });
}

/** 构造某 locale 的回退链（含自身，去重，末尾兜底 'en'）。 */
function buildFallbackChain(locale: string, fallbacks: Record<string, string>): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = locale;
  while (cur !== undefined && !seen.has(cur)) {
    chain.push(cur);
    seen.add(cur);
    const explicit: string | undefined = fallbacks[cur];
    if (explicit !== undefined) {
      cur = explicit;
      continue;
    }
    const dash = cur.indexOf("-");
    cur = dash > 0 ? cur.slice(0, dash) : undefined;
  }
  if (!seen.has(ULTIMATE_FALLBACK)) chain.push(ULTIMATE_FALLBACK);
  return chain;
}

/* ---------------------------- 语言检测 ---------------------------- */

// CJK 统一表意文字（基本区 + 扩展 A + 兼容表意）。
const CJK_RE = /[一-鿿㐀-䶿豈-﫿]/u;
// 拉丁字母（ASCII + Latin-1 补充 + 扩展 A/B）。
const LATIN_RE = /[A-Za-zÀ-ɏ]/u;

/**
 * 启发式语言检测（14.4.1）：
 *  - CJK 占比 > 0.25 → zh；否则拉丁字母为主 → en；否则 und。
 *  - 置信度 = 主类字符占比 × 长度因子（有效字符 < 4 时 confidence < 0.5）。
 */
function detectLanguage(text: string): LanguageDetection {
  let cjk = 0;
  let latin = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk++;
    else if (LATIN_RE.test(ch)) latin++;
  }
  const effective = cjk + latin;
  if (effective === 0) return { lang: "und", confidence: 0 };

  // 长度因子：有效字符 < 4 时必然 < 0.5（3/8 = 0.375），≥ 8 时不惩罚。
  const lengthFactor = Math.min(1, effective / 8);
  const cjkRatio = cjk / effective;
  const latinRatio = latin / effective;

  if (cjkRatio > 0.25) {
    return { lang: "zh", confidence: cjkRatio * lengthFactor };
  }
  if (latinRatio > 0.5) {
    return { lang: "en", confidence: latinRatio * lengthFactor };
  }
  return { lang: "und", confidence: Math.max(cjkRatio, latinRatio) * lengthFactor };
}

/* ---------------------------- 运行时工厂 ---------------------------- */

export function createI18n(opts: CreateI18nOptions): II18n {
  const resources = opts.resources;
  const defaultLocale = opts.defaultLocale ?? "zh-CN";
  const fallbacks = opts.fallbacks ?? {};
  const chainCache = new Map<string, string[]>();

  function chainFor(locale: string): string[] {
    let chain = chainCache.get(locale);
    if (chain === undefined) {
      chain = buildFallbackChain(locale, fallbacks);
      chainCache.set(locale, chain);
    }
    return chain;
  }

  function lookup(key: string, locale: string): string | undefined {
    for (const loc of chainFor(locale)) {
      const bundle = resources[loc];
      if (bundle === undefined) continue;
      const value = bundle[key];
      if (value !== undefined) return value;
    }
    return undefined;
  }

  /** Intl 构造对非法 BCP-47 会抛 RangeError（实测），此处兜底降级。 */
  function intlLocale(locale: string): string {
    try {
      new Intl.Locale(locale);
      return locale;
    } catch {
      return ULTIMATE_FALLBACK;
    }
  }

  function make(boundLocale: string): II18n {
    return {
      t(key, vars?, locale?) {
        const template = lookup(key, locale ?? boundLocale);
        if (template === undefined) return key;
        return interpolate(template, vars);
      },
      has(key, locale?) {
        return lookup(key, locale ?? boundLocale) !== undefined;
      },
      detectLanguage,
      withLocale(locale) {
        return make(locale);
      },
      locales() {
        return Object.keys(resources);
      },
      format: {
        number(n, locale?) {
          return new Intl.NumberFormat(intlLocale(locale ?? boundLocale)).format(n);
        },
        date(epochMs, locale?) {
          return new Intl.DateTimeFormat(intlLocale(locale ?? boundLocale), {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(new Date(epochMs));
        },
        list(items, locale?) {
          return new Intl.ListFormat(intlLocale(locale ?? boundLocale), {
            style: "long",
            type: "conjunction",
          }).format(items);
        },
      },
    };
  }

  return make(defaultLocale);
}

/* ---------------------------- 资源加载 ---------------------------- */

/** locale 资源文件：字符串或任意深度嵌套的字符串对象。 */
type LocaleFileNode = { [key: string]: string | LocaleFileNode };

/**
 * 边界数据校验（i18n 包未声明 zod 依赖，手写递归校验，语义等价于
 * `z.record(z.union([z.string(), lazySelf]))`；失败时 throw 指明路径）。
 */
function assertLocaleFileNode(value: unknown, path: string, file: string): LocaleFileNode {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`invalid locale file ${file}: expected object at "${path || "<root>"}"`);
  }
  for (const [key, child] of Object.entries(value)) {
    const childPath = path === "" ? key : `${path}.${key}`;
    if (typeof child === "string") continue;
    assertLocaleFileNode(child, childPath, file);
  }
  return value as LocaleFileNode;
}

/** 嵌套对象压平为点分键。 */
function flatten(node: LocaleFileNode, prefix: string, out: Record<string, string>): void {
  for (const [key, value] of Object.entries(node)) {
    const fullKey = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof value === "string") {
      out[fullKey] = value;
    } else {
      flatten(value, fullKey, out);
    }
  }
}

/**
 * 读取 `dir/<locale>/*.json` 合并为扁平资源。
 * 文件名（不含扩展名）作为首段命名空间：common.json 的 `player.status.idle`
 * → 键 `common.player.status.idle`。
 */
export function loadLocaleDir(dir: string): I18nResources {
  const resources: I18nResources = {};
  for (const entry of readdirSync(dir)) {
    const localeDir = join(dir, entry);
    if (!statSync(localeDir).isDirectory()) continue;
    const bundle: Record<string, string> = {};
    for (const file of readdirSync(localeDir)) {
      if (extname(file) !== ".json") continue;
      const filePath = join(localeDir, file);
      const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      const parsed = assertLocaleFileNode(raw, "", filePath);
      const namespace = basename(file, ".json");
      flatten(parsed, namespace, bundle);
    }
    resources[entry] = bundle;
  }
  return resources;
}
