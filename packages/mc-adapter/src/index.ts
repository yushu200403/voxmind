/**
 * @voxmind/mc-adapter —— 唯一出口。
 * 实现由 Wave B 补齐：createMineflayerAdapter / createFakeAdapter + support-matrix。
 * @doc docs/10-library-adaptation.md
 */
export * from "./contracts";
export { createMineflayerAdapter } from "./mineflayer-adapter";
export { createFakeAdapter } from "./fake-adapter";
