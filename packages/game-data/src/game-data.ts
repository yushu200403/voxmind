/**
 * 占位实现文件：Wave A 在此实现。契约见 ./contracts.ts；不得改动契约签名。
 * 要点：
 *  - minecraft-data('1.21.1') 唯一加载点；启动即校验可加载（F-08 的进程内前半）；
 *  - 策展数据放本包 data/：smelting.json（铁/金/铜/食物/玻璃/石头等常用主干）、fuels.json、
 *    zh-aliases.json（中文别名→canonical）、zh-names.json（canonical→中文译名，标注来源）；
 *  - canonicalize：exact → 别名表 → displayName 不区分大小写；不做模糊猜测。
 */
import type { IGameData } from "./contracts";

export function createGameData(): IGameData {
  throw new Error("not implemented: Wave A game-data");
}
