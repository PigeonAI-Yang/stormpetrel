# AGENTS.md — Stormpetrel

Stormpetrel（暴风海燕）是一个本机优先的中文代理控制面板；技术栈为 Bun + TypeScript + Hono 后端、React + Vite 前端和 Tauri v2 桌面壳，并使用固定版本、固定 SHA-256 的 mihomo 官方二进制做配置验证。

## 强制门禁

- 提交前必须运行 `bun run verify`；它依次执行 `bun run core:install`、TypeScript 类型检查、ESLint、Bun 测试、`bun scripts/guard.ts` 和前端构建。
- `bun install` 的 `prepare` 会把 hooks 路径设为 `.githooks`；pre-commit hook 会运行 `bun run verify`。
- CI 的 `verify` 必须绿色才能合并。
- 全绿才能提交/合并；不得跳过、禁用或静默任何检查。

## 门禁覆盖

- `package.json` 必须保留 `dev`、`build`、`start`、`typecheck`、`lint`、`test`、`guard`、`core:install`、`verify`、`check` 和 `prepare` 可执行门禁。
- 控制服务器只绑定 `127.0.0.1`，API 路由必须要求共享 Stormpetrel client header。
- 前端不得导入 server 模块或 Hono；server 不得导入前端或 React。
- 前端网络与浏览器存储访问集中在 `src/web/api.ts`，禁止 `dangerouslySetInnerHTML`。
- `src/core/` 保持纯领域逻辑，不访问 Node I/O、网络、server 或 web 模块。
- `src/web/` React 组件文件不得超过 200 行。
- 前端样式使用 OKLCH 设计令牌，禁止十六进制颜色、渐变文字和过大圆角。
- `AGENTS.md` 是唯一允许的标准 agent 入口，且必须通过机器校验；`CLAUDE.md`、`.cursorrules` 等其它 always-on prose 仍禁止。

## 架构合同

本仓库目前没有 `docs/architecture.md`；架构边界以 `README.md` 的安全边界、桌面托盘版说明以及 `scripts/guard.ts` 的可执行规则为准。不要为了补文档而硬造架构文档。

## 门禁文件改动授权

`scripts/guard.ts`、`scripts/check-gate-tamper.ts`、`eslint.config.js`、`tsconfig.json`、`.githooks/*`、`.github/workflows/*` 和 `tests/guard.test.ts` 属于受保护门禁文件。修改这些文件的 PR 必须经过 CODEOWNER 审查并添加 `gate-change-approved` 标签后才允许合并。

## 默认开发方式（pstack / 土豆姐）

所有项目默认按 pstack 走，不用等用户重申：先读本文件与架构合同，门禁不全绿不提交；流程：架构合同 → 可验证小切片 → 硬门禁与回归测试 → 独立干净会话验收；修 bug 先复现再修根因。
