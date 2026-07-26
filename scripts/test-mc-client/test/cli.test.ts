/** CLI 参数解析：默认 all、--probe 指定、--full、非法值报错。 */
import { describe, expect, it } from "vitest";
import { parseCliArgs } from "../src/cli";

describe("parseCliArgs", () => {
  it("无参数 → probe=all, full=false", () => {
    const r = parseCliArgs([]);
    expect(r).toEqual({ ok: true, value: { probe: "all", full: false } });
  });

  it("--probe F-08 与 --probe=f-08（大小写宽容）", () => {
    for (const argv of [["--probe", "F-08"], ["--probe=f-08"]]) {
      const r = parseCliArgs(argv);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.value.probe).toBe("F-08");
    }
  });

  it("--full 与 --probe 可组合", () => {
    const r = parseCliArgs(["--probe", "F-10", "--full"]);
    expect(r).toEqual({ ok: true, value: { probe: "F-10", full: true } });
  });

  it("非法探针 id / 未知参数 / 缺值 → err", () => {
    for (const argv of [["--probe", "F-99"], ["--nope"], ["--probe"]]) {
      const r = parseCliArgs(argv);
      expect(r.ok).toBe(false);
    }
  });
});
