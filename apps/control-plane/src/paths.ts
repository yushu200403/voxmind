/**
 * 控制面运行时路径：以入口源码所在仓库为基准，避免从任意工作目录启动时丢失资源。
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ControlPlanePaths {
  projectRoot: string;
  configFile: string;
  hostEntry: string;
  staticRoot: string;
}

export function resolveControlPlanePaths(
  moduleUrl: string,
  configOverride?: string,
): ControlPlanePaths {
  const projectRoot = resolve(dirname(fileURLToPath(moduleUrl)), "../../..");
  return {
    projectRoot,
    configFile: configOverride ?? join(projectRoot, "config", "local.json"),
    hostEntry: join(projectRoot, "apps", "runtime-host", "src", "main.ts"),
    staticRoot: join(projectRoot, "apps", "web-ui", "dist"),
  };
}
