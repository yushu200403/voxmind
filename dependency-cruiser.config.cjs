/**
 * 依赖方向强制（docs/15-project-structure.md#154-依赖方向强制-必须）
 * 规则：
 *  1. 禁止循环依赖
 *  2. 第三方隔离：mineflayer 系仅 mc-adapter；minecraft-data 仅 game-data；
 *     模型 HTTP/SDK 仅 model-gateway（本项目用内置 fetch，无 SDK）；数据库驱动仅 persistence（node:sqlite 为内置模块）
 *  3. 分层方向：低层不得依赖高层
 */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "mineflayer-only-in-mc-adapter",
      severity: "error",
      from: { pathNot: "^packages/mc-adapter" },
      to: { path: "node_modules/(mineflayer|mineflayer-pathfinder|prismarine-|minecraft-protocol)" },
    },
    {
      name: "minecraft-data-only-in-game-data",
      severity: "error",
      from: { pathNot: "^packages/(game-data|mc-adapter)" },
      to: { path: "node_modules/minecraft-data" },
    },
    {
      name: "core-is-leaf",
      severity: "error",
      from: { path: "^packages/core" },
      to: { path: "^packages/(?!core)" },
    },
    {
      name: "protocol-only-depends-core",
      severity: "error",
      from: { path: "^packages/protocol" },
      to: { path: "^packages/(?!core|protocol)" },
    },
    {
      name: "cognition-not-import-mc-adapter",
      severity: "error",
      from: { path: "^packages/cognition" },
      to: { path: "^packages/mc-adapter" },
    },
    {
      name: "l0-not-import-business",
      severity: "error",
      from: { path: "^packages/(config|telemetry|persistence|reliability|i18n)" },
      to: { path: "^packages/(mc-adapter|perception|skills|memory|knowledge|model-gateway|cognition)" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    // 构建产物不参与架构检查（打包分片间的循环是 code-splitting 正常形态）
    exclude: { path: "(^|/)dist/" },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
  },
};
