# @voxmind/protocol

控制面 ↔ runtime-host ↔ Player Runtime ↔ UI 的跨进程消息契约：统一 `Envelope`、控制命令、遥测消息、握手版本协商。收发两端都必须经 zod 校验（非法消息拒绝 + 审计）。

- 传输无关：本机 IPC 与 WebSocket 承载同一套 Envelope；首期不引入 MQ/Redis。
- `@doc docs/11-web-ui-api.md#115-通信协议protocol-包必须`
