# paseo-dsh 项目规则

按用户目标选择相关章节。问答、方案讨论和只读审查只做必要取证。
安装、升级、真实环境检查和发布各有触发条件。按实际完成的检查报告结果与缺口。

## 安装本分支

- 安装前完整阅读 [改造指南](docs/ADOPTION.md)，按 [README 的 Agent 安装步骤](README.md#-复制这段给你的-ai-agent推荐)执行。
  版本下限与支持线核对 `paseo-plugin/server/doctor-core.mjs`，历史示例可能滞后。
- 先向用户原文转述 Paseo 的「Plugins are trusted, unsandboxed code...」提示并取得同意，
  再执行 `paseo plugin add github:bccy/paseo-dsh:paseo-plugin`。首次加载会建立 profile，免跑 `install.sh`。
- 从 `paseo plugin ls` 的 DIRECTORY 取插件目录，运行 `node <插件目录>/bin/paseo-dsh.mjs probe`。
  原样采用探测结果，保留已有配置。探测失败要说明原因，禁止猜测模型、能力或路由。
- 密钥存入 `~/.dsh/.credentials.yaml`，权限 `0600`，禁止回显或入库。
  装完或改配置后用同一 CLI 跑 `doctor`，全绿后按已获授权重启 daemon 并核对生效情况。

## 修改前按需查阅

- 按改动模块和失败场景检索 [现场记录](docs/FIELD-NOTES.md) 与 [改造指南第 4 节](docs/ADOPTION.md#4-踩坑清单)，
  重点排除静默降级。引用重号条目时带标题。改 goal 先读 [目标语义](docs/GOAL.md)。
- 涉及历史缺陷、删除或替换实现时，对照 [10 月 20 日](docs/FULL-AUDIT-20261020.md)、
  [10 月 29 日](docs/FULL-AUDIT-20261029.md)、[11 月 2 日](docs/FULL-AUDIT-20261102.md) 的相关裁决，
  核对当前调用方、删除的入口和有意保留的行为。历史报告按对应版本使用。
- 按文件和能力在 [验证清单](docs/HARNESS.md) 查必跑项。新增检查在该文档登记，
  可移植的离线检查同时纳入 `harness/offline-checks.cjs`。长清单集中放在 `docs/`。

## 架构与契约

- Paseo daemon 通过 `fork()` 启动独立的 `plugin-process`。`paseo-plugin/server/` 实现 provider 契约，
  通过 stdio JSON-RPC 与 `dsh-bridge/lib/` 通信，同一连接的会话共享 DSH 子进程。
  本仓库定义中间协议，变更时同步修改两端并验证兼容性。
- 使用公开扩展点，禁止修改已安装宿主的 `dist` 或为此 fork Paseo、DSH。
  宿主缺陷列为已知问题并跟进上游。宿主内存和时序结论要有对应版本的宿主源码位置或实测证据。
- `paseo` 句柄从 hook 或 RPC 回调上下文获取，`connect()` 中不可用。
  禁止注册 `before("agent.session_open")`，它会导致插件起停时跨 provider 会话失效。
  可用 `on("agent.turn_started")`、`on("agent.turn_ended")` 或 RPC。
- 提问卡、计划卡和事件形状对照宿主原生 Codex / Claude 适配器。能力声明与实际数据源一致。
  不支持的输入发 `request.failed`，无法翻译的内容块抛错，禁止静默丢弃或误报 `request.completed`。
  取消只作用于相应回合，保护共享进程与其他会话。
- 从 profile 读取 provider、model 和路由，缺失时明确失败。默认组合为 `dsh-base` 与 `dsh-paseo-bridge`。
  叠加 `dsh-web-app` 后缺少 Plan 时，按 [插件验证顺序](docs/HARNESS.md#插件验证顺序)核对 `plan-mode`。
- 优先复用已有实现，先验证目标版本的 API 与语义，在注释中说明依赖边界。确需自研时在 `docs/` 留依据。
  只用稳定等价的公开 API 或宿主原生行为替换现有实现，并在同一提交删除整块旧实现。
  避免依赖未承诺兼容的内部服务，修复缺陷与大规模迁移分开处理。

## MCP 传输

- 修改 `paseo-plugin/server/dsh-process.ts` 的 `mcpEntries()` 时同时核对注入来源与传输类型。
  Streamable HTTP 走 gateway。stdio 仅允许插件自身注入且在 `GATEWAY_STDIO_SERVERS` 中的 `server_browser` 走 gateway。
  用户配置的 stdio 即使同名也走原生 `@deepseek-ai/dsh-mcp-client`。legacy SSE 按名称明确拒绝。
- 嵌入式桥无法另装依赖。保持 `dsh-bridge/lib/mcp-stdio.js` 的最小实现和 gateway 的
  `mcp_list_tools`、`mcp_tool_schema`、`mcp_call_tool` 接口。变更后验证注入与两种传输。

## 修改后的验证

- 检查本工作区用 `node paseo-plugin/bin/paseo-dsh.mjs doctor` 或同一入口的 `probe`。
  禁用 `npx paseo-dsh`，它解析到 npm 上游包。已安装插件的验证使用对应插件目录。
- 改了 `dsh-bridge/` 必须重生成内嵌桥，运行 `node paseo-plugin/scripts/generate-bridge-assets.mjs`，
  将 `paseo-plugin/server/bridge-assets.ts` 随源码提交。核对 `node harness/dsh-api-contract-check.mjs`。
- 改 `paseo-plugin/server/*.ts` 必跑 [插件验证](docs/HARNESS.md#插件验证顺序)。先跑
  `node harness/bridge-assets-check.mjs`，再用 `harness/plugin-build.cjs` 构建，依次执行编译目录内
  `plugin-check.cjs --self-test` 和真实模型 `plugin-check.cjs`。裸 `tsc --outDir` 会漏运行资产。
- 对照 [脚本判据](docs/HARNESS.md) 验证协议和数据，尤其是客户端脉冲、流式合并与历史重放。
  切换阶段时清空旧事件或按 `turnId` 过滤。改流式还必须跑 `node harness/stream-probe.mjs`，
  确认单步内快照增长且首个 delta 明显早于持久化的 `assistant/message`。
- 真实模型检查消耗 token。优先一次性 `DSH_HOME`，核对显式环境覆盖与脚本的隔离模式。
  使用真实 profile 须在授权内，支持隔离的脚本通过 `--allow-real-profile` 显式切换。
- 跟 DSH 升版只跟稳定线，先看 release notes，按 [升级顺序](docs/HARNESS.md#dsh-升级顺序)执行。
  必需检查失败先处理。`doctor` 检查安装条件，真实回合另行验证。

## 撤回与重放

改撤回或 `dsh-bridge/` 时按 [撤回验证](docs/REWIND.md#验证)顺序执行离线、真实日志、模型与宿主检查。
`rewind-native-check.mjs` 会操作运行中的真实 daemon，取得授权后显式传 `--allow-real-daemon`。

- 替换事件使用 `user/message` 和 `source.kind="paseo-rewind"`，append 后在回执前 `await sessions.flush(session)`。
- 重放只折叠本桥的撤回缝，保留 compaction 的 replace。对话撤回的 canary 在 `request.completed` 之前发，
  `scope: "files"` 不发 canary。完成报告在回执后发送。宿主行为复验前保留 canary 机制。
- 真机用新会话验证消息、文件恢复、会话身份和重开后的状态。记忆插件可能召回被撤内容，验收时隔离或记录例外。

## 提交与发布

- 提交代码前对改动的 JS 执行 `node --check`，在 `paseo-plugin/` 执行 `npx tsc --noEmit`，核对完整差异。
  禁止引入个人 provider、模型 ID、base URL、密钥或本机真实路径。虚构测试路径除外。
- 可以先做本地修改、自测和本地提交。代码 push 遵循用户授权。
- 交给用户在本机真实环境测试，等用户明确确认测试通过并同意发布后，才能执行 `npm publish`、
  `npm deprecate`、目录收录、打 tag 或发 Release。发布目标须与本分支的交付渠道一致。
