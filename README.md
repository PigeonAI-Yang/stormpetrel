# Stormpetrel 暴风海燕

Stormpetrel（暴风海燕）是一个本机优先的中文代理控制面板，用于导入 Clash Verge 配置、检查节点状态、编译受控的 mihomo 配置，并通过本机控制器执行安全重载。

## 第三方内核与商标声明

Stormpetrel 是独立项目，与 `MetaCubeX/mihomo` 项目没有任何隶属、赞助、背书或官方合作关系。

`mihomo` 是独立的第三方代理内核。Stormpetrel 不复制、不修改、也不再分发 mihomo 源代码；验证流程只会从上游 GitHub Release 下载固定版本、固定 SHA-256 的官方二进制用于 `mihomo -t -f <临时文件>` 配置检查。mihomo 内核本身依据 **GNU General Public License v3.0 (GPL-3.0)** 授权；使用、复制或再分发该内核时必须遵守其上游许可证和条款：

- 上游项目：<https://github.com/MetaCubeX/mihomo>
- 上游许可证：<https://github.com/MetaCubeX/mihomo/blob/Alpha/LICENSE>

本仓库中由 Stormpetrel 作者编写的代码和文档采用 [MIT License](./LICENSE)。MIT 许可证只适用于 Stormpetrel 自身，不改变 mihomo 或任何其他第三方组件的许可证。

## 安全边界

- 控制服务器只绑定 `127.0.0.1`。
- 控制器地址只允许本机 loopback 地址。
- 编译后的配置先写入系统临时目录，由真实 mihomo 内核执行 `mihomo -t -f <临时文件>`；该验证不会读取、修改或重载任何正在使用的 Clash Verge/mihomo 配置，也不会连接控制器。
- 只有显式执行应用操作时才会写入目标配置；写入前会验证、备份、原子替换，热重载失败时尝试回滚。

## 开发与验证

要求：Bun 1.3.x、Git、可访问 GitHub Release 的网络连接。

```sh
bun install
bun run dev
```

完整门禁：

```sh
bun run verify
```

`verify` 会下载固定版本并校验哈希的 mihomo 内核到本地 `.cache/`，然后依次运行 TypeScript 类型检查、ESLint、测试（包含真实 `mihomo -t` 编译产物验证）、可执行架构守卫和前端构建。

`bun install` 的 `prepare` 脚本会把仓库 hooks 路径设置为 `.githooks`；提交的 pre-commit hook 会运行 `bun run verify`。

## 工程门禁保护

`scripts/guard.ts`、`eslint.config.js`、`tsconfig.json`、`.githooks/*`、`.github/workflows/*`、`tests/guard.test.ts` 以及 gate-tamper 检查脚本本身都属于受保护门禁文件。修改这些文件的 Pull Request 会被 CI 明确标记；只有在 CODEOWNER 审查后添加 `gate-change-approved` 标签，该检查才会放行。
