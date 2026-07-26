# ADR-0001 · 开发期工具链：源码直跑（tsx）+ tsc 仅类型检查

- 日期：2026-07-26
- 状态：已接受（M8 打包阶段复审）

## 背景

docs/16.1 规定构建为 `tsc`（类型+声明）+ 打包器。M0–M7 阶段每次修改都全仓编译会拖慢迭代，
且 monorepo 十余包的 project-references 构建编排对当前阶段无产出价值（不发布 npm 包，进程均在本机源码运行）。

## 决定

1. 开发与测试期：包的 `exports` 直指 `src/index.ts`，运行时用 `tsx` 直接执行 TypeScript 源码；`tsc --noEmit` 承担全量类型门禁；vitest 原生消费 TS。
2. `module: preserve` + `moduleResolution: bundler`（相对导入免扩展名），替代 docs/16.3 示例中的 `NodeNext`。严格性开关（strict 全家桶）全部保留。
3. 生产打包（dist 产物、一键包、Docker 镜像）在 M8 引入 tsc+esbuild/tsup 流水线时恢复 docs/16.1 方案，届时本 ADR 复审。

## 后果

- 优点：迭代零构建等待；无 dist/src 双份解析问题；子进程（runtime-host fork player-runtime）统一经 tsx 加载。
- 代价：运行期依赖 tsx（devDependency）；M8 需补建打包流水线并回归。
- 风险控制：`tsc --noEmit` 与 vitest 在 CI/回归中双门禁，类型与行为都有闸。
