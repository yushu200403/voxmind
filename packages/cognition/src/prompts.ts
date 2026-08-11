/**
 * 提示词资产加载：prompts/*.md 是版本化评审基线（docs/16），本层直接消费其正文。
 * 文件头部的 <!-- id/version --> 元数据注释在注入模型前剥除。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface PromptAssets {
  mainBrain: string;
  gatekeeperTier2: string;
  chatPersona: string;
  reflexPolicy: string;
}

function stripMeta(raw: string): string {
  return raw.replace(/^﻿?\s*<!--[\s\S]*?-->\s*/, "").trim();
}

/** 从目录加载系统提示词；文件缺失=部署配置错误，启动期直接抛出。 */
export function loadPrompts(dir: string): PromptAssets {
  const read = (file: string): string => {
    const p = resolve(dir, file);
    try {
      return stripMeta(readFileSync(p, "utf8"));
    } catch (e) {
      throw new Error(`无法加载提示词资产 ${p}：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  return {
    mainBrain: read("main-brain.md"),
    gatekeeperTier2: read("gatekeeper-tier2.md"),
    chatPersona: read("chat-persona.md"),
    reflexPolicy: read("reflex-policy.md"),
  };
}
