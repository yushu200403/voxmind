/**
 * 维度换肤主题表：overworld=晴空暖阳草绿岛 / the_nether=暗红雾岩浆光下界岩 /
 * the_end=深紫星空末地石。所有颜色/雾/光照参数集中于此，场景按 state.dimension 切换并平滑过渡。
 */
import { Color } from "three";
import { lerp } from "./math";

export type DimensionKind = "overworld" | "the_nether" | "the_end";

/** 维度字符串归一化（兼容 "minecraft:the_nether" / "nether" 等形状）。 */
export function dimensionKind(dimension: string | null): DimensionKind {
  const d = (dimension ?? "").toLowerCase();
  if (d.includes("nether")) return "the_nether";
  if (d.includes("end")) return "the_end";
  return "overworld";
}

export interface SceneTheme {
  skyTop: Color;
  skyBottom: Color;
  fogColor: Color;
  fogNear: number;
  fogFar: number;
  hemiSky: Color;
  hemiGround: Color;
  hemiIntensity: number;
  /** 1=有太阳/月亮昼夜循环（主世界），0=无（下界/末地）。 */
  sunAmount: number;
  sunColor: Color;
  moonColor: Color;
  dirColor: Color;
  dirIntensity: number;
  /** 岛底点光（下界岩浆辉光）。 */
  glowColor: Color;
  glowIntensity: number;
  starOpacity: number;
  blockTop: Color;
  blockTopAlt: Color;
  blockAccent: Color;
  blockSide: Color;
  blockBottom: Color;
  trailColor: Color;
}

const c = (hex: number): Color => new Color(hex);

export const THEMES: Record<DimensionKind, SceneTheme> = {
  overworld: {
    skyTop: c(0x2b66c4),
    skyBottom: c(0x9fd0ee),
    fogColor: c(0x9fc4e4),
    fogNear: 34,
    fogFar: 95,
    hemiSky: c(0xbfd9ff),
    hemiGround: c(0x51452f),
    hemiIntensity: 0.9,
    sunAmount: 1,
    sunColor: c(0xffd9a0),
    moonColor: c(0xbcd0ff),
    dirColor: c(0xfff2d0),
    dirIntensity: 1.5,
    glowColor: c(0xffa040),
    glowIntensity: 0,
    starOpacity: 0,
    blockTop: c(0x5fbe4c),
    blockTopAlt: c(0x54ad43),
    blockAccent: c(0x8fe07a),
    blockSide: c(0x8a5a33),
    blockBottom: c(0x70767d),
    trailColor: c(0x6fd6ff),
  },
  the_nether: {
    skyTop: c(0x1c0605),
    skyBottom: c(0x581307),
    fogColor: c(0x431009),
    fogNear: 12,
    fogFar: 62,
    hemiSky: c(0xff9a63),
    hemiGround: c(0x2a0a06),
    hemiIntensity: 0.55,
    sunAmount: 0,
    sunColor: c(0xff8040),
    moonColor: c(0xff8040),
    dirColor: c(0xff9a63),
    dirIntensity: 0.4,
    glowColor: c(0xff5a1f),
    glowIntensity: 26,
    starOpacity: 0,
    blockTop: c(0x8a2f26),
    blockTopAlt: c(0x7a2820),
    blockAccent: c(0xff7b24),
    blockSide: c(0x571c15),
    blockBottom: c(0x33100c),
    trailColor: c(0xffa25e),
  },
  the_end: {
    skyTop: c(0x0a0616),
    skyBottom: c(0x2b1a4a),
    fogColor: c(0x18102e),
    fogNear: 26,
    fogFar: 85,
    hemiSky: c(0x9a86d8),
    hemiGround: c(0x241c3a),
    hemiIntensity: 0.7,
    sunAmount: 0,
    sunColor: c(0xc7b8f2),
    moonColor: c(0xc7b8f2),
    dirColor: c(0xc7b8f2),
    dirIntensity: 0.6,
    glowColor: c(0xb47cff),
    glowIntensity: 9,
    starOpacity: 1,
    blockTop: c(0xdcdfa4),
    blockTopAlt: c(0xcfd39a),
    blockAccent: c(0xe8ebc0),
    blockSide: c(0xb2b57e),
    blockBottom: c(0x83865e),
    trailColor: c(0xc9a2ff),
  },
};

/** 深拷贝主题（过渡的可变工作副本）。 */
export function cloneTheme(t: SceneTheme): SceneTheme {
  return {
    skyTop: t.skyTop.clone(),
    skyBottom: t.skyBottom.clone(),
    fogColor: t.fogColor.clone(),
    fogNear: t.fogNear,
    fogFar: t.fogFar,
    hemiSky: t.hemiSky.clone(),
    hemiGround: t.hemiGround.clone(),
    hemiIntensity: t.hemiIntensity,
    sunAmount: t.sunAmount,
    sunColor: t.sunColor.clone(),
    moonColor: t.moonColor.clone(),
    dirColor: t.dirColor.clone(),
    dirIntensity: t.dirIntensity,
    glowColor: t.glowColor.clone(),
    glowIntensity: t.glowIntensity,
    starOpacity: t.starOpacity,
    blockTop: t.blockTop.clone(),
    blockTopAlt: t.blockTopAlt.clone(),
    blockAccent: t.blockAccent.clone(),
    blockSide: t.blockSide.clone(),
    blockBottom: t.blockBottom.clone(),
    trailColor: t.trailColor.clone(),
  };
}

/** out = a→b 按 t 插值（颜色 lerp + 数值 lerp），零分配。 */
export function lerpThemeInto(out: SceneTheme, a: SceneTheme, b: SceneTheme, t: number): void {
  out.skyTop.copy(a.skyTop).lerp(b.skyTop, t);
  out.skyBottom.copy(a.skyBottom).lerp(b.skyBottom, t);
  out.fogColor.copy(a.fogColor).lerp(b.fogColor, t);
  out.fogNear = lerp(a.fogNear, b.fogNear, t);
  out.fogFar = lerp(a.fogFar, b.fogFar, t);
  out.hemiSky.copy(a.hemiSky).lerp(b.hemiSky, t);
  out.hemiGround.copy(a.hemiGround).lerp(b.hemiGround, t);
  out.hemiIntensity = lerp(a.hemiIntensity, b.hemiIntensity, t);
  out.sunAmount = lerp(a.sunAmount, b.sunAmount, t);
  out.sunColor.copy(a.sunColor).lerp(b.sunColor, t);
  out.moonColor.copy(a.moonColor).lerp(b.moonColor, t);
  out.dirColor.copy(a.dirColor).lerp(b.dirColor, t);
  out.dirIntensity = lerp(a.dirIntensity, b.dirIntensity, t);
  out.glowColor.copy(a.glowColor).lerp(b.glowColor, t);
  out.glowIntensity = lerp(a.glowIntensity, b.glowIntensity, t);
  out.starOpacity = lerp(a.starOpacity, b.starOpacity, t);
  out.blockTop.copy(a.blockTop).lerp(b.blockTop, t);
  out.blockTopAlt.copy(a.blockTopAlt).lerp(b.blockTopAlt, t);
  out.blockAccent.copy(a.blockAccent).lerp(b.blockAccent, t);
  out.blockSide.copy(a.blockSide).lerp(b.blockSide, t);
  out.blockBottom.copy(a.blockBottom).lerp(b.blockBottom, t);
  out.trailColor.copy(a.trailColor).lerp(b.trailColor, t);
}
