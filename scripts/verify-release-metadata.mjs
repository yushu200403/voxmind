import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const projectRoot = new URL("../", import.meta.url);
const fromRoot = (path) => new URL(path.replaceAll("\\", "/"), projectRoot);
const readText = (path) => readFile(fromRoot(path), "utf8");
const readJson = async (path) => JSON.parse(await readText(path));
const isMissing = (error) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

const rootPackage = await readJson("package.json");
const version = rootPackage.version;
const failures = [];

if (!/^\d+\.\d+\.\d+$/.test(version)) failures.push(`根版本不是语义化版本：${version}`);
if (rootPackage.private !== true) failures.push("根包必须保持 private，源码 Release 不发布 npm");
if (rootPackage.engines?.node !== ">=24 <25") {
  failures.push(`Node 引擎必须与已验证基线一致：实际 ${rootPackage.engines?.node ?? "未声明"}`);
}
const packageManagerMatch = /^pnpm@(11\.\d+\.\d+)$/.exec(rootPackage.packageManager ?? "");
if (packageManagerMatch === null) {
  failures.push(`packageManager 必须固定 pnpm 11 补丁版本：${rootPackage.packageManager ?? "未声明"}`);
}
const pnpmVersion = packageManagerMatch?.[1];

const packageFiles = [];
for (const parent of ["packages", "apps", "scripts"]) {
  const entries = await readdir(fromRoot(`${parent}/`), { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) packageFiles.push(join(parent, entry.name, "package.json"));
  }
}

const checkedPackageFiles = ["package.json"];
for (const file of packageFiles) {
  let pkg;
  try {
    pkg = await readJson(file);
  } catch (error) {
    if (isMissing(error)) continue;
    failures.push(`${file} 无法读取或不是合法 JSON`);
    continue;
  }
  checkedPackageFiles.push(file);
  if (pkg.version !== version) failures.push(`${file} 版本 ${pkg.version} 与根版本 ${version} 不一致`);
  if (pkg.private !== true) failures.push(`${file} 必须保持 private`);
}

const versionSource = await readText("packages/core/src/version.ts");
const escapedVersion = version.replaceAll(".", "\\.");
if (!new RegExp(`^export const VOXMIND_VERSION = "${escapedVersion}" as const;$`, "m").test(versionSource)) {
  failures.push("packages/core/src/version.ts 与根版本不一致");
}

const coreIndex = await readText("packages/core/src/index.ts");
if (!/^export \* from "\.\/version";$/m.test(coreIndex)) {
  failures.push("@voxmind/core 唯一出口未导出 VOXMIND_VERSION");
}

for (const file of ["apps/player-runtime/src/runtime.ts", "apps/runtime-host/src/main.ts"]) {
  const source = await readText(file);
  if (!source.includes("appVersion: VOXMIND_VERSION")) {
    failures.push(`${file} 的运行时握手未使用 VOXMIND_VERSION`);
  }
}

const changelog = await readText("CHANGELOG.md");
const firstVersion = changelog.match(/^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})/m);
if (firstVersion?.[1] !== version) {
  failures.push(`CHANGELOG 最新版本 ${firstVersion?.[1] ?? "缺失"} 与根版本 ${version} 不一致`);
}

const workflow = await readText(".github/workflows/ci.yml");
const workflowPnpmVersion = workflow.match(/^\s*version:\s*["']?(\d+\.\d+\.\d+)["']?\s*$/m)?.[1];
if (pnpmVersion !== undefined && workflowPnpmVersion !== pnpmVersion) {
  failures.push(`CI 的 pnpm 版本 ${workflowPnpmVersion ?? "缺失"} 与根声明 ${pnpmVersion} 不一致`);
}
if (!/^\s*node-version:\s*["']?24["']?\s*$/m.test(workflow)) {
  failures.push("CI 未固定使用 Node.js 24");
}
for (const os of ["ubuntu-latest", "windows-latest"]) {
  if (!workflow.includes(os)) failures.push(`CI 缺少跨平台门禁：${os}`);
}

const attributes = await readText(".gitattributes");
for (const [pattern, description] of [
  [/^\* text=auto eol=lf$/m, "默认 LF 文本行尾"],
  [/^\*\.bat text eol=crlf$/m, "Windows 批处理 CRLF 行尾"],
  [/^\*\.ps1 text eol=crlf$/m, "PowerShell CRLF 行尾"],
]) {
  if (!pattern.test(attributes)) failures.push(`.gitattributes 缺少${description}规则`);
}

const startScript = await readText("start-voxmind.example.bat");
for (const [needle, description] of [
  ["process.versions.node.split('.')[0]", "Node.js 24 主版本检查"],
  ["packageManager.split('@')[1]", "pnpm 固定版本检查"],
  ["pnpm install --frozen-lockfile", "锁文件依赖安装"],
  ["pnpm run build:web", "Web UI 构建"],
  ["node --env-file=.env --import tsx", "控制面启动"],
]) {
  if (!startScript.includes(needle)) failures.push(`启动示例缺少${description}`);
}
if (/(^|[^\r])\n/u.test(startScript)) {
  failures.push("Windows 启动示例必须全部使用 CRLF 行尾");
}

for (const required of [
  "LICENSE",
  "NOTICE.md",
  ".env.example",
  "config/global.example.json",
  ".gitattributes",
  "start-voxmind.example.bat",
]) {
  try {
    await readText(required);
  } catch (error) {
    failures.push(`发布必需文件无法读取：${required}${isMissing(error) ? "（缺失）" : ""}`);
  }
}

if (failures.length > 0) {
  process.stderr.write(`[release-check] 发布元数据失败：\n- ${failures.join("\n- ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(
    `[release-check] 发布元数据通过：VoxMind ${version}，${checkedPackageFiles.length} 个包清单已核对。\n`,
  );
}
