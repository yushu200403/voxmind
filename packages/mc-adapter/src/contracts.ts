/**
 * Adapter 对上暴露的稳定契约（业务只见这些，不见 mineflayer）。
 * @doc docs/10-library-adaptation.md#102-稳定内部接口adapter-对上暴露的契约
 */
import type {
  ActFailure,
  ActResult,
  BlockObs,
  DomainError,
  EntityObs,
  EnvState,
  InventoryState,
  InspectionTargetKind,
  ItemStack,
  NormalizedMcEvent,
  Result,
  SelfState,
  SpatialContext,
  TargetInspection,
  Unsub,
  Vec3,
  WorldStateBatch,
} from "@voxmind/core";

// ── 连接配置 ──────────────────────────────────────────
export interface McServerConfig {
  host: string;
  port: number;
  username: string;
  auth: "offline" | "microsoft";
  version: "1.21.1";
  /** Microsoft 模式的令牌缓存目录（每玩家隔离，12.5）。 */
  profilesFolder?: string;
}

export type ConnStatus = "idle" | "connecting" | "connected" | "disconnected" | "kicked";

// ── 世界状态（喂给感知层 04）──────────────────────────
export interface WorldSourceView {
  self(): SelfState | null;
  inventory(): InventoryState | null;
  env(): EnvState | null;
  entities(): EntityObs[];
  blockAt(pos: Vec3): BlockObs | null;
  /** 按名称找最近方块（仅已加载区块；未加载返回空数组而非猜测）。 */
  findBlocks(names: string[], opts: { maxDist: number; count: number }): BlockObs[];
  isChunkLoaded(pos: Vec3): boolean;
  /**
   * 计算预算内的可达性探测；超预算立即返回 'unknown'（10.3.1）。
   * 不得为填充快照同步计算完整长距离路径。
   */
  pathProbe(to: Vec3, budgetMs: number): Promise<"reachable" | "unreachable" | "unknown">;
  /** 玩家脚边的有界几何摘要；断线或自身状态未知时返回 null。 */
  spatialContext(radius?: number): SpatialContext | null;
  /** 指定目标的即时距离/视线/交互可供性；实体 ID 可用于实时核验，不替代 pathProbe。 */
  inspectTarget(
    target: Vec3,
    kind: InspectionTargetKind,
    entityId?: number,
  ): TargetInspection | null;
}

export interface IWorldSource {
  onState(cb: (batch: WorldStateBatch) => void): Unsub;
  onEvent(cb: (e: NormalizedMcEvent) => void): Unsub;
  view(): WorldSourceView;
}

// ── 动作执行（供技能层 05）────────────────────────────
export type NavGoal =
  | { kind: "pos"; pos: Vec3; range?: number }
  /** 走到能看见并触及目标方块表面的位置，而非只满足脚部到方块坐标的球形距离。 */
  | { kind: "block-reach"; pos: Vec3; reach?: number }
  | { kind: "follow"; entityId: number; range?: number }
  | { kind: "flee"; from: Vec3; distance: number };

