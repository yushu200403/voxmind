/**
 * 健康状态容器（docs/09 §9.7）：liveness 恒真（进程在跑才可能被调用），
 * readiness/state/detail 由运行时经 setReady/setState 维护，供心跳与探针读取。
 */
import type { HealthReport, IHealth } from "./contracts";

export function createHealth(initialState = "starting"): IHealth {
  let readiness = false;
  let state = initialState;
  let detail: Record<string, unknown> | undefined;

  return {
    report(): HealthReport {
      return {
        liveness: true,
        readiness,
        state,
        ...(detail !== undefined ? { detail } : {}),
      };
    },
    setReady(ready) {
      readiness = ready;
    },
    setState(next, nextDetail?) {
      state = next;
      detail = nextDetail;
    },
  };
}
