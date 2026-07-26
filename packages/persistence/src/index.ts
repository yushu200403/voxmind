/**
 * @voxmind/persistence —— 唯一出口。
 * 实现由 Wave A 补齐：openPlayerStores / openControlStores / createInMemory* / ftsTokenize。
 * @doc docs/12-persistence-config.md
 */
export * from "./contracts";
export {
  openPlayerStores,
  openControlStores,
  createInMemoryPlayerStores,
  createInMemoryControlStores,
  ftsTokenize,
} from "./stores";
