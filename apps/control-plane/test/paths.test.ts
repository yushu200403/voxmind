import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { resolveControlPlanePaths } from "../src/paths";

describe("control-plane runtime paths", () => {
  const sourceMain = resolve(dirname(fileURLToPath(import.meta.url)), "../src/main.ts");

  it("以入口位置定位项目资源，不依赖当前工作目录", () => {
    const paths = resolveControlPlanePaths(pathToFileURL(sourceMain).href);
    const projectRoot = resolve(dirname(sourceMain), "../../..");

    expect(paths.projectRoot).toBe(projectRoot);
    expect(paths.configFile).toBe(join(projectRoot, "config", "local.json"));
    expect(paths.hostEntry).toBe(join(projectRoot, "apps", "runtime-host", "src", "main.ts"));
    expect(paths.staticRoot).toBe(join(projectRoot, "apps", "web-ui", "dist"));
  });

  it("保留显式配置文件路径", () => {
    const override = "C:/voxmind/config/staging.json";
    const paths = resolveControlPlanePaths(pathToFileURL(sourceMain).href, override);

    expect(paths.configFile).toBe(override);
  });
});
