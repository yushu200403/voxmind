/**
 * runtime-host 进程入口（Wave E 实现）。
 * 职责：fork/监督多个 player-runtime 子进程（进程级看门狗，9.7）：
 * 心跳监听（缺失 15s 判假死→强杀）、退避重启（RestartTracker）、重启风暴熔断→隔离告警（L4）、
 * 玩家级租约（防双拉起，9.9）、Envelope 消息中继（控制面↔子进程）。
 * 子进程用 tsx 加载 player-runtime/src/main.ts（ADR-0001），execPath 用当前 Node（绝对路径启动链）。
 * @doc docs/09-reliability.md#97-双层看门狗与健康
 */
export {};
