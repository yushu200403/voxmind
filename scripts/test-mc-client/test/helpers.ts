/** 测试公共：构造离线 ProbeContext（默认无 TEST_MC_HOST、无任何开关）。 */
import { readTestEnv, REPO_ROOT } from "../src/probe";
import type { ProbeContext } from "../src/probe";

export function offlineCtx(overrides?: Partial<ProbeContext>): ProbeContext {
  return {
    env: readTestEnv({}),
    full: false,
    repoRoot: REPO_ROOT,
    log: () => {},
    prior: () => undefined,
    ...overrides,
  };
}
