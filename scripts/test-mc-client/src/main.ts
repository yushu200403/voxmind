/**
 * M0 可行性闸门探针（Wave F 实现）：F-01~F-10 逐项探针，读 TEST_MC_HOST/TEST_MC_PORT
 * 连接外部预配置 1.21.1 测试服务器（VoxMind 不启动/管理服务器，docs/00.4）。
 * 用法：node tsx scripts/test-mc-client/src/main.ts [--probe F-01|all]
 * 未配置 TEST_MC_HOST 时：连服类探针明确打印 SKIPPED（不伪装通过）；
 * F-08（minecraft-data 加载）与 F-09（模型协议，需 VOXMIND_E2E_LLM=1 与端点配置）可独立跑。
 * 每项探针输出 PASS/FAIL/SKIPPED + 结构化证据，汇总写 support-matrix 建议。
 * @doc docs/00-feasibility-audit.md#04-实施前可行性闸门
 */
export {};
