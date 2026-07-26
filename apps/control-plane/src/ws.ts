/**
 * WS 实时频道枢纽（docs/11.3）：
 *  - 客户端 {type:'subscribe', channels:[...]} 订阅任意频道；
 *  - 服务端推 {type:'event', channel, ts, seq, payload}，每频道独立递增 seq（内存）；
 *  - 每频道环形缓存最近 N 条（默认 200）；断线重连 {type:'resume', channel, lastSeq}：
 *    可无缺口补投则补投，否则回 {type:'resync_required'} + 当前快照，不假装续传。
 * 传输解耦：attach 只要求 WsSocketLike（真 ws socket 结构兼容，测试可用假 socket）。
 * @doc docs/11-web-ui-api.md#113-实时通信websocket
 */
import { z } from "zod";
import type { Clock, ILogger } from "@voxmind/core";

/** 最小 socket 面（ws.WebSocket 结构兼容）。 */
export interface WsSocketLike {
  send(data: string): void;
  on(event: "message" | "close" | "error", cb: (arg?: unknown) => void): void;
}

const ClientMsgSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), channels: z.array(z.string().min(1)).min(1) }),
  z.object({
    type: z.literal("resume"),
    channel: z.string().min(1),
    lastSeq: z.number().int().min(0),
  }),
]);

export interface WsHub {
  /** 向频道推送一条事件（分配 seq、进环形缓存、广播给订阅者）。 */
  publish(channel: string, payload: unknown): void;
  /** 接入一个已升级的 WS 连接。 */
  attach(socket: WsSocketLike): void;
  /** 频道当前 seq（未发布过为 0）。 */
  channelSeq(channel: string): number;
  clientCount(): number;
}

interface BufferedEvent {
  seq: number;
  ts: number;
  payload: unknown;
}

interface ChannelState {
  seq: number;
  buffer: BufferedEvent[];
}

interface Client {
  socket: WsSocketLike;
  subs: Set<string>;
}

export function createWsHub(deps: {
  clock: Clock;
  logger: ILogger;
  /** 每频道环形缓存条数（默认 200）。 */
  bufferSize?: number;
  /** resync_required 时附带的当前快照（如 state 频道的最新状态）。 */
  snapshotFor?: (channel: string) => unknown;
}): WsHub {
  const logger = deps.logger.child({ module: "ws-hub" });
  const bufferSize = deps.bufferSize ?? 200;
  const channels = new Map<string, ChannelState>();
  const clients = new Set<Client>();

  const channelState = (channel: string): ChannelState => {
    let st = channels.get(channel);
    if (st === undefined) {
      st = { seq: 0, buffer: [] };
      channels.set(channel, st);
    }
    return st;
  };

  const trySend = (client: Client, line: string): void => {
    try {
      client.socket.send(line);
    } catch (e) {
      logger.warn("ws.send-failed", { error: e instanceof Error ? e.message : String(e) });
      clients.delete(client);
    }
  };

  const eventLine = (channel: string, ev: BufferedEvent): string =>
    JSON.stringify({ type: "event", channel, ts: ev.ts, seq: ev.seq, payload: ev.payload });

  const handleMessage = (client: Client, raw: unknown): void => {
    const text = typeof raw === "string" ? raw : String(raw);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      trySend(client, JSON.stringify({ type: "error", error: { code: "ws.bad-json", message: "message is not valid JSON" } }));
      return;
    }
    const msg = ClientMsgSchema.safeParse(parsed);
    if (!msg.success) {
      trySend(client, JSON.stringify({ type: "error", error: { code: "ws.bad-message", message: "unknown message shape" } }));
      return;
    }
    if (msg.data.type === "subscribe") {
      for (const ch of msg.data.channels) client.subs.add(ch);
      trySend(
        client,
        JSON.stringify({
          type: "subscribed",
          channels: msg.data.channels.map((ch) => ({ channel: ch, seq: channels.get(ch)?.seq ?? 0 })),
        }),
      );
      return;
    }
    // resume
    const { channel, lastSeq } = msg.data;
    client.subs.add(channel);
    const st = channels.get(channel);
    const cur = st?.seq ?? 0;
    const oldestBuffered = st?.buffer[0]?.seq;
    if (lastSeq === cur) {
      trySend(client, JSON.stringify({ type: "resumed", channel, seq: cur, replayed: 0 }));
      return;
    }
    const canReplay =
      lastSeq < cur && oldestBuffered !== undefined && oldestBuffered <= lastSeq + 1;
    if (canReplay && st !== undefined) {
      let replayed = 0;
      for (const ev of st.buffer) {
        if (ev.seq > lastSeq) {
          trySend(client, eventLine(channel, ev));
          replayed += 1;
        }
      }
      trySend(client, JSON.stringify({ type: "resumed", channel, seq: cur, replayed }));
      return;
    }
    // 缺口无法补齐（或客户端 seq 超前）→ 明确要求重同步 + 当前快照
    trySend(
      client,
      JSON.stringify({
        type: "resync_required",
        channel,
        ts: deps.clock.now(),
        seq: cur,
        snapshot: deps.snapshotFor?.(channel) ?? null,
      }),
    );
  };

  return {
    publish(channel, payload) {
      const st = channelState(channel);
      st.seq += 1;
      const ev: BufferedEvent = { seq: st.seq, ts: deps.clock.now(), payload };
      st.buffer.push(ev);
      if (st.buffer.length > bufferSize) st.buffer.splice(0, st.buffer.length - bufferSize);
      const line = eventLine(channel, ev);
      for (const client of [...clients]) {
        if (client.subs.has(channel)) trySend(client, line);
      }
    },
    attach(socket) {
      const client: Client = { socket, subs: new Set() };
      clients.add(client);
      socket.on("message", (raw) => handleMessage(client, raw));
      socket.on("close", () => {
        clients.delete(client);
      });
      socket.on("error", (e) => {
        logger.warn("ws.socket-error", { error: e instanceof Error ? e.message : String(e) });
        clients.delete(client);
      });
    },
    channelSeq: (channel) => channels.get(channel)?.seq ?? 0,
    clientCount: () => clients.size,
  };
}
