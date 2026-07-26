/**
 * 探针注册表：F-01~F-10 全量（docs/00 · 0.4 可行性闸门一一对应）。
 * 实现模块惰性加载（原因见 ../probe.ts ProbeMeta 注释）：连服探针只在真正运行时
 * 才 import mc-adapter；离线探针（F-08/F-09/F-10）在无服务器环境也能 tsx 直跑。
 */
import type { ProbeMeta } from "../probe";

export const PROBES: readonly ProbeMeta[] = [
  {
    id: "F-01",
    title: "offline 登录/断开/重连循环",
    requiresServer: true,
    load: async () => (await import("./f01-offline-login")).probeF01,
  },
  {
    id: "F-02",
    title: "Microsoft 正版登录",
    requiresServer: true,
    load: async () => (await import("./f02-microsoft-login")).probeF02,
  },
  {
    id: "F-03",
    title: "聊天收发与服务器命令",
    requiresServer: true,
    load: async () => (await import("./f03-chat-commands")).probeF03,
  },
  {
    id: "F-04",
    title: "基础动作（lookAt/moveTo/dig/place/equip）",
    requiresServer: true,
    load: async () => (await import("./f04-basic-actions")).probeF04,
  },
  {
    id: "F-05",
    title: "背包合成与容器（含假成功核验）",
    requiresServer: true,
    load: async () => (await import("./f05-inventory-containers")).probeF05,
  },
  {
    id: "F-06",
    title: "pathfinder 长距寻路 + 事件循环延迟 + 急停",
    requiresServer: true,
    load: async () => (await import("./f06-pathfinder")).probeF06,
  },
  {
    id: "F-07",
    title: "插件候选逐一核验",
    requiresServer: true,
    load: async () => (await import("./f07-plugin-candidates")).probeF07,
  },
  {
    id: "F-08",
    title: "minecraft-data 1.21.1 版本数据核验（离线）",
    requiresServer: false,
    load: async () => (await import("./f08-version-data")).probeF08,
  },
  {
    id: "F-09",
    title: "四类模型协议真实端点探测",
    requiresServer: false,
    load: async () => (await import("./f09-model-protocols")).probeF09,
  },
  {
    id: "F-10",
    title: "runtime-host 进程监督（强杀→退避 respawn）",
    requiresServer: false,
    load: async () => (await import("./f10-process-supervision")).probeF10,
  },
];
