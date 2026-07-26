/**
 * 事件信封 + 进程内类型化事件总线。
 * 投递语义：尽力投递（进程内同步分发，处理器异常隔离）；关键事实须先落 journal 再发布（docs/02 · 2.7）。
 * @doc docs/02-architecture.md#27-事件总线event-bus
 */
import type { Clock } from "./clock";
import type { IdGenerator } from "./ids";
import type { EventPayloads, EventPriority, EventType } from "./catalog";
import { DEFAULT_EVENT_PRIORITY } from "./catalog";

export interface VoxEvent<T = unknown> {
  id: string;
  type: string;
  ts: number;
  payload: T;
  source: string;
  correlationId?: string;
  priority?: EventPriority;
}

export interface PublishOpts {
  correlationId?: string;
  priority?: EventPriority;
}

export type EventHandler<T = unknown> = (e: VoxEvent<T>) => void | Promise<void>;

export type Unsub = () => void;

export interface IEventBus {
  publish<K extends EventType>(
    source: string,
    type: K,
    payload: EventPayloads[K],
    opts?: PublishOpts,
  ): VoxEvent<EventPayloads[K]>;
  /** 回放/转发已有事件（保持原 id/ts）。 */
  publishRaw(e: VoxEvent): void;
  subscribe<K extends EventType>(type: K, h: EventHandler<EventPayloads[K]>): Unsub;
  /** 前缀订阅，如 'perception.'。 */
  subscribePrefix(prefix: string, h: EventHandler): Unsub;
  subscribeAll(h: EventHandler): Unsub;
}

export function createEventBus(opts: {
  clock: Clock;
  idGen: IdGenerator;
  /** 处理器抛错/拒绝时回调（默认吞掉以隔离故障——调用方应接日志）。 */
  onHandlerError?: (err: unknown, e: VoxEvent) => void;
}): IEventBus {
  const exact = new Map<string, Set<EventHandler>>();
  const prefixes = new Map<string, Set<EventHandler>>();
  const all = new Set<EventHandler>();

  const safeInvoke = (h: EventHandler, e: VoxEvent): void => {
    try {
      const r = h(e);
      if (r && typeof (r as Promise<void>).then === "function") {
        (r as Promise<void>).catch((err) => opts.onHandlerError?.(err, e));
      }
    } catch (err) {
      opts.onHandlerError?.(err, e);
    }
  };

  const dispatch = (e: VoxEvent): void => {
    const handlers = exact.get(e.type);
    if (handlers) for (const h of [...handlers]) safeInvoke(h, e);
    for (const [p, hs] of prefixes) {
      if (e.type.startsWith(p)) for (const h of [...hs]) safeInvoke(h, e);
    }
    for (const h of [...all]) safeInvoke(h, e);
  };

  const addTo = (map: Map<string, Set<EventHandler>>, key: string, h: EventHandler): Unsub => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(h);
    return () => {
      set.delete(h);
      if (set.size === 0) map.delete(key);
    };
  };

  return {
    publish(source, type, payload, o) {
      const e: VoxEvent = {
        id: opts.idGen(),
        type,
        ts: opts.clock.now(),
        payload,
        source,
        ...(o?.correlationId !== undefined ? { correlationId: o.correlationId } : {}),
        ...((o?.priority ?? DEFAULT_EVENT_PRIORITY[type]) !== undefined
          ? { priority: o?.priority ?? DEFAULT_EVENT_PRIORITY[type] }
          : {}),
      };
      dispatch(e);
      return e as VoxEvent<EventPayloads[typeof type]>;
    },
    publishRaw(e) {
      dispatch(e);
    },
    subscribe(type, h) {
      return addTo(exact, type, h as EventHandler);
    },
    subscribePrefix(prefix, h) {
      return addTo(prefixes, prefix, h);
    },
    subscribeAll(h) {
      all.add(h);
      return () => all.delete(h);
    },
  };
}
