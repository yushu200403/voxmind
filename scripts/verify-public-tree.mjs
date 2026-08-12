import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const deploymentMarkers = [
  ["im", "33"].join(""),
  ["vv", "eai"].join(""),
  ["geek", "ai"].join(""),
  ["o_zwz", "_o"].join(""),
  ["ater", "nos"].join(""),
];
const supplierMarkers = [
  ["Open", "Code", "\\s+", "Zen", "\\s+", "Go"].join(""),
  ["Deep", "Seek", "-V4-", "Flash"].join(""),
];
const accountMarkers = [["yu", "shu", "(?:200403)?"].join("")];
const personalPathMarkers = [
  ["[A-Z]:[\\\\/]Users[\\\\/]", "yu", "shu", "(?:200403)?"].join(""),
  ["[A-Z]:[\\\\/]", "Main", "Program"].join(""),
  ["/(?:home|Users)/", "yu", "shu", "(?:200403)?"].join(""),
];

const checks = [
  {
    label: "疑似 OpenAI 风格真实密钥",
    pattern: /\bsk-(?!test-|example-|fake-|dummy-)[A-Za-z0-9_-]{24,}\b/giu,
  },
  {
    label: "疑似 GitHub 访问令牌",
    pattern: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu,
  },
  {
    label: "疑似 Google API 密钥",
    pattern: /\bAIza[A-Za-z0-9_-]{30,}\b/gu,
  },
  {
    label: "疑似 AWS Access Key ID",
    pattern: /\bAKIA[0-9A-Z]{16}\b/gu,
  },
  {
    label: "私钥材料",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gu,
  },
  {
    label: "疑似长 Bearer 凭据",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{32,}\b/giu,
  },
  {
    label: "部署专用服务或服务器标识",
    pattern: new RegExp(`\\b(?:${deploymentMarkers.join("|")})\\b`, "giu"),
  },
  {
    label: "部署专用供应商或模型标识",
    pattern: new RegExp(`\\b(?:${supplierMarkers.join("|")})\\b`, "giu"),
  },
  {
    label: "个人姓名或账户标识",
    pattern: new RegExp(`\\b(?:${accountMarkers.join("|")})\\b`, "giu"),
  },
  {
    label: "个人用户目录或开发环境路径",
    pattern: new RegExp(`(?:${personalPathMarkers.join("|")})`, "giu"),
  },
];

function publicCandidateFiles() {
  const output = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    {
      cwd: projectRoot,
      encoding: "utf8",
      windowsHide: true,
    },
  );
  return output.split("\0").filter(Boolean);
}

function lineAndColumn(text, offset) {
  const before = text.slice(0, offset);
  const line = before.split("\n").length;
  const lastNewline = before.lastIndexOf("\n");
  return { line, column: offset - lastNewline };
}

const files = publicCandidateFiles();
const findings = [];
for (const file of files) {
  for (const check of checks) {
    check.pattern.lastIndex = 0;
    for (const match of file.matchAll(check.pattern)) {
      findings.push({
        file,
        line: 0,
        column: (match.index ?? 0) + 1,
        label: `文件名含${check.label}`,
        length: match[0].length,
      });
    }
  }

  const path = resolve(projectRoot, file);
  let content;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if (
      error instanceof TypeError ||
      error?.code === "ERR_INVALID_ARG_VALUE" ||
      error?.code === "ENOENT"
    ) {
      continue;
    }
    throw error;
  }
  if (content.includes("\0")) continue;

  for (const check of checks) {
    check.pattern.lastIndex = 0;
    for (const match of content.matchAll(check.pattern)) {
      const position = lineAndColumn(content, match.index ?? 0);
      findings.push({ file, ...position, label: check.label, length: match[0].length });
    }
  }
}

if (findings.length > 0) {
  process.stderr.write("[public-tree-check] 公开树扫描失败；疑似内容未原样输出：\n");
  for (const finding of findings) {
    const location =
      finding.line === 0 ? `${finding.file}（文件名第 ${finding.column} 列）` : `${finding.file}:${finding.line}:${finding.column}`;
    process.stderr.write(
      `- ${location} ${finding.label}（匹配长度 ${finding.length}）\n`,
    );
  }
  process.exitCode = 1;
} else {
  process.stdout.write(
    `[public-tree-check] 公开树扫描通过：已检查 ${files.length} 个公开候选文件。\n`,
  );
}