export interface ActOpts {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type EquipDest = "hand" | "off-hand" | "head" | "chest" | "legs" | "feet";

export interface ContainerHandle {
  list(): ItemStack[];
  deposit(itemName: string, count: number): Promise<ActResult>;
  withdraw(itemName: string, count: number): Promise<ActResult>;
  close(): Promise<void>;
}

export interface IActuator {
  moveTo(goal: NavGoal, opts?: ActOpts): Promise<ActResult>;
  /** 水下紧急上浮，直到头部重新获得空气；不依赖寻路器。 */
  surface(opts?: ActOpts): Promise<ActResult>;
  /** 高阶采集单个方块：包含寻路、工具装备、挖掘与拾取；不可用时返回 unsupported。 */
  collectBlock(pos: Vec3, opts?: ActOpts): Promise<ActResult>;
  dig(pos: Vec3, opts?: ActOpts): Promise<ActResult>;
  /** 把 itemName 放置在 refPos 相邻面（refPos 为支撑方块）。 */
  placeBlock(refPos: Vec3, face: Vec3, itemName: string, opts?: ActOpts): Promise<ActResult>;
  attack(entityId: number, opts?: ActOpts): Promise<ActResult>;
  /** 使用当前主手物品与指定实体进行一次通用交互。 */
  activateEntity(entityId: number, opts?: ActOpts): Promise<ActResult>;
  useItem(opts?: ActOpts & { hand?: "hand" | "off-hand" }): Promise<ActResult>;
  /** 吃/喝手上物品直至完成。 */
  consume(itemName: string, opts?: ActOpts): Promise<ActResult>;
  equip(itemName: string, dest: EquipDest, opts?: ActOpts): Promise<ActResult>;
  /** 用真实配方执行指定次数的合成；产物数量由配方单次产量决定。 */
  craft(itemName: string, crafts: number, opts?: ActOpts & { craftingTable?: Vec3 }): Promise<ActResult>;
  smelt(
    inputItem: string,
    count: number,
    furnacePos: Vec3,
    fuelItem: string,
    opts?: ActOpts,
  ): Promise<ActResult>;
  openContainer(pos: Vec3, opts?: ActOpts): Promise<Result<ContainerHandle, ActFailure>>;
  dropItem(itemName: string, count?: number, opts?: ActOpts): Promise<ActResult>;
  sleep(bedPos: Vec3, opts?: ActOpts): Promise<ActResult>;
  wake(opts?: ActOpts): Promise<ActResult>;
  lookAt(pos: Vec3, opts?: ActOpts): Promise<ActResult>;
  activateBlock(pos: Vec3, opts?: ActOpts): Promise<ActResult>;
  /** 急停：中断寻路/挖掘/攻击等一切在途控制（抢占依赖此，必须可靠）。 */
  stopAll(): Promise<void>;
}

// ── 聊天与命令 ────────────────────────────────────────
export type ChatSendResult = Result<{ echoed?: string }, ActFailure>;

export interface IChatIO {
  say(text: string): Promise<ChatSendResult>;
  /** 服务器命令（不设白名单；结果由服务器反馈与后续状态核验，须审计）。 */
  command(text: `/${string}`): Promise<ChatSendResult>;
  onMessage(cb: (m: { username: string; text: string; ts: number }) => void): Unsub;
}

// ── 生命周期 ──────────────────────────────────────────
export interface ILifecycle {
  connect(cfg: McServerConfig): Promise<Result<void, DomainError>>;
  disconnect(): Promise<void>;
  status(): ConnStatus;
  onConnected(cb: () => void): Unsub;
  onKicked(cb: (reason: string) => void): Unsub;
  onEnd(cb: (reason?: string) => void): Unsub;
  onError(cb: (e: DomainError) => void): Unsub;
}

// ── 能力探测 ──────────────────────────────────────────
export interface ICapabilities {
  has(feature: McFeature): boolean;
  mcVersion(): string;
  libVersions(): Record<string, string>;
}

export type McFeature = "pathfinder" | "collect-block" | "offhand" | "recipe-book" | "villager-trade";

// ── 聚合 ──────────────────────────────────────────────
export interface McAdapter {
  world: IWorldSource;
  act: IActuator;
  chat: IChatIO;
  lifecycle: ILifecycle;
  caps: ICapabilities;
}

// ── FakeAdapter（10.6.3：业务离线测试）─────────────────
export interface FakeWorldSetup {
  self?: Partial<SelfState>;
  inventory?: ItemStack[];
  blocks?: BlockObs[];
  entities?: EntityObs[];
  env?: Partial<EnvState>;
  /** 默认只启用稳定基线能力；候选能力须在测试中显式开启。 */
  features?: McFeature[];
}

export interface FakeCtl {
  /** 推进虚拟时间并触发状态批/事件分发。 */
  tick(ms?: number): void;
  setSelf(patch: Partial<SelfState>): void;
  setInventory(items: ItemStack[]): void;
  addBlock(b: BlockObs): void;
  removeBlock(pos: Vec3): void;
  spawnEntity(e: EntityObs): void;
  despawnEntity(id: number): void;
  setEnv(patch: Partial<EnvState>): void;
  incomingChat(username: string, text: string): void;
  forceDisconnect(reason?: string): void;
  forceKick(reason: string): void;
  /** 让下一次某动作失败（按动作名，如 'dig' / 'moveTo'）。 */
  failNext(action: string, failure: ActFailure): void;
  /** 让某动作耗时（模拟慢操作/超时）。 */
  delayNext(action: string, ms: number): void;
  /** 已执行动作的记录（断言用）。 */
  actionLog(): Array<{ action: string; args: unknown }>;
}

export interface FakeAdapterHandle {
  adapter: McAdapter;
  ctl: FakeCtl;
}
