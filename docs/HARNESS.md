# harness 离线检查清单

按改动的路径、功能名或脚本名检索本页，确认必跑项和判据。通用约束见 [AGENTS.md](../AGENTS.md)。
逐脚本说明集中维护在这里，避免每轮注入长清单。FIELD-NOTES 第 77 条记录的是旧版行为。
DSH `0.3.0-rc.2` 的指令渲染器分别计算全局与项目预算，实际限额由 `maxBytes` 决定。

## 插件验证顺序

改动 `paseo-plugin/server/*.ts` 或升级 DSH 时，从仓库根目录开始。先确认 `DSH_HOME`、
`DSH_BINARY` 指向预期环境。改过 `dsh-bridge/` 先按项目规则生成内嵌桥。
插件加载会将内嵌桥写到所用 profile，过期副本会让验证跑在旧代码上。
下面以 `.dbg` 为本次专用构建目录，并行任务换用各自的空目录。任一步失败先修复再继续。

```bash
node harness/bridge-assets-check.mjs
node -e "require('./harness/plugin-build.cjs').buildPlugin({ dir: '.dbg', quiet: false })"
cp harness/plugin-check.cjs paseo-plugin/.dbg/
cd paseo-plugin/.dbg
node plugin-check.cjs --self-test
node plugin-check.cjs
cd ../..
```

构建器会复制 `server/*.mjs` 等运行资产并标记 CommonJS。`--self-test` 只验证加载和图片块翻译，
下一条命令须用真实 DSH 跑模型回合，检查能力、事件形状和失败语义，消耗 token。
验证完只清理本次构建目录。改判据时另跑 `node harness/harness-gates-check.mjs`。
子会话、插话、MCP 注入、助手流式、图片等假桥检查由下方离线入口统一编译运行。

- `plugin-check`、`route-test`、`tools`、`stream-probe` 和 `rewind-e2e`、`rewind-merge-e2e` 默认用
  `harness/isolated-dsh-home.cjs` 创建一次性克隆。凭据通过链接使用。显式设置的 `DSH_HOME`
  会直接使用，只有获准操作真实 profile 时才传 `--allow-real-profile`。启动时核对实际模式。
- `catalog.mjs`、`probe.mjs` 会使用实际选择的 profile，先核对目标。真实 daemon 验证单独执行，
  见 [撤回验证](REWIND.md#验证)。用 `turnId` 过滤或在阶段切换时清空事件，避免旧回合误命中。
- 若叠加 `dsh-web-app` 后 Plan 消失，检查 `dsh --profile <name> --dump-config` 中的 `plan-mode`。
  确认该行被禁用且需要恢复时，在该 profile 的 `cordis.patch.yml` 末尾按 id 覆盖
  `- id: plan-mode`，下一行缩进设置 `disabled: false`，保留原 `config.section`。
  复核合并结果和 `paseo/catalog` 的 `planMode`。

## DSH 升级顺序

只跟目标稳定线。先读 `deepseek-ai/deepseek-harness` 对应版本的 release notes，按
`harness/dsh-api-contract-check.mjs` 的依赖清单在临时目录用 `npm pack` 对比相关包 `lib/`。
重点检查提示词变量、插件 schema、工具 API、异步就绪时机以及契约脚本未覆盖的内部服务。
评估影响后选择对应回归项。下面各步按顺序执行，必需检查失败时先处理失败。

1. 备份配置并记录可回退的安装来源、版本和进程。用 `dsh --version`、`npm ls -g --depth=0`
   和 `node paseo-plugin/bin/paseo-dsh.mjs doctor` 保存基线，核对终端与 daemon 使用的路径。
2. 在授权范围内通过原安装渠道升级。npm 全局安装使用 `npm install -g @deepseek-ai/dsh@<version>`，
   将占位符替换为核对过的目标版本。
3. 依次运行 `node harness/dsh-api-contract-check.mjs`、`node harness/bridge-assets-check.mjs`、
   `node paseo-plugin/bin/paseo-dsh.mjs doctor`。版本判定见 `paseo-plugin/server/doctor-core.mjs`
   的 `isSupportedDshVersion`，包含预发布版本比较和支持线检查。
4. 接上方[插件验证顺序](#插件验证顺序)的构建、自测和真实回合。`doctor` 只能确认安装条件，
   仍要验证回合及相关模型目录。按改动补跑 `harness/plugin-build-check.mjs`、`harness/frame-reader-check.mjs`、
   `harness/transport-frame-check.mjs`、`harness/mcp-http-check.mjs`、`harness/mcp-stdio-check.mjs` 等。
5. 确认受影响会话已持久化、可接受中断且重启在授权内，再执行 `paseo daemon restart`。
   重启后核对实际 Web 端口、worker 和 DSH 进程的可执行路径与启动时间（`ps -o lstart= -p <pid>`），
   确认新进程已加载目标版本。

## 统一 portable CI（宿主 ≥ 0.19.0，测试 SDK 见 `paseo-plugin/package.json` `devDependencies`）

```bash
cd paseo-plugin && npm ci --no-audit --no-fund
cd ..
node harness/offline-checks.cjs
node harness/offline-checks.cjs --list       # 只列出当前机器可执行清单
```

`harness/offline-checks.cjs` 是唯一可执行清单，push / PR workflow 和 upstream sync 共用。
它先严格执行 `tsc --noEmit`，再用 `plugin-build.cjs` 构建 `.dbg-offline-checks` 并在每个检查前
复核 `freshness()`。CJS emit 的兼容诊断不代替类型检查；流程中没有 `tsc || true`。
默认首个失败即退出，`--keep-going` 收集所有失败但最终仍 exit 1。不会安装全局 DSH/Paseo、
运行真实 profile/模型、连接 daemon；脚本需要的写入只在生成编译树与一次性夹具中。
新增 portable 检查登记到该 runner，本页说明判据；不要复制到第二份 shell 列表。

不在 portable CI：`mcp-stdio-check`、`dsh-api-contract-check`、`bridge-server-check`、`rewind-transaction-check`、
`identity-env-check` 等需已安装 DSH 包的检查；`rewind-notice-delivery-check`、
`stable-host-child-check` 等需宿主类的检查；以及所有真实模型/daemon/UI 检查。
没有安装对应运行时是未验证，不能当成通过。
其中 `mcp-stdio-check` 虽然不需要网络、profile 或模型，但仍加载 DSH 安装中的
`dsh-subprocess` 环境策略；修改 MCP stdio 路径时必须另跑，不能只交付 portable CI 结果。

### 2026-12-13 增补

在仓库根目录执行 `node harness/offline-checks.cjs --keep-going`。实际入口以 `--list` 为准。
`paseo-plugin/test/*.test.cjs` 自动纳入，单独复跑可执行 `node --test paseo-plugin/test/<文件名>`。

| 入口 | 关键断言 |
| --- | --- |
| `harness/harness-gates-check.mjs`、`harness/plugin-build-check.mjs` | 链接物化、带注释及空格的 YAML 路径、流式旧帧和终态归属、工具定义随时间变化、非对象参数、运行资产删除及改名。`session-calls.mjs` 完整通过返回 0，参数违规返回 1，缺少可验样本、定义或日志损坏返回 2 |
| `harness-isolation.test.cjs` | 外层设置哨兵程序和目录，分别验证成功和失败退出时不会调用外部 DSH 或污染调用方目录 |
| `harness/bridge-assets-check.mjs`、`harness/bridge-entry-check.mjs` | 桥、OpenViking 钩子及策略与生成文件一致，输出失败只触发一次运行时释放 |
| `harness/goal-state-order-check.cjs`、`goal-tool-rows-check.cjs`、`p003-timeline-check.cjs` | 目标命令在状态行之前出现，真实工具和投影各自可见，工作流和目标重放一致 |
| `harness/context-usage-check.cjs`、`p003-permission-check.cjs`、`agent-message-check.cjs`、`jobs-timeout-check.cjs`、`sweep-check.cjs` | 用量、审批、兼容通知、后台超时及动画几何。后三项由 runner 复制到编译目录执行 |
| `process.test.cjs`、`process-lifecycle.test.cjs`、`shared-dsh-record.test.cjs` | 显式隔离 `DSH_HOME` 和浏览器数据。启动路径、配置名、初始化失效、排队超时、跨会话撤卡、失效进程记录与归属不明的对照 |
| `bridge-transport.test.cjs`、`session-protocol.test.cjs` | 真实管道关闭、背压、64 MiB 超限和另一个会话继续重放。取消未发送时保留回合。覆盖同一数据块内连续回合、子会话重叠历史、消息信封、撤卡和配置预检 |
| `notification-delivery.test.cjs` | 旧报告延迟回读、拿到句柄前后的两种重建顺序、通知语言和无客户端时的目标推送。`p003-live-check.mjs` 另用真实模型及模拟通知出口检查离线完成与重放 |
| `antigravity-accounts.test.cjs`、`antigravity-runtime.test.cjs`、`antigravity-fallback.test.cjs` | 合成 CLI、配额前后独立取样、销毁等待、切换确认和批量迁移复核、元数据恢复、延迟重定向及自动重试与人工切换交错 |
| `openviking-capture.test.cjs`、`openviking-hook.test.cjs` | 回环服务验证落盘前断连、落盘后丢回执、持续拒收、会话过期和队首隔离。核对长回合的停止边界、同文输入、未完成行、大文件及 POSIX 特殊路径 |
| `console-pricing.test.cjs`、`pricing.test.cjs`、`usage-stats.test.cjs`、`antigravity.test.cjs` | 草稿和币种切换、区域覆盖价、模型变体、损坏日志、数据库序号复用及早期步骤时间修正。跨切价边界用实际统计读取器核对周估算和逐条总计 |
| `agent-directory.test.cjs`、`agent-visibility.test.cjs`、`subagent-live.test.cjs` | 共享订阅、首读失败恢复、分页期间增删、隐藏保留标签页可见性门控（防锁死退避、活跃映射淘汰保护、轮询桥恢复合并 inflight）、最后一个消费者卸载、订阅断流以及超过缓存上限时的活跃引用 |
| `install.test.cjs`、`diagnostics.test.cjs`、`dsh-plugins.test.cjs` | 相对安装路径、错误输入零写入、版本和凭据结构、竞争接管锁、页面销毁以及跨分块脱敏 |

以下专项使用本机安装的包，单列于 portable CI 之外。替换 `HOME` 时先设置
`DSH_INSTALL_DIR`、`DSH_PACKAGES_DIR` 和 `PASEO_CLI_ROOT` 指向原安装目录。

- `node harness/bridge-creation-check.mjs` 使用真实 DSH 工厂和注册表验证预设恢复、创建与关闭、失败重试和写租约释放。`BC-C01` 在命令加载降级后切换模型，比较发布时的实际路由、模型和用量镜像；`BL-01`–`BL-03` 另验证并发适配器加载失败无未处理拒绝且隔离其他路由并可重试、已准入 `apply_patch` 写票据内惰性 `observedPaths` 作用域隔离（保留部分写并在提交/取消/重复结束/关闭时释放），以及 `lastUsageState` 复用 `assistantUsage`、随路由淘汰、清理未路由子会话并隔离创建前后同 id 快速重开。
- `node harness/bridge-misc-check.mjs` 使用本机 DSH 及 Paseo 检查活动子树、归档诊断和宿主消息来源。
- `paseo-plugin/test/catalog-cache.test.cjs` 的旧句柄迁移用例需要 `PASEO_CLI_ROOT` 指向本机 CLI 包根目录。它使用真实 `AgentManager`、插件适配器和假桥验证重开时的持久化更新。未设置变量时此子例跳过，双环境归档的插件层用例仍会执行。
- `node harness/rewind-notice-delivery-check.mjs` 用宿主的实际时间线和客户端事件转换路径覆盖 `rewind`、`replacement`、延迟和重复投递。若宿主升级，先核对异步 `getTimelineRows`、`fetchTimeline` 与撤回目标仍有效。
- `node harness/mcp-gateway-guard-check.mjs`、`node harness/mcp-stdio-check.mjs` 和 `node harness/mcp-gateway-call-check.mjs` 检查取消、目录刷新、双向请求、容量和跨服务并发。`mcp_list_tools` 可通过 `refresh: true` 主动更新，服务端未推送变化时需显式刷新。
- `node harness/goal-bridge-check.mjs` 验证清除目标时的版本核对、失效确认和旧桥拒绝。`node harness/dsh-api-contract-check.mjs` 检查本机 `GoalService` 和 `AgentPresetRegistry` 对应方法。

- `harness/lifecycle-hook-check.cjs`：真实编译 `index.server`，fake server **只有 addHook**，
  没有旧 `on/before` 兼容口。精确断言六个 hook（create.after、turn.before/after、
  permission.before/after、archive.after），每个异步 handler 都捕获本次 callback 的 Paseo
  句柄，cleanup 全部释放；open.before / create.before / 多余 close hook 均不能混入。
  改 server 入口或 hook 名称必跑；不创建 profile，不开 provider connection。
- `harness/timeline-kind-check.cjs`：执行编译的 client entry 与 stream-stats 注册逻辑，
  拦截实际 `addTimelineRenderer` 的全部 kind（含 DSH 与 Antigravity 渲染器），按 `^[a-z][a-z0-9-]*$` 校验。UI 组件不挂载，
  `requireClient` 桩掉控制台壳、各 Tab 模块与 Antigravity 的 RN 界面模块（`./client/console-screen`、`./client/console-diagnostics`、
  `./client/console-usage`、`./client/console-pricing`、`./client/console-heatmap`、
  `./client/deepseek-mark-svg`、`./client/use-locale`、`./client/subagent-live`、`DshPluginsContent`、
  `registerWithLiveTitle`，以及 `client/antigravity` 下的 `./switchingFooter` 等界面组件）；
  在内存里把实际注册的 kind 改为大写字符串，必须拒绝（负向变异控制）。新增 renderer 或改动
  `index.client.tsx` / `client/antigravity/index.ts` 的顶层 client 导入必跑。
- `harness/plugins-lock-check.cjs`：DSH Plugins 页唯一直接写入（启停 bundle，改
  `dsh.profile.bundles`）的 profile 锁协议：`<profile>/package.json.lock`，`wx` 创建、
  内容 `` `${pid}\n` ``，与 DSH 自己的 `@deepseek-ai/dsh-atomic-write` 互斥。断言成功写入
  有序落盘并释放、重复启用幂等、并发两个修改恰好一个 changed、死持有者的陈旧锁被回收、
  受保护 bundle 拒绝、坏 manifest 拒绝且不重写。全部在 `mkdtemp` 目录里跑，不读真实
  `$DSH_HOME`、不起 `dsh`。**改 `server/dsh-plugins.ts` 的锁、`setEnabled` 或 profile
  manifest 读写必跑。** 本页锁与 DSH 的差异（DSH 无条件释放、本页只释放自己仍持有的）见
  `docs/FIELD-NOTES.md` 第 116 条。
- `paseo-plugin/test/dsh-plugins.test.cjs` — DSH Plugins 页服务端回归：profile 锁（只释放
  自己持有的、活持有者超时、陈旧锁回收）、失败码过 RPC，以及 **bundle 解析**（2026-11-19 修复：
  profile 自己的 `node_modules`、共享 `$DSH_HOME/profiles/node_modules`、dsh 安装目录三种布局
  + 真缺失；解析顺序为安装锚点→profile 锚点、安装副本优先且 `official`；官方包显示版本且
  不可卸载/更新）。夹具自建三种布局并用显式 `installAnchor`（`null` 关闭安装解析），不读真实
  `$DSH_HOME` 或全局安装、不起 `dsh`。**改 `server/dsh-plugins.ts` 的 `resolveBundlePackage`、
  `#describe`、`setEnabled`、remove/update 或 `readRows` 的包目录来源必跑。**
- `paseo-plugin/test/diagnostics.test.cjs` — DSH 控制台「设置」Tab 环境概览与按需 Doctor 诊断回归
  （**13 条**；已登记在 `offline-checks.cjs` 的 `pluginTests`，纳入 portable CI）：断言抽取至
  `paseo-plugin/server/doctor-core.mjs`（由 `server/diagnostics.ts` 静态内嵌、`lib/doctor.mjs`
  薄壳重导出）的共用纯函数 `runDoctorChecks` / `runDoctorChecksAsync`；
  凭据脱敏防泄密（含畸形 YAML、缺失 `version: 1`、非法键名、内联 key、Authorization 头、URL
  userinfo 与 query 参数，严禁泄漏 `.credentials.yaml` 原文或解析错误片段）；POSIX 权限判定
  （`0644` / `0600`）、缺失凭据文件 / 缺失 ref / 旧扁平布局检测；`dsh.diagnostics.overview`
  快速只读概览（零子进程版本探测与缓存）对比 `dsh.diagnostics.run-doctor` 完整 `--dump-config` 诊断；
  4 路并发单飞互斥（single-flight mutex）与 20s 超时清理（含挂起 runner 与真实挂起子进程）；
  Paseo 打包隔离回归（独立 `/tmp` 子进程 `resolveDoctorModulePath(...) === undefined` 下 `overview()` /
  `runDoctor()` 正常、Paseo `eval` 包装 CJS bundle 下 `import.meta.url === undefined` 且无 `__dirname`
  正常求值，以及 `options.doctorModule` / `options.doctorModulePath` 测试覆盖）；
  以及 `paseo-dsh doctor` CLI 零回退。运行：`cd paseo-plugin && node --test test/diagnostics.test.cjs`。
  **动了 `server/doctor-core.mjs`、`lib/doctor.mjs` 共用校验、`shared/diagnostics.ts`、`server/diagnostics.ts` 或
  `index.server.ts` 的诊断 RPC 接线必跑。**
- `paseo-plugin/test/pricing.test.cjs` — 双币种模型估价引擎、官方价格自动同步、持久化存储与 RPC 契约回归
  （**16 条**；已登记在 `offline-checks.cjs` 的 `pluginTests`，纳入 portable CI）：`models.dev` 官方 API
  目录解析（`parseModelsDevCatalog`、官方第一方 provider 优先级与厂商命名空间防抢占、上下文阶梯与
  `cache_read` 回退）、通用公开模型族前缀匹配与边界安全（`deepseek-*`、`claude-*`、`gpt-*`、`o1/o3/o4-*`、
  `gemini-*`，含 tier 限定词防错折与解析优先级 `overrides > synced > reference > unpriced`、已同步行不泄漏
  内置参考备注）；长上下文阶梯（`longContextThreshold`）与 `cacheWrite` 回退；`USD` / `CNY` 混币种按各自
  原生币种计算并按汇率统一折算；未定价模型排除在 `pricedRequests` 之外；`$DSH_HOME/.cache/paseo-dsh-pricing-v1.json`
  与官方同步缓存 `$DSH_HOME/.cache/paseo-dsh-pricing-catalog-v1.json` 原子写入（`tmp + rename`、`0o600`）、
  24h TTL / 单飞互斥 / 并发串行更新与网络/HTTP/畸形 JSON/体积上限/超时失败保底（不破坏有效缓存并回退内置参考表）；
  覆盖项增删与 `resetOverrides`/`resetAll`、非法汇率/负单价/畸形输入校验与损坏文件安全恢复；
  `dsh.pricing.get` / `dsh.pricing.update` / `dsh.pricing.sync` RPC 契约与启动定时同步 `dispose()` 清理；
  以及 `shared/pricing.ts` Hermes 安全与 lifecycle-hook 红线断言。运行：`cd paseo-plugin && node --test test/pricing.test.cjs`。
  **动了 `shared/pricing.ts`、`server/pricing.ts`、`client/console-pricing.tsx` 或 `index.server.ts` 的定价 RPC 接线必跑。**
- `paseo-plugin/test/usage-stats.test.cjs` 验证 DSH 会话日志用量引擎，随 `offline-checks.cjs` 自动运行。
  同时测试 `.v4.jsonl.zstd` 与未压缩 `.jsonl`，核验 `$DSH_HOME/.cache/paseo-dsh-usage-v1.json`
  的原子更新、缓存命中与已删文件自动清理。固定文件大小和时间戳，覆盖连续改写、损坏、重开后保留旧值及修复后重读。
  另测主/子代理拆分（`all`/`main`/`subagent`）
  与按 `provider` / `model` 交叉筛选；首字延迟 TTFT `0..300s` 钳制与输出速度 `<=3000 tok/s` 边界过滤；
  371 天每日汇总与连续活跃天数（streak）；以及异步后台预热（background prewarm）与实时
  `indexing` 进度上报。不可用的目录、过期值和缺失文件由 `indexing.incomplete` 分别统计。
  现已同步覆盖 `parseSessionJsonl` 对齐 DSH `token-meter` 的重试/覆盖语义（`assistant/attempt`、`llm/retry-started`
  边界、同一步覆盖、流内 `usage` 回退、重试 TTFT 按单次调用从 `llm/retry-started` 起算以去除退避等待，以及旧日志
  顶层 `usage`/无 `turn/step`/部分缺桶兼容）、fork 派生会话在继承路由元数据时隔离继承前缀的重试/覆盖状态，
  以及旧 v2 缓存失效并重索引重试记录至 v3。
  在 `paseo-plugin` 运行 `node --test test/usage-stats.test.cjs`。
  **动了 `shared/usage.ts`、`shared/token-usage.ts`、`server/stats-bins.ts`、`server/usage-stats.ts`、`server/antigravity/stats.ts` 或 `index.server.ts` 的用量统计 RPC / 分桶 / 预热接线必跑。**
- `paseo-plugin/test/antigravity-telemetry.test.cjs` 与 `paseo-plugin/test/antigravity.test.cjs` 遥测/计费段（随 `offline-checks.cjs` 自动运行）：
  验证纯失败与缺失 `usage` 会话跨分组一致计入健康度且不污染计费（`antigravity.test.cjs` 同步覆盖计费排除及跨日零用量失败保留自身时间且不推进后续缺时间计费调用）、TTFT 均值（仅计有首字证据）与 TPS（仅计双边完整计时普通请求，健康/会话/近期/详情/brief 与 `client/antigravity/insights.tsx` 共用 `shared/antigravity/contracts.ts` 的 `computeTps`/`computeAggregateTps`）；
  覆盖时间范围、账号归属、主/子代理筛选与短窗口剪枝；并验证共享只读 SQLite 会话库缓存（`server/antigravity/conversationDb.ts`）
  冷读降半、热读零查询、不常驻 `step_payload`、响应 WAL 写入失效，以及共享层诊断（含 `readBriefs` 首读坏库）、冷读单坏行保住好行且 `partial` 降级/新文件不作回退、可信缓存遇确定性坏行追加保持原签名按版本去重回退并在修复后自愈。**动了 `server/antigravity/{conversationDb,telemetry,stats,index}.ts`、`client/antigravity/insights.tsx` 或 `shared/antigravity/contracts.ts` 遥测/TPS 必跑。**
- `paseo-plugin/test/dsh-metrics.test.cjs`（随 `offline-checks.cjs` 自动运行）：验证 `DshTurnMeter` 与会话/回合指标，
  包含重试 attempt 累计用量且不重复计步、无重试边界的同一步更新覆盖前值，以及宿主未协商指标能力时省略上报。
  **动了 `server/metrics.ts`、`shared/token-usage.ts` 或 `server/session.ts` 指标接线必跑。**
- `paseo-plugin/test/subagent-card.test.cjs` — 时间线子代理卡片服务端元数据、跨回合实时推送与状态摘要解析回归
  （已登记在 `offline-checks.cjs` 的 `pluginTests`，纳入 portable CI）：
  `item.metadata.dshSubagent` 只携带观测到的事实（缺失即省略，不伪造，启动回执不作最终报告，且不改
  `detail` 协议形状、过 `ProviderEventSchema.parse`）；跨回合实时完成（`DshSession.subscribeSubagentCards` /
  `dsh.subagent.live`）、重开运行中子代理经 `mergeSubagentState` 后的实时收尾、`DshChildSession.status("idle")`
  无 `turn/end` 时的 telemetry 收尾、`client/subagent-live.ts` 按 `agentId` 共享单订阅与滚动防回弹缓存；
  冷重开无终态子会话收尾为 `canceled`、与活进程加入（`reused: true`）保持 `running` 区分；按 `stepKey`
  幂等累计 `outputTokens` 防 replay/live 重叠重复计数，并验证实时与重放（经 `historyEvents`）在仅流内 `usage`、
  同一步覆盖、畸形用量样本保留前值及继承前缀过滤下遥测一致（无 `usage` 或畸形样本不发 `session.usage`）；以及 `list_agents` 三代输出格式（rc.3+ 纯文本、
  rc.2 树形 JSON、≤0.2.1 名册 JSON，排除 Lead）与 `archive_subagents`（文本/dry-run/JSON）解析器
  （畸形/混合形状一律 fail-closed）。运行：`cd paseo-plugin && node --test test/subagent-card.test.cjs`。
  **动了 `shared/subagent-card.ts`、`shared/subagent-live.ts`、`shared/token-usage.ts`、`client/subagent-live.ts`、
  `server/timeline.ts` / `server/session.ts` / `server/provider.ts` 的子代理元数据、重放预取或实时推送必跑。**
- `paseo-plugin/test/timeline-spacing.test.cjs` — 时间线间距、展开区高度上限与显示语言设置回归：
  `TIMELINE_STYLE_DEFAULTS` / `TIMELINE_STYLE_KEYS` / `EXPANDED_MAX_HEIGHT_DEFAULT`（260）与
  `timelineStyleSettings` schema（v6）默认值和数值边界一致；v1–v5 `migrate()` 折叠旧 margin 字段、
  补齐 `expandedMaxHeight` 并保留合法值；`languageSettings`（默认 `auto`，仅接受 `auto`/`en`/`zh-CN`）；
  `resolveCommandMaxHeight` 正常与边界窗口高度（0、负数、`NaN`、`Infinity`）；`client/locale.ts`
  语言覆盖优先级、未知值回退 `auto` 与订阅通知；`en` / `zh-CN` 设置页文案键对称且非空。运行：
  `cd paseo-plugin && node --test test/timeline-spacing.test.cjs`（已登记在 `offline-checks.cjs` 的
  `pluginTests`，纳入 portable CI）。**动了 `shared/settings.ts`（间距/展开高度/命令高度/语言设置或迁移）
  或 `client/locale.ts` 的语言覆盖/设置文案必跑。**
- `paseo-plugin/test/*.test.cjs`（**已登记在本 runner 的 `pluginTests` 清单里**，cwd 为
  `paseo-plugin`；也可 `cd paseo-plugin && npm test` 跑全部、`npm run test:process` 只跑 Windows
  启动器那一条）。各文件的判据见上文与下文对应段落；共同点是每个文件自建一次性 `DSH_HOME`/`mkdtemp`
  夹具或经 `harness/plugin-build.cjs` / `register-typescript.cjs` 加载，不 spawn 真实模型、不读真实
  profile。**改了对应运行时代码只跑对应文件时，也必须保证本 runner 全绿。**
- `harness/stable-host-child-check.mjs`：真实 `PluginAgentClientRegistry` + 协议假 provider，
  断言 canceled / failed / completed 后关闭仍保持终态。`PASEO_CLI_ROOT` 指向待验收宿主 CLI
  根目录，必须记录其实际版本；不进 portable CI。升级宿主、改 child close/终态必跑。
- `harness/workspace-badges-check.cjs`：工作区徽标的状态聚合、background agent 只计运行态、
  seen/删除/断开清理、旧 App 缺少注册 API 的降级；复用现有订阅而不额外读取。
  修改徽标或三个 pill 向徽标传递状态时必跑；`node harness/workspace-badges-check.cjs` 自编译，纳入 portable CI。
  `workspace-badges-preview.cjs` 需显式宿主 checkout 与输出参数，只生成预览，不进 portable CI，也不替代真实 App 截图。
- `harness/pill-contribution-check.cjs`：驱动真实 goal/team/jobs contribution，验证注册、发布失败恢复、
  本地/远端已读与 observer 生命周期。目录夹具按宿主的 `filter.includeBackground` 过滤首批快照、
  live upsert 和分页；background agent 必须经真实 pill 订阅进入真实徽标 store，不能只注入聚合夹具。
  修改三个 pill 的目录查询、发布或 observer 接线必跑；自编译，纳入 portable CI。

还有一组**离线**脚本，直接 require 编译产物、不需要 daemon（运行步骤写在各自头部注释里）。
下面清单里穿插的 `subagent-check.cjs` 归档用例与 `archive-registry-check.mjs` **不属于这组**：
前者是假 `dsh` 驱动的，后者要真 profile。

- `harness/timeline-check.cjs` — `TimelineBuilder` 的工具行状态机：`tool/call` → `tool/result`、
  重复 `tool/call` 不能把完成行重置回 running 或清空输出、`turn/end`（含 `aborted`）要把仍
  running 的工具收成 `canceled`。**251 条**：goal 轮次行 +17（`tool:goal:round:*` 由同一
  builder 产出、同轮幂等、不同轮 id 不同、`turn/end` 不取消它），todo `status` +6（`todoItems`
  的 status 序列 / `completed` 由同一 status 派生 / 文本 / 未知值归一 `pending`），
  **todo 清空 +4**（2026-11-08：`todo_write(todos: [])` 必须发出 `type:"todo"` 且 `items` 为空的
  行——宿主以空列表删任务、让 pill 消失；此前 `todoItems` 把空数组折成 `null` 被调用处跳过，
  静默丢清空。另钉住 call 级 `todo:<callId>` id、非数组 `todos` 仍不发、非空照旧；变异改回
  `items.length === 0 ? null : items` → 2 红/237）。2026-11-08 团队名册服务端 +12 条（239 → **251**）：
  per-builder 隔离（同名不同 description 不串）、`setTeamRoster` seed、`description` 缺失保留 /
  明确空串删除、非 team 行不携带 `teamRoster`、`settleRunningTools` 补 stamp、子会话
  `send_message` 行带名册；真实 `replayHistory()` 的 send 行经历史 `spawn_teammate` /
  `list_agents` 合并后仍带中文名册；`agentTeam` 投影成员无 description 时不清空 live 名册；
  child 自有名册不被父空快照清空、父非空快照合并而不删除 child 条目、空名册创建的行在
  settle 时被晚到名册替换。2026-11-14 工具失败身份 +11 条（实跑 **265**）：`tool/result.error`
  的 `name`/`code`/`reason` 透传到 `metadata.errorName`/`errorCode`/`errorReason`（空值不带键、
  成功行不带、不在 detail 上、能过 `ProviderEventSchema.parse`）。2026-11-15 rc.3 名册来源
  **`subagent/catalog` v3** +9 条（实跑 **274**，旧代码 265 过 / 9 红）：catalog 不出行且给紧跟的
  `send_message` 行带 `name → 中文 label`、客户端 `labelFor` 中文解读与未知 target 回落、
  `label` 缺失不写（带正控制，防止"什么都没写"也算过）、显式空串删除并回落、重复 catalog 单条
  且取最新、非 v3/非字符串字段不抛错不写脏值、**replay 路径**（真实 `replayHistory()` 的历史
  catalog + send 行）与重放后的 live 行都带中文、**子会话同步**（父侧 catalog 到达后子代理自己
  的 `send_message` 行带中文）。**动了 `server/timeline.ts` 的 `todoItems`
  （含空列表语义）、名册吸收（`#absorbRosterEntry` / 团队工具 / `subagent/catalog`）、
  `server/activity-timeline.ts` 的 goal 轮次分支或 `server/session.ts` 的重放过滤必跑。**
- `harness/p003-timeline-check.cjs` — 真实 `TimelineBuilder` → `ProviderEventSchema` → 客户端
  渲染数据的端到端：`goal/change`（目标行）与 `tool-workflow/*`（工作流/成员行）的完整快照、
  重复 start 不抹进度、run-end 的终态口径、后台工作流跨回合保持 running、死重放按 canceled
  收尾。本轮 +1 个用例：goal 轮次行渲染成 `Target`（`view.icon === "Target"`）。**动了
  `server/activity-timeline.ts`、`server/timeline.ts` 的 activity 分支或
  `client/tool-call-data.ts` 的 workflow/goal 映射必跑。**
- `harness/newest-check.cjs` — `client/newest.ts`、`client/stream-reveal.ts` 与 `client/row-entrance.tsx`
  的实时脉冲、入场门控、墨迹逐字揭示与 Web 滚动溢出观察器：
  - `client/newest.ts`：位置判定、提交批次（回放历史不闪）、窗口、交接、时钟、`normalizeRowTimestamp`、
    `shouldEnterLive` 纯函数契约、有界 `animatedKeys`（500 上限淘汰）与 `resetNewestForTests`；以及
    单次渲染批次挂载 `>= 2` 条新行（含**已有状态 agent** 与**同毫秒多行**，不因时间戳去重折叠为 1）
    识别为 batch 并激活 `replayUntil`。
  - `client/stream-reveal.ts`：CJK/ASCII 揭示节奏、`streamCursorAt`、Unicode 代理对不拆分、
    `splitRowStreamProgress`（含长摘要上限交接与 `streamSummary=false`）。
  - `client/row-entrance.tsx` 真实编译组件/hook 执行：已有状态 agent 一次批量挂载 5 条完成态行（含同毫秒）
    → 0 条触发 `RowEntrance` / `useInkStreamReveal`、首帧标题全显且全部写入 `animatedKeys`；单条真实新行
    对照正常触发；缺 `useLayoutEffect` 的最小 React 桩安全回退 `useEffect`；`useInkStreamReveal` 在
    `liveHint` 由 `true → false` 时立即取消 RAF/timer 并将 `cursor` 置 `Infinity`；Web 滚动框仅在
    `scrollHeight > clientHeight + 1` 时切换 `data-dsh-overflow-y="true"`（对应 `overscroll-behavior-y: contain`）、
    卸载时 `unobserve` 防泄漏、且兼容缺失 `MutationObserver`/`ResizeObserver`/`querySelectorAll`/`document.body`
    的最小 DOM 桩。
  **动了 `client/newest.ts`、`client/row-entrance.tsx` 或 `client/stream-reveal.ts` 必跑**（已登记在
  `offline-checks.cjs` 的 `compiledChecks`，纳入 portable CI）。
- `harness/rewind-notice-check.cjs` — 撤回完成提示的客户端半：`shared/rewind-notice.ts` 的两种
  locale 文案与计数回退（读不出计数时不得编数字）、`client/rewind-notice-data.ts` 对**旧**
  session.notice 撤回行的识别（transformer 要删掉它们，canary 不得误伤）、
  `client/rewind-notice-live.ts` 的实时监视器（live 事件弹一次、重复投递/重挂载不弹、回放/重拉
  不弹、交接窗口、目录观察的 provider/新鲜度/数量上限、失败上报、dispose 释放），以及
  `index.client.tsx` / `index.server.ts` 的接线（renderer 用 shared kind、启动监视器并调用 arm
  RPC、只以 `addHook` 注册允许的六个 hook、不注册 `agent.open.before` / `agent.create.before`）。本轮补的：兜底 notice 的
  **降级标记**（server/client 两份常量逐字相等的漂移守卫、双 locale 的「带标记可见 / 无标记仍删」）
  与 NC-03 的句柄迟到单元场景（`beginRewindReport` 后、`deliver` 前才捕获句柄 → 先建 replacement
  订阅再 append，超时后 append 有界）。**持久化失败文案**（`shared/rewind-notice.ts` 的
  `rewindPersistenceFailure`）：三码各自命中中英两份文案、`flush-failed` 的 detail 原样保留
  冒号与换行、detail 为空时不出现英文占位（中文句不再夹 "flush failed"）、未知码与非本前缀
  都**原样透传**（`undefined`；`not-durable` 因此必须是显式 `case`，两条断言联合钉住）、桥里
  `rewind-persistence:` 字面量的**跨进程漂移守卫**，以及三条文案按**关键短语集合**不得声称
  「什么都没撤回 / nothing was rewound」这类句子（只钉一条精确短语时，换个措辞就能绕过），
  并带**检测器反例控制**（把旧句写回去必须被识别出来，主断言才非恒真）——桥先 append 标记
  （内存 surface 已变）再 flush，失败的是落盘。
  **动了撤回文案、
  `shared/rewind-notice.ts`、`client/rewind-notice*.ts(x)` 或 `index.client.tsx` 的注册必跑。**
  运行：`node harness/rewind-notice-check.cjs`（自己编译到 `paseo-plugin/.dbg-p17-client`）。
- `harness/rewind-notice-delivery-check.mjs` — 撤回完成提示**能不能确定地到达时间线**：一个进程里
  接上真实宿主（`PluginAgentClientRegistry` + `AgentManager` + `agent-run-state`）与编译后的插件，
  下面垫 `fake-dsh-bridge.mjs`，并用一个**假 Paseo API** 把 `timeline.append` /
  `timeline.subscribe` / `timeline.refetch` 接到宿主自己的方法上。断言：报告作为插件行落在
  daemon 的时间线里恰好一条；conversation/`both` 的行在宿主派发
  `agent.timeline.replacement` **之后**才落（重建会删掉之前的行）；2s 快照写入 + 5s 时间线重建的
  慢宿主下同样成立；行不进 provider history，下一次撤回不会把它复活；拿不到 paseo 句柄时报告
  排队、捕获后补发；canary 仍先于回执；机制半：回执同回合发出的 `session.notice` 被宿主丢弃、
  而追加的行存活。降级路径在子进程里用
  `DSH_PASEO_REWIND_REPLACEMENT_TIMEOUT_MS` 缩短超时驱动，本轮固化成两个场景：`--degraded`
  （超时后等 4 次有界复核跑完，断言最终一行且 stderr 有 `could not be confirmed` 放弃日志）与
  `--degraded-late`（rebuild 晚于 timeout 到达 → 行被抹 → 补发、两次 append 同一 `noticeId`、
  最终恰好一行）；另有真实宿主 race 场景（begin 之后、deliver 之前才捕获句柄 → 先建订阅再
  append，绝不裸 append）。降级两模式既可由脚本自己 `spawnSync` 子进程（注入 300 ms 覆盖）也可
  **直接命令行跑**（`--degraded` / `--degraded-late` 在加载 report 模块前自己补上 300 ms 默认，
  否则会落回生产 10 s 上限、所有秒级断言假红）。provider history 按 0.16 的
  `PluginSessionHistory.read(provider)` 读（不是数组）；「重建后时间线没有被撤的 assistant 行」
  依赖假桥的 `paseo/history` 在成功撤回后折叠（模拟真实桥 `surface.js` 的撤回缝折叠），否则
  重建只能重放未变的脚本历史、断言没有实现可测。该折叠按 `scope !== "files"` 门控，与真实桥
  `rewindsConversation` 一致（files-only 不动对话、不折）。**已知潜伏保真度差异**：`files.error`
  / plan-failed 这类「对话已撤、文件层失败」的 success-error 回执，真实桥的标记已 append+flush
  成功、历史会折，假桥不折——当前没有检查在其后重放历史；若新增这类检查，必须先补折叠。**动了 provider 的 `session.revert`
  分支、`server/rewind-notice-append.ts`、`index.server.ts` 的句柄捕获/arm RPC、降级复核/补发，
  或宿主 `agent-manager.js` 的 rewind/hydrate/staging 逻辑必跑**（运行约 40s）。运行：
  `node harness/rewind-notice-delivery-check.mjs`（自己编译到
  `paseo-plugin/.dbg-p17-delivery`；不需要 daemon、不需要模型）。
- `harness/tool-call-check.cjs` — `client/tool-call-data.ts` 的工具行映射（图标、命令、diff、
  失败原因、终端卡）、渲染器结构守卫与正文截断口径：**generic 卡（read/fetch 无 meta、plan、
  `/command` 输出、agent message）与结构化 diff 卡的 body 不再截断**，改由受限 `<ScrollView>` 滚动
  + 复制全量 body（展开区高度上限由 `style.expandedMaxHeight ?? EXPANDED_MAX_HEIGHT_DEFAULT` 驱动，
  默认 260px，经 `expandedScrollStyle(expandedMaxHeight)` 绑定）；仍会截断的只有 legacy 纯文本 diff
  回落（6000 + 本地化标记）与 `headline`/`summary`。渲染器结构守卫亦覆盖 `InlineToolCall` 外壳包裹
  `<RowEntrance>`、各展开滚动区（Read/Diff/Search/Fields/Error/Generic）挂 `SCROLL_BOX_TEST_ID`、
  `HighlightedCode` / `HighlightedLine` 语义着色接线（shell/read/diff/JSON/generic）及 `TeamBlockView`
  接收 `maxHeight={expandedMaxHeight}` 与 `onCollapse`。本轮 385 → **397** 条（团队字段卡再 +46 → 443，见文末「团队（team）链」）：
  goal 状态行（`get_goal`）与轮次行（`goal_round`）都解析出 `Target`，其余**带 icon 键**的 `plain_text`
  行图标不变，无映射的 iconless `plain_text` 仍是 `Wrench`。**动了工具行渲染必跑（含失败原因：
  错误只认顶层 `item.error.message`；终端正文全量 + 动态高度/224px 纵向滚动 + 复制；展开高度/高亮/
  `<RowEntrance>`/`SCROLL_BOX_TEST_ID` 接线；goal 两行的图标/名字映射）。**
  - unknown 行的**通用字段卡（L1）**再 +38 → **481**（L2 起 `fields` 多一个 `receipt`，
    见下条）：`fields = {args, result, copyText}` 把
    `input`（及 output 为对象/可 parse 成对象的 JSON 字符串时的 output）拆成有序条目——
    短标量（数字/布尔/null/≤60 字符单行串）→ `fact`，多行或长串 → `text`（值保留真换行，
    **不出现字面 `\n`**），嵌套对象/数组（含顶层数组，如 `list_agents` 的成员数组）→ `json`
    （pretty JSON）；空对象 input 不出参数区；普通字符串 output 仍是 body 原文。摘要取第一个
    短的单行字符串参数（`key: value`），不再整段 JSON；结构化 output 的 body 清空、复制控件
    改拿完整结果 JSON（`copyText`，parse 自字符串时是原串、对象时是 pretty JSON）。有自己卡
    的工具（`create_goal`/`get_goal`/`update_goal`、`team_task_*`）**结果不拆**：卡解析失败仍
    保留原文 body（卡自己的回落契约），只把参数拆成条目；agentMessage 整行不出通用 fields；
    失败的 unknown 行仍出参数条目。渲染侧断言钉 `ToolFieldsView`（`data.fields` 接线、复制拿
    `copyText`、prose 不重序列化、嵌套值仍走代码面、`fieldFacts` 带 `flexWrap: "wrap"` 以便
    窄屏折行、正文与 JSON 条目同用 260px 滚动窗——滚动不截断）。
  - 高频 unknown 工具的**专门映射（L2）**再 +101 → **582**（修一轮再 +21 → **603**）：`send_message`（team `target` 版与
    subagent-control `agent_id` 版按 input 分流：team `{"sent":true}`→「已发送」、旧
    `{messageId,status}`→「已发送 · <status>」、subagent-control 文本→「已投递」）、
    `interrupt_agent`（同分流；`previousStatus`→「已中断（原 running）」）、`spawn_teammate`
    （摘要 name、`context:fork` 附「继承上下文」，description fact + prompt prose，回执
    `已创建 · status · model`）、`wait_agent`（摘要 timeout_ms→秒/分钟、缺省 30 秒；回执
    超时/有变化、`no-active-peer` 翻译、noProgress.message 作 prose）、`list_agents`（顶层数组
    →每成员一行 `target · role · status`，摘要数**排除 Lead**、仅 Lead→「仅主会话」、空数组→
    「无成员」且不出卡、旧版 `(no subagents)` 原文留在 body）、`job_output`（末行
    `[status: …]`→回执（`exit code` 翻译成退出码）、其余输出仍是代码面正文、copyText 保留完整
    原文含状态行）、`job_kill`（单行 `requested cancellation of job …`→「已请求取消」）、
    `mcp_call_tool`（摘要 `server/tool`、`arguments` 按 L1 规则拆条目、结果交 L1）、
    `read_image`（摘要 basename，不重复画图）、`run_code`（摘要 description、程序走新的 `code`
    条目=代码面）。**形状不符一律返回 null 退回 L1（不猜）**；失败行不进映射、不出成功回执；
    回执渲染为卡片底部一行弱化文案（`fieldReceipt`）。**动了 `client/tool-call-data.ts` 的
    `toolMapping` 及其后的 L2 段、`client/tool-call.tsx` 的 `ToolFieldsView`、`client/locale.ts`
    的 `toolCards` 表或 `index.client.tsx` 的 dsh-tool schema 必跑；动了 `locale.ts` 还要跑
    `locale-check`。**
    - 2026-11-07 再补 17 个工具（`memory_update` / `memory_migrate_relation` /
      `memory_reproject`、`plugin_manager`、`schedule_edit` / `schedule_view`、`remote_*` 11 个）
      的 L2 卡：每个 mapper 先校验输入必填字段，形状不符一律返回 null 退回 L1；memory 三个按
      `dsh-prime-memory` 的 render 默认中文句严格整句解析出回执（notice / 自定义句 / 任何不匹配
      都回落 L1），`plugin_manager` 按 `withNextStep` 的 `application` 出回执、list 的 entries
      逐项可见且 copyText 完整，`schedule_view/edit` 按 `TASK_SCHEMA` / `EDIT_OUTPUT_SCHEMA`
      出任务字段，`remote_*` 没有真实 `tool/call` 样本，只做输入侧 + description 明示的 receipt
      字段（`sessionId` / `localPath`+`bytes` / `path`+`bytes` / `accepted` / `operationId`），
      其余结果留给 L1。memory 成功卡把 render 句作为回执并清空 body（不重复显示），copyText
      保留原句；每个工具至少一条正常 + 一条形状不符断言，断言 603 → **732**。
    - 2026-11-08 名册改走 item metadata（+12 条，732 → **744**）：`server/timeline.ts` 在团队
      工具行的 `metadata.teamRoster`（`name→description`，来自 `spawn_teammate` / `list_agents`
      事件与 replay 合并）携带 **per-session** 快照；客户端 `rosterFromMetadata` / `labelFor`
      无跨 item 状态，两个不同名册的 item 同 target 各出各的中文、无名册回落 target、空 target
      不空白；重开会话只有 item 自带名册（无 spawn/list 行）仍显示中文。真实端到端
      `plugin-check` 40/40 通过（含 replay）。
    - 2026-11-10 `job_output` 行取后台任务自己的标题（实跑 **818** 条全绿；返工 2 后口径）：
      桥用 **callId 精确 join**（`job/registered` 的 `toolCall.callId` ↔ `tools/execute` 的
      `exec.callId`）得到 `job_id -> description`，行头变成「读取任务输出 · 查看构建是否已开跑」，
      `job_id` 退到卡片第一条事实（label 取 `toolCards.labels.id`）；同一命令跑两次的两个 job
      各取各自的描述（不以命令文本反查）；`wait` / `timeout_ms` 换成中文字段名
      （`labels.wait` / `labels.timeoutMs`）。
      **四种调用形态都不再出现 `job_id: ` 这个 wire 键名**：running（结果还没到，head 已是标题
      或裸 id、参数中文、`receipt` 空、不覆盖 L1 的 body/copyText）、canceled（同上）、
      failed（head 裸 id 或标题、body 用 DSH 的 `item.error` 原文、`receipt` 恒空）、
      completed（有/无 `[status: …]` 都出卡），以及重放帧（同进程/refresh 后表还在时带标题；
      新进程没有捕获表时 head 仍是**裸 id**）。这一条只覆盖 `job_output`；其它工具的失败行
      仍可能印自己的 wire 键（不在本次范围）。无标题/无 knob/无回执的空卡仍按 L1 规则丢弃
      （不挂空卡：head 与错误文本照常显示）。同时 `timeline-check` +2 条（实跑 **254**：
      `data.jobTitle` 透传到 `metadata.jobTitle`、能过 `ProviderEventSchema.parse`、无标题时
      不出现该键）、`locale-check` +2 条（实跑 **770**：`labels.wait` / `labels.timeoutMs`
      中英两列逐字）。
    - 2026-11-14 工具失败的本地化身份（实跑 **838**，+20）：`server/timeline.ts` 把
      `tool/result.error` 的 `name`/`code`/`reason` 三个既有字段透传到 `metadata`
      （空值不带键；**不是新协议字段**，桥未改）；客户端查表优先级 goal `refusals` → 团队句子
      → 新 `toolFailures` → 原文不变，未知码不发明文案。七个码逐个在上游核实：`APPROVAL_*`
      三连、`ABORTED`/`ABORTED_BEFORE_DISPATCH`（常量名是 `TOOL_ABORTED*`，**记录值是码**）、
      `TOOL_CONTEXT_UNAVAILABLE`（rc.3 新增）、`UNKNOWN_TOOL`。`errorName` 只在展开区
      （灰色 `code（name）`），`errorReason` 只在结果文本为空时兜底。**动了失败行的 metadata、
      `toolFailures` 表或 `tool-call.tsx` 的 hint 分支必跑。**
    - 子代理轻量展开卡与状态摘要 chip（+61，总计 **988** 条）：`client/tool-call-data.ts`
      新增始终存在的 `subagent` / `subagentChips` 字段（缺省为 `null`，与 `index.client.tsx`
      `dsh-tool` Zod schema 键 1:1 对齐），保留 `subagent`（`icon: "Bot"`、`kind: "generic"`）与
      `subagent_fork`（`icon: "GitFork"`、标签「派生子智能体分支」）；覆盖 `resolveSubagentCardMetadata`
      与 `parseSubagentStatusChips` 数据映射、`client/tool-call.tsx` 分发接线（`<SubagentCard>`
      位于 `<RowEntrance>` 内、`list_agents`/`archive_subagents` 行尾内联 `<SubagentStatusChips>`，
      且不引入额外色值或 `color=`/`tintColor=` prop），以及 `client/subagent-card.tsx` 编译后真实运行期
      断言（仅展示观测事实、启动回执不作报告、原地展开任务与报告、复制与双语状态 chip）。**动了
      `client/subagent-card.tsx`、`client/tool-call-data.ts` / `client/tool-call.tsx` 的子代理分支、
      或 `index.client.tsx` 的 `dsh-tool` schema 必跑。**
- `paseo-plugin/test/thinking-marquee.test.cjs` 和 `paseo-plugin/test/row-entrance-expand.test.cjs`
  覆盖原生跑马灯、展开正文和面板淡入。用 `node --test paseo-plugin/test/{thinking-marquee,row-entrance-expand,translate}.test.cjs`
  跑离线回归。24 个高亮切片共享文字元素，只有底层测宽。累计长度按 UTF-16 计算，分块仍按码点。
  增量清洗从前一帧末尾向前跳过空白、Markdown 标记和省略号，保留最后一个稳定字符一同清洗，
  以延续中文标点和行首语义。改写前缀时整串重算。修改清洗规则时同步检查边界和逐次追加的全量对照。
  同一行短暂落定、译文暂缺或展开时停动画，仍持有当前行时保留滚动位置，续写不能从头播放。
  折叠滚动预览只合并同一条思考里去掉首尾空白后完全相同、至少 24 个码点的行。流式尾部若与旧长行
  前缀相同，等到分歧或结束再显示。短行、不同数字、切换会话、展开正文与原始时间线分别验证。
  展开墨迹帧只更新正文，收起后取消待执行帧，重开时已有文字立即显示。思考、工具、子代理共用的
  淡入容器在正文更新时复用样式，保持每次展开只启动一次动画。模拟不覆盖真机合成与耗电。
- 思考自动翻译的范围由 `thinking-marquee.test.cjs` 覆盖：24 小时内的已完成思考即使首次挂载就是
  `complete`，也先查守护进程缓存，未命中再发上游。1500 字以内翻全文，更长的只翻折叠预览；
  折叠行不显示「正在加载译文…」占位，译文返回后静默替换（展开区保留加载占位，近期行等待预算 6 秒后回退原文）。
  若活跃回合实时单帧到达整块思考（如 Claude），`InlineThinking` 与工具行对齐走 `RowEntrance` 柔和淡入 +
  `useInkStreamReveal` 晚到副标题墨水渐显（等待译文期间折叠首行留空最多 2.2 秒，到达或失败即释放，重挂载不再留空）；
  工具行防闪英文留空后晚到的中文副标题也复用同一套 `useInkStreamReveal` 续播机制（由 `row-entrance-expand.test.cjs` 覆盖，展开再收起不重播）。
  若行以 `phase="complete"` 挂载后继续分块增长，传给翻译 hook 的 `effectivePhase` 切回流式增量模式，
  已闭合译句立即驱动跑马灯。更早或没有时间戳的行只查缓存。窗口按首次挂载锁定。
- Claude 与外部 shell 命令防闪英文由 `claude-command-summary-anti-flash.test.cjs` 覆盖（`offline-checks.cjs`
  自动纳入）：中文界面下，规则中文摘要不被未译好的英文 `description` 覆盖；复合命令在首轮
  `claude.tool_summaries` 与快模型翻译期间留空副标题，2.2 秒超时或失败后回退裸命令；Web 的
  `localStorage` 首帧同步命中；英文界面和无翻译器时不占位。
- 四端运行时报错中文化由 `paseo-plugin/test/error-translate-rules.test.cjs` 与
  `error-translate-integration.test.cjs` 覆盖（自动纳入 `offline-checks.cjs`）：AGY/Claude/Codex/DSH/MCP
  规则矩阵、前缀与 JSON envelope 解包、脱敏与 `<PATH_N>` 占位符往返、堆栈尾分离与换行拼接、同模板并发
  请求隔离、服务端私有缓存 `0o600` 与 fail-closed 校验、客户端 `error.translate` Hook 的本地同步/远程
  兜底/2.2 秒防闪/失败冷却/en 零请求，以及 `assistant_message`/`error`/`notification` 分类。
  回归还固定了几条边界：POSIX 原因词只在原因结尾匹配；「Exit code 1 usually…」这类句子式回复
  不拦截；堆栈帧之外超过 300 字或 3 行的命令输出原样保留、不送模型；客户端保留超长部分与堆栈尾；
  已回退原文的行不得再显示占位（含别的行完成翻译、失败冷却过期）。带自由英文尾部的规则不得标
  `complete`，否则模型兜底不会触发。脱敏须对长输入保持线性，并放过算法名、编码名与文件路径。
  团队工具的拒绝句只走 `client/locale.ts` 的团队表，通用规则不重复。
  **动了 `shared/error-translate.ts`、`shared/translate.ts` 的 `error.translate`、`server/translate.ts` 的
  `translateError`、`client/error-translate.ts`、`client/error-notice.tsx` 或 `index.client.tsx` 的错误
  转换器/渲染器必跑；`error-notice` 也登记在 `timeline-kind-check.cjs`，通知转换器与 NoteLine 的源码
  断言在 `rewind-notice-check.cjs` / `jobs-stop-ui-check.cjs`。**
- 手机端节能回归可运行 `node --test paseo-plugin/test/{app-active,agent-visibility,assistant-stream,thinking-marquee,translate}.test.cjs`。
  已完成的历史思考行首次挂载不启动落定计时器，续写仍能开始滚动。原生接力和移出窗口的计时器
  在截止毫秒相同时复用，切换行、暂停、卸载都应取消。后台新增的翻译工作延至前台按最新内容处理，
  已发出的请求仍可写入缓存。长摘要的渐显只扫描可见前缀，最终显示交回完整原文。
  **动了 `client/agent-visibility.ts`、`client/visibility-gate.ts` 或轮询桥/时间线可见性门控必跑 `paseo-plugin/test/agent-visibility.test.cjs`、`assistant-stream.test.cjs`、`thinking-marquee.test.cjs` 与 `timeline-kind-check.cjs`。**
  原生回复只复用完全透明且已完整预排版的段落，光标进入、尾波续写、主题或测量条件改变时重新绘制。
  验证动画截图时需统一输入、布局回调和帧时间；计时器注册次数与真机唤醒次数应分开报告。
- 手机端折叠思考行限帧用 `node --test paseo-plugin/test/{shared-native-clock,app-active,thinking-marquee,row-entrance-expand}.test.cjs`
  验证。`client/native-frames.ts` 复用 `advanceFrameBudget`，再按滚动一秒最多 60 次限制动画更新。
  跑马灯、扫光、状态图标、入场和行头墨迹共用一个帧请求，低刷新率按实际经过时间推进，卡顿后不补帧。
  计时从 JS 驱动，原生 `Animated.Value` 构造时启用 `useNativeDriver`，复用原生插值和变换节点。
  原生 `Animated.timing` 没有单独的最高帧率参数，iOS 还能对预计算的 60 Hz 采样插值。
  这里限制插件动画写入，不控制宿主显示链路或系统刷新率。高刷屏仍可发出更多帧回调，实际电耗需在真机测量。
  回归覆盖 24 至 240 Hz、刷新率切换、暂停续播、延迟起步和最后一个消费者离开时的清理。
  折叠思考行只有在已移出文字的宽度和实际送出的滚动位置都超过行宽加左侧渐变宽度时，
  才将裁剪位移固定为 0、左右遮罩透明度固定为 1。文字轨道仍跟随原来的动画值。
  测试需覆盖宽度增加后恢复插值、重新收窄、文字改写和切换行时丢弃旧动画值，保留 25 份文字与原有渐变。
- `harness/thinking-check.cjs` — 思考行折叠预览、右侧思考时长与计时生命周期：结束后取**第一行**、
  运行中取最后一个首行已终结的段落（都是 DSH 的行为，逐字移植在 `client/thinking-text.ts`），
  折叠行在流式中的宽度接线（行测自己的宽度、标签与右侧时长盒各自测宽、行宽由行宽扣减图标/标签/时长
  得出，`useRevealedText` 不许再接管文本节奏）；`formatThinkingDuration` 边界（`<100ms`/非有限值为空、
  `59950ms` 进位为 `1m 0s`、整秒边界单调）；以及 `InlineThinking` 真实组件计时与揭示生命周期（历史已完成行
  不启计时器不显徽章、流式 0.1s 递增且展开后仍可见、300ms settle 防抖窗口 `+299ms/+1ms` 精确夹逼且不计入时长、
  settle 后恢复流式重锚续计（不计暂停空档）、同毫秒前缀撞键隔离（已落定记录遇已完成挂载须文本全等、恢复流式仍允许单向续计）、
  虚拟列表重挂保留与原位切键不泄漏且 cleanup 不污染旧键文本、宿主合并刷新 `timestamp` 无缝续计并迁移键、
  终态 `phase="complete"` 立即向 `useInkStreamReveal` 传 `liveHint=false` 全显而图标/扫光/时长仍守 300ms 防抖、
  已提交行刷新 `timestamp` 向 `noteRender` 传 `firstPaint=false`、时钟回拨单调、`MAX_DURATION_RECORDS=500`
  上限淘汰），以及展开区 `<ScrollView>` 默认滚底与智能跟随更新（点开即停在最底部、流式增长自动追底且容忍增长滞后
  `onScroll`、iOS `endDrag → momentumBegin → momentumEnd` 与无参 `endDrag` 延迟补发不抢滚、拖动中内容增高不掉粘、
  iOS 底部回弹遇并发内容增长保持粘底、用户上翻/拖离底部暂停跟随且不因时间戳推进回弹、滚回底部或收起重开后恢复跟底）。**它不断言行标题**：标题恒为 `思考` 是 `client/locale.ts` 标签表里的一个键，
  由 `harness/locale-check.cjs` 的整表遍历覆盖——改坏了标题，这个脚本不会红。
  **动了思考行显示或思考时长必跑。** 运行步骤现在需要同时编译 `client/inline-thinking.tsx`
  （`--jsx react-jsx --noCheck`），见文件头。
- `harness/subagent-check.cjs` 里另有归档用例：假桥的 replay 列表带一条 `archived: true` 的
  子会话，断言它**不被重放播报**（归档重启后必须仍然成立）；还断言归档往返本身——有打开的
  会话时代为转发、**没有**打开的会话时经一次性 probe 仍能往返、以及 registry 拒绝的 id 必须
  `request.failed`。**动了 `dsh-bridge/`、`replaySubagents()` 或 provider 的归档分支必跑。**
  但假桥证明不了"真实 profile 里到底有没有 `workspaceRegistry`"：改过桥的 bundle patch 或
  桥入口后，一定要在真 `dsh --profile paseo` 上跑一次 `harness/archive-registry-check.mjs`
  ——它把 `paseo/archive` 作为**第一帧**发（不发 `initialize`，和插件的一次性 probe 同形状），
  断言请求到达了真 registry。`@deepseek-ai/dsh-workspace` 只在 web bundle 里，缺了就是
  "composes no workspace registry"；桥入口漏等 profile 装载时则是**不发 initialize 就必现**。
- `harness/archived-lineage-check.mjs` — 纯模块离线检查（无需 profile/daemon）：桥里的
  `dsh-bridge/lib/archived-lineage.js` 必须逐字等价于 DSH 的 `underArchivedSession`——自身
  或任一 `origin:"subagent"` 祖先在 `archivedSessionIds` 即算已归档，fork 不继承、环路要终止。
  **动了这个模块、`listSessions` 的归档过滤或 `paseo/subagents` 的 `archived` 判定必跑。**
- `harness/image-host-path-check.mjs` — 纯模块离线检查（无需 profile/daemon）：桥里的
  `dsh-bridge/lib/image-host-path.js` 给 `tool/result` 的每个图片块**追加** `hostPath`，原有
  字段一个不动；attachments 缺失、`imageHostPath` 抛错（无效 ref 抛 `AttachmentError`）、
  返回非字符串、或事件不是 `tool/result` → **原样返回**。`historyEvents` 把同一规则用在
  `history()` 的重放投影上（`{type, seq?, time?, data}`）。还精确断言 `REPLAYED_EVENT_TYPES`
  就是插件会读回的类型集合（含 `assistant/attempt`、`llm/retry-started`、`model/selection` 与
  `subagent/catalog` 等）；并覆盖 `assistant/attempt` 与 `assistant/message` 投影在裁掉大体积 `stream`
  前提取末次 `usage` 与 `firstTokenTime`（不改写原对象、含大体积重试流压测以控制响应体积），以及
  `assistantUsage(event)` 辅助提取。**动了这个模块、桥的三处注入点、
  `history()` 的事件投影或那份重放白名单必跑**（白名单变了要同步 `timeline-check` 的重放断言）。
- `harness/sweep-check.cjs` — 原生扫光的几何：mask 曲线的停点、阶梯 alpha 的对称性与平铺、
  1.5s/0.3s/2-3 行程、`steps(48)`。**动了 `client/sweep-*.ts` 必跑。** iOS 上跑不了，这些
  数字就是"与 DSH 一致"的唯一凭据。
- `harness/style-check.cjs` — `client/tokens.ts` 的共享样式常量表与无框紧凑展开块守卫：断言间距、字号、
  折行上限、底纹与颜色语义 token，新增无框展开块 token（`FRAMELESS_PADDING_LEFT`/`FRAMELESS_BORDER_WIDTH`/
  `FRAMELESS_GAP`、`framelessBlockStyle`、`framelessHeadStyle`、`expandedScrollStyle`），以及
  `client/tool-call.tsx` 与 `client/team-card.tsx` 的源码守卫（使用 `framelessBlockStyle`/
  `framelessHeadStyle`、不再引用 `cardStyle`/`cardHeadStyle`、diff wash 读 `colors.surface0`、零硬编码
  hex/rgb/hsl 色值）。**动了 `client/tokens.ts`、无框展开布局或行样式必跑**（已登记在 `offline-checks.cjs`
  的 `compiledChecks`，纳入 portable CI）。
- `harness/code-highlight-check.cjs` — 语义着色代码高亮器（`client/code-highlight.ts` +
  `client/highlighted-code.tsx`）：断言 Palette 1 在 TS/JS/Python/Rust/SQL/JSON/Shell/CJK 及边界用例下
  无损分词（拼回逐字等于原文）、相邻同类 token 合并、`json`/`shell`/`code`/`plain` 模式与跨行块注释分类、
  超长行（>400 字符）与超长片段（>24000 字符）安全降级、`TokenColors` 语义映射零硬编码色值且无 React/RN
  依赖，以及 `highlighted-code.tsx` 静态接线守卫。运行：`node harness/code-highlight-check.cjs`
  （自动构建到临时目录并清理）或在编译目录内运行（已登记在 `offline-checks.cjs` 的 `compiledChecks`，
  纳入 portable CI）。**动了 `client/code-highlight.ts` 或 `client/highlighted-code.tsx` 必跑。**
- `harness/row-status-icon-check.cjs` — 时间线行首状态图标（Plan A：`client/row-status-icon-data.ts`、
  `client/row-status-icon.tsx`、`client/status-ring.tsx`）：断言纯状态映射（`resolveRowIconStatus`、
  `resolveThinkingIconStatus`）、角标弹出条件（`shouldPopRowBadge`，仅 `running → completed/failed`）与
  14/16px 几何尺度；校验 48×48 8-bit RGBA PNG 角标资产（`CHECK_BADGE_ICON`、`ERROR_BADGE_ICON`）；
  真实执行编译后的组件（Web 端绑定带 `animate()`/`cancel()` 间谍的模拟 DOM ref，断言 `running` 调用
  `element.animate()`、退出 `running` 及 `running` 中卸载均调用 `cancel()`，以及 keyframes 样式表与
  `prefers-reduced-motion`；Native 端 `Animated` 启停清理；最小 RN 桩不抛错）；并核对 `client/tool-call.tsx`
  与 `client/inline-thinking.tsx` 的 `<RowStatusIcon>` 源码接线。运行：在编译目录内执行
  `node row-status-icon-check.cjs`（已登记在 `offline-checks.cjs` 的 `compiledChecks`，纳入 portable CI）。
  **动了 `client/row-status-icon*.ts(x)`、`client/status-ring.tsx` 或工具/思考行状态图标接线必跑。**
- `harness/locale-check.cjs` — 客户端显示 locale 的纯函数解析链（`DSH_PASEO_LANG` 与
  `LANG`/`LC_ALL` 的优先级）和标签表覆盖：每个工具名在**两种语言**下都要有值，英文列是
  中文列的复制也要抓出来。goal 表另有几条：`GoalText.statuses` 必须恰好覆盖
  `shared/goal.ts` 声明的四个 phase 外加 `disarmed`（`active + disarmed` 的 facts 词「未在续跑」/
  「Not continuing」；DSH 以后加 phase 时不能落到原始英文），`disarmedHint` 是文案 B 逐字
  （「重开会话后自动续跑会停止，点「继续」恢复」/「Auto-continue stops when the session is reopened.
  Press Resume to continue.」），提示里点名的按钮与 ▶ 按钮同名（「继续目标」/「Resume goal」），
  编辑页 `goal.editor` 表键齐全、键名（Esc/Enter/Shift Enter）两语一致、其余词中英不互抄，且 goal 的
  label/按钮/提示文案中英两列都不得为空或互为复制；完成态四键（`complete`「目标已完成」、`completeHint` 指向收尾消息、
  `completeClearHint`「清除后 /goal 将查不到这个目标，无法撤销」且不同于 active 的确认句、`rowLabel` 状态在前）；**控制错误中文表**（DSH/插件拒绝句逐句译文、英文原样、显示保留原文；未知句与未知变量不翻；
  读本机 `dsh-command-goal/lib/index.js` 的错误字面量逐条确认都有中文，找不到时打印 NOTE，`DSH_COMMAND_GOAL` 可覆盖路径）（实跑 762 条，含团队段与 2026-11-07 的 17 工具标签/图标段，见文末「团队（team）链」）。2026-11-14 工具失败码表再 +13（实跑 **793**）：两语言 `toolFailures` 键一致、7 个上游码都有值、叶子非空、**键是记录值 `ABORTED*` 而不是常量名 `TOOL_ABORTED*`**、拒绝句不得写成故障。**动了 `client/locale.ts`、标签表或
  `shared/goal.ts` 的 phase 枚举必跑。**
- `harness/jobs-poll-check.cjs` — jobs pill 的**数据层**（假订阅宿主 + 假目录页，不
  import React/host）：可见性（**只由 jobs 数据决定**：有 live 显示并计数、无 live 隐藏；读失败的
  `available:false` 不单独造 pill——0 live 隐藏、携带 live 行仍显示且计数，图标只在「不可读且
  0 live」用基线静态 mark；FIELD-NOTES #97）、`orderJobs`/`splitJobs`、popover 的失败注记源码钉、
  错误码契约（`jobsSnapshot.event`）、首屏 `pageInfo` 分页与过期页丢弃、**每 agent 一条订阅**
  （注册开、更新不开第二条、移除释放、释放后推送不再发布）、**发布去重**（答案签名
  `available`/`error`/`code`/`jobs` 未变不 publish、首答与 `drop` 后重注册必发布、任一真实变化
  仍发布）、**失败态日志**（每 agent 每转移一条、重复失败与换文案不重复、恢复一条、终态与
  权限拒绝不补日志）、**结算单调化**（`settleDownJobs` 纯函数 + path A「失败不造 pill」/
  path B「结算后不复活」）、终态码摘 pill 并释放、host 主动关流（一行日志 + 发布失败态 + 下一个
  snapshot 重订阅）、权限拒绝按 `unauthorized` 移除且后续 upsert 重注册、投影抛错只丢该答案。
  2026-11-11（0.16 订阅改造）：轮询节拍/退避/抖动与 `poll-sequence` 的过期答案断言**随计时器搬到
  `harness/pill-feed-check.cjs`/删除**，控制器改为 `client/agent-subscriptions` 的订阅模型；
  `client/seen-*` 的写入类断言不在此文件。**动了 `client/jobs-pill.tsx` /
  `client/jobs-polling.ts` / `client/agent-subscriptions.ts` / `client/locale.ts` 的 jobs 表 /
  `shared/jobs.ts` / `server/pill-feed.ts` 必跑；`jobs-poll.tsconfig.json` 是它的编译配置。**
  **2026-11-11 合并 jobstop**：`jobSchema.canStop` 变成必填（读侧也一样），本检查加两条契约断言——
  没有 `canStop` 的 job 行必须**解析失败**（不许默认 false 把可停的 job 画成不可停），带字段才通过；
  计数 187 → 189（历史记录）。2026-11-16 补充已结束订阅在重连分页期间收到 live upsert 后的
  恢复：后页仍可重开订阅，但不能覆盖实时 metadata、重建已有 pill，或复活已移除/不合资格的 agent。
- `harness/pill-feed-check.cjs` — **服务端的共享读器**（`server/pill-feed.ts`，**67 条**；假时钟 +
  假 read + 假订阅者，纯离线）：首帧快照立即推送、**两个订阅者共一次 read**（第二个窗口只多一次
  推送）、答案不变不推、`available:false` 作为答案推送且 read 空转不重来、read 抛错走退避
  （4→8→16→30 s，恢复归零）并**不伪造答案**、终态码推一次后停表（迟到的订阅者拿到该终态、全部
  释放后新订阅重新读）、`refresh`（`goal.control` 成功后立即重读；在飞时只记一次后续读）、在飞
  read 期间 abort 不再排 timer、推送抛错的订阅者被摘掉而其余继续、`dispose` 清表。
  **动了 `server/pill-feed.ts`、`index.server.ts` 的 feed 接线或三个 `*-snapshot` 契约必跑；
  `pill-feed.tsconfig.json` 是它的编译配置。先红后绿证据：`/tmp/paseo-dsh-orch/push-evidence/`
  的 mutation1/mutation2 日志（去掉变化才推送 → 2 红；无订阅者不停表 → 2 红）。**

- `harness/jobs-timeout-check.cjs` — `DshProcess.jobs()` 的连续超时策略（真实 `DshProcess` + 自生成
  假 `dsh` 子进程，真 stdio JSON-RPC，不 stub 方法；**13 条**）：连续前 8 次超时→安静返回
  **上次可读列表**（无历史时为空）且 0 日志；第 9 次→terminal `bridge_too_old` + 单次 latched 日志；
  第 10 次不再重复日志；成功应答、`available:false`（registry_missing）应答、unknown-method 应答
  都清零计数（此后两次超时仍被容忍）。2026-11-10 新增 4 条（review P2-3）：成功带 job→超时返回
  同一 job；`available:false` 不覆盖缓存（其后超时仍带该 job）；`detachSession` 后超时为 `[]`
  且 0 日志。**取舍**：容忍窗口内已结算的 job 最多再挂 ~148s（8×15s 读 + 7×4s 轮询）。运行：
  从仓库根 `node -e "require('./harness/plugin-build.cjs').buildPlugin({dir:'.dbg',quiet:false})"`
  （`buildPlugin` 会复制 `server/*.mjs` 运行时资产并写好 CJS `package.json`）；
  `cp harness/jobs-timeout-check.cjs paseo-plugin/.dbg/`；`cd paseo-plugin/.dbg && node
  jobs-timeout-check.cjs`。**动了 `dsh-process.ts` 的 `jobs()` / `JOBS_TIMEOUT_TOLERANCE` /
  `#consecutiveJobsTimeouts` 必跑。**
- `harness/jobs-stop-check.mjs` — **终止后台 job 的整条离线链**（2026-11-11，**45 条**；假
  registry + 假 `dsh` 子进程，不耗 token）。前半驱动**真实 `PaseoHarnessServer`** + 假
  `ctx.jobs`：`canStop` 只对 `running` 为真（`stopping` 与全部终态为假，且必须是显式布尔）、
  停止成功回 `{stopped:true, outcome:"requested"}` 且投影为 `stopping`、`kill()` 收到的 caller
  是本会话、**已结束→`job_finished`、停止中→`job_not_stoppable`、未知/他人 job→两者同为
  `job_not_found`（不泄露归属）、未打开会话→`session_missing`（且不 materialize 会话、不读
  registry）、无 registry / registry 抛错→`registry_missing`、producer cancel 抛错→
  `cancel_failed` 且 job 仍 `running`、**list 与 kill 之间已结算（DSH 回 `already-finished`）→
  仍回 `job_finished` 并带结算后的行、只调一次 kill**、缺参数→抛 `TypeError`**；后半驱动编译后的插件：`jobs.stop`
  契约名/入参/`canStop` 必填、桥的每个错误码都在 `JOB_STOP_ERROR_CODES` 里、`DshProcess.stopJob`
  逐形状映射（成功/`job_finished`/未知码降级为 `rpc_failed`/`stopped` 非布尔拒绝/无 job 的成功/
  unknown-method→`bridge_too_old`/超时→`rpc_failed`/空对象→`rpc_failed`，并钉住实际发出的
  帧是 `paseo/jobs/stop {sessionId, jobId}` 且无多余字段）、`stopAgentJob` 无打开会话→
  `session_missing`。运行：先编译插件到 `.dbg`（见 `jobs-timeout-check` 的同一段命令），
  `echo '{"type":"commonjs"}' > .dbg/package.json`，再从仓库根 `node harness/jobs-stop-check.mjs`
  （默认读 `paseo-plugin/.dbg`，`PLUGIN_DBG_DIR` 可覆盖）。**动了 `dsh-bridge/lib/server.js` 的
  `jobProjection`/`jobsStop` 与 `paseo/jobs` 投影、`dsh-process.ts` 的 `stopJob`/`JobStopResult`
  归一、`session.ts` 的 `stopJob`、`provider.ts` 的 `stopAgentJob`、`index.server.ts` 的
  `jobs.stop` 注册、`shared/jobs.ts` 的 `canStop`/`JOB_STOP_ERROR_CODES`/`jobsStop` 必跑。**
  **不进 CI**：Part A 用与 `goal-bridge-check.mjs` 相同的 shim 从本机 DSH 安装解析
  `@deepseek-ai/*`，GitHub runner 上没有 DSH，加载桥就失败并 exit 2（2026-11-11 实测：
  `DSH_PACKAGES_DIR=/nonexistent/dsh/packages` → exit 2 且点名 `@deepseek-ai/dsh-brand`）。
  按 CI 的 `.dbg` 编译步骤在本地跑是 **45/45** 全绿，产物够用——缺的只是 DSH 安装。
- `harness/jobs-stop-live.mjs` — **真机终止**（2026-11-11，**14 条**，**耗 1 个模型回合**）：
  真 `dsh --profile paseo`，prompt 让模型用 `run_in_background: true` 起 `sleep 517`，等
  `paseo/jobs` 出现 `running`（且 `canStop:true`）后发 `paseo/jobs/stop`，断言回 `requested`、
  立即投影 `stopping`、随后结算为 `killed`（`detail: signal: SIGTERM`）、`pgrep '^sleep 517$'`
  不再有进程、二次停止回 `job_finished`、未知 id 回 `job_not_found`、未打开会话回
  `session_missing`。**只停本脚本自己起的 job**（session id 每次新造）。运行：
  `env -u DSH_HOME node harness/jobs-stop-live.mjs`（一次性克隆 `~/.dsh`，live 只读）。两处
  必要的自举：① 克隆里 `- id: webserver` 的固定端口改成 `0`（live profile 为书签固定了 GUI
  端口，第二个进程会 `EADDRINUSE`；`port: 0` 是 profile 自己的并发设置）；② 用
  `ensurePaseoProfile()` 把**本构建**的内嵌桥装进克隆（live 克隆里是旧桥，首次实测就因此报
  `unknown paseo bridge method: paseo/jobs/stop`）。**因此跑它之前先
  `node paseo-plugin/scripts/generate-bridge-assets.mjs` 并编译 `.dbg`；改了桥的 `kill` 链必跑。**
  **不进 CI**（真 dsh + 一个模型回合），并且**受 HP-05 隔离清单约束**：`harness-gates-check.mjs`
  的 `isolatedScripts` 断言它确实调用 `prepareDshHome(`——这批脚本里唯一「耗 token 且必须隔离
  home」的新增项，漏登记就会在 live profile 上跑。
- `harness/jobs-stop-ui-check.cjs` — **行内停止按钮的行为与接线**（2026-11-11，**105 条**；纯离线，
  假对象 + 真 locale 表）：设计稿的几何常量（28×28、圆角 6、图标 14、hitSlop 8→44×44、5 s 窗口）；
  `canStop` 才可停（stopping/终态/缺字段都不可停）；pending 期间重复点击返同一状态（不发第二次请求）；
  **每行独立**（两行可同时 pending，回答/超时互不影响）；拒绝分级（`job_finished`/`job_not_stoppable`/
  `job_not_found`/`session_missing` 是**中性提示**，`bridge_too_old`/`registry_missing`/`rpc_failed`/
  `cancel_failed`/无码抛错保留运行时原句且 tone=error）；成功后**保持 pending 直到推送**（本地不伪造
  已停止）；推送落地（离开可停集即清态、refusal 提示被下一次推送清掉、timeout 提示在仍可停时保留）；
  5 s 超时（仍可停→恢复按钮 + 「已发送但仍在运行」，推送已推进→丢弃、不产生迟到提示）；
  a11y 名（中英模板 + `$` 不解释）；`jobs.stop` 契约（名字、成功/拒绝形状、未知码与空 id 拒绝）；源码钉
  （popover 拿到 client、`client.rpc(jobsStop, …)`、按钮只挂 `jobStoppable` 行、`disabled={pending}`、
  `ActivityIndicator`、`Icon name="Square"`、`hitSlop` 常量、`rowActiveFill` + `statusDanger`、
  `NoteLine tone/numberOfLines`、停止路径不写 store、无字面色值、中英文案齐全且不互抄）。
  **跑法**：`npx tsc -p ../harness/jobs-stop-ui.tsconfig.json` + `.dbg-stop-ui` 后 `node
  jobs-stop-ui-check.cjs`。**动了 `client/jobs-pill.tsx`（停止按钮/popover）、
  `client/jobs-polling.ts`（`jobStop*`/`JOB_STOP_*`）、`client/locale.ts` 的 jobs 停止文案或
  `shared/jobs.ts` 的 `jobsStop` 必跑。先红后绿证据见 `/tmp/paseo-dsh-orch/jobstop-ui-evidence/`
  的 mutation-1/2/3 日志。**
  **进 CI**（2026-11-11：`sync-upstream.yml` 的 sync 门，以及冲突 PR body 的步骤清单，两处
  同一段命令）：它只需要 `typescript` 与 `paseo-plugin/node_modules/@getpaseo/plugin`
  （tsconfig 的 `paths` 映射，`npm ci` 已装），不需要 DSH 安装、profile、daemon 或 token；
  runner 上实跑 **105/105**。
- `harness/jobs-popover-check.cjs` — jobs popover 的几何、状态标记、JSX 接线与宿主主题数据（**224 条**；离线半 154 条 + 宿主题半 70 条；2026-11-05：pill 文字经 `jobsPillCopy`、源码不再出现 `liveLabel`；触发图标钉从 `JobsSpinner`/`ListChecks` 改为 `JobsPillIcon`（`SquareTerminal` + 角标环）/`SquareTerminal`；2026-11-08：删除跨 pill 协调器后源码钉改为「`presentation = jobsPillPresentation(next)` 后 `visible = presentation.visible`（无 gate），`update` 发送该 `visible`」+ 源码无 deference 引用；宿主题半在当前 Paseo checkout（含上游 #8748 的 `@/styles/density`）上会因 check 的 vm stub 未覆盖该依赖而失败——HEAD 版同样失败，旧行为是未捕获抛错 exit 1；2026-11-08 起该失败被 catch 成 INCOMPLETE（exit 2，与 `HOST_APP` 未设同语义）；用引入前的宿主快照（`fcbfb4f0d^`）实测全绿 224/224，属既有漂移，与本轮改动无关）；2026-11-10 实测：离线半 **154/154**（exit 2，未设 `HOST_APP`）；设 `HOST_APP=~/apps/paseo` 时 **161/161** 但宿主半仍 INCOMPLETE（同一 `@/styles/density` 漂移，与本轮改动无关）；
  `HOST_APP` 指 Paseo checkout，没有就会跑完但 exit 2。**同上触发条件必跑（需 `HOST_APP`），
  跑法见文件头注释。** 2026-11-11 实测：离线半 **163/163**（`HOST_APP=~/apps/paseo`，exit 2，宿主半仍是同一 `@/styles/density` 漂移）；源码钉改为「订阅 + 共享控制器」四项（`client.subscribe(jobsSnapshot…)`、`createAgentSubscriptions<readonly Job[], JobsAnswer>`、无 `setInterval`、pill 内无数据 `setTimeout`）。
  **2026-11-11（停止按钮）**：结构钉按新设计更新——pressable 从 1 个变 2 个（披露头 + 行尾停止按钮），
  且**按契约而不是按位置**选取（披露头 = 带 `accessibilityState.expanded` 的那个，停止按钮 = 名字带
  `jobStopA11yLabel`/`jobRowTitle` 的那个）；host icon 同样从 1 个变 2 个（`ChevronRight` + 停止用的
  `Square`，按 `name` 选取）；`JobRow` 仍断言「行本身无 `onPress`」，停止按钮是它的**子元素**；
  `NoteLine` 调用点 4→5（新增行内停止提示）；定时器钉子改为「无 `setInterval` + 恰一处 `setTimeout`
  且由 `JOB_STOP_TIMEOUT_MS` 驱动、答复/卸载都清」。实测 **174/174**（exit 2，同一宿主漂移）。
- `harness/replay-turn-check.cjs` — 重放历史的回合标识：`replayHistory()` 必须把 DSH 日志里的
  `turn/start`…`turn/end` 括号翻译成成对的 `session.turn`（started 在前、行在中间、终态在后），
  否则 Paseo 的 `currentTurnId` 在重放期间恒为 null，重开出来的每一行都没有 `turnId`，
  客户端退回「每条 user_message 起一个回合」，被拆块的提问就永远折不起来。断言：两个回合
  各被 started…终态闭合、4 条行全部落在区间内、两回合 turnId 不同、同一回合的 user 与
  assistant 行归属同一个 turnId、turnId 稳定派生自 DSH 回合号（重开可复现）。用假桥驱动
  编译后的真实 `DshSession.replayHistory()`，并逐字复刻 Paseo 的 `translateTurn`/
  `translateTimeline` 规则，所以断言打在协议层而不是界面。**动了 `server/session.ts` 的
  重放路径或 `session.turn` 的发出时机必跑。**
- `harness/context-usage-check.cjs` — 用编译后的真实 `DshSession`、只替换进程传输，断言
  上下文占用的上报边界（打开会话上报已用量与容量、回合内合并更新、压缩后下降、未知容量
  清除旧值、无效计数拒绝、切模型时迟到的旧响应不能覆盖、关闭后不再发）。参数是编译输出
  目录：`node harness/context-usage-check.cjs <dir>`。**动了 `server/dsh-process.ts` 的用量
  读取或 `DshSession` 的用量上报必跑。**
- `harness/menu-translate-check.mjs` — `/` 菜单说明的自动翻译（纯离线，进 CI）：桥侧
  `dsh-bridge/lib/menu-translate.js` 的参数校验、模型答复解析（只认整段 JSON 对象，可带一层
  代码围栏；多余键、空行、超长行丢弃；**缺的名字保持缺，不回填原文**）、假 `llm` 上的
  `runTranslate`（选最低思考档、不给工具、非 `stop` 收尾响亮抛错）；插件侧
  `server/menu-translations.ts` 的优先级（用户文件 > 内置表 > 自动缓存 > 原文）、源文变了即失效、
  中文原文不送、失败/漏答不缓存且本进程不重试、英文环境不翻、坏用户文件记日志后忽略、40 条一批、
  并发打开不重复翻译、新实例读到磁盘缓存。**动了菜单翻译、`DshSession.loadCommands` 或
  `paseo/translate` 必跑**；真机效果（真实模型答复质量）不在它的范围里。
- `node --test paseo-plugin/test/catalog-cache.test.cjs` — 修改 catalog 指纹、共享进程回收或
  `settingsSet()` 成功回执时必跑。假 DSH 将开关写入临时 profile，检查会话中切换和创建面板
  首次提问写入两个方向。释放最后一个会话后，查询目录和重新打开会话都要复用同一 PID，
  目录按新指纹缓存。并发修改路由或凭据、写入冲突、回执字段不符、重复条目、损坏 YAML
  和外部直接写入都要保留旧进程的失效判定，有活跃会话时不得重启或写入错误缓存。
  `offline-checks.cjs` 自动发现此文件。原理和真机复测见 FIELD-NOTES 第 119 条。
- `harness/catalog-cache-check.mjs` — catalog 缓存的**两层**（假 `dsh` + 一次性 `DSH_HOME`，
  **13/13**）：① 内存层是按 cwd 的小 LRU（不是单槽），多工作区 A→B→A 只向运行时发 **2 次**
  `paseo/catalog` 读（旧单槽实现 3 次），每个 cwd 命中各自条目；这些读现在由**同一个常驻
  child** 承接（连接上的预热 child；一个 profile 只有一个固定端口，miss 不再各起一个 probe）；② **磁盘层**（`server/catalog-cache.ts`）让 reload 后的**新进程**
  不再为读一次 catalog 另起一个 `dsh`：写入必须带非空 model 列表（空目录是异步物化竞态，
  FIELD-NOTES 第 58 条——写进去就永远是空模型菜单）、读取要重新核对指纹（`dsh --version` + profile
  组成文件的**内容哈希** + 凭据文件 stat；profile 文件被插件自己每次重写，mtime 指纹会把这条缓存
  正好废掉）、坏文件/超 24h 都按"没有缓存"处理；集成断言：**种一条合法缓存后，子进程回答 catalog
  且不再多一次运行时候读**；**截断/形状不对的条目**（有非空 models 但缺 `defaults.modes` 等 open 会读的
  字段）必须当未命中 → 回退运行时读且 open 仍成功（`isUsableDisplayCatalog`，不抛 `TypeError`）。
  （2026-11-15：这两条集成用例真的开**新的插件进程**，所以先 `close()` 本进程的连接——固定端口下
  一个 profile 只能有一个 child，否则后继进程会按设计**响亮拒绝**而不是悄悄再起一个，用例会成为
  假红。）
  凭据只 `stat`（size+mtime），不读内容。**动了 `server/catalog-cache.ts`（含预热取 route 用的
  `readAnyCatalogCache`，它只收 `home`/`fingerprint`——profile 作用域由指纹承担，那一条由
  `pool-prewarm-check.mjs` 覆盖）、`provider.ts` 的
  `loadCatalog`/`withProfileProbe`/`isUsableDisplayCatalog` 必跑；变异「只写不读」与「去掉形状校验」
  在旧断言集上分别红 9/10 与 10/12（2026-11-15 断言从 10 调到 13，变异按新断言集重跑时以实际红数
  为准）。**
- `harness/open-degrade-check.mjs` — open 期降级必须用户可见：`paseo/history` 抛错、preset
  被拒、plan 对账失败（plan 模式）都要发 `session.notice`/warning，而不是只写 stderr；
  子代理枚举失败也点名。**动了 `session.ts` 的 `replayHistory`/open 降级通知、`provider.ts`
  的 `openWarnings`/preset 校验，或 `fake-dsh-bridge.mjs` 的 `history-error`/`preset-reject`/
  `plan-error` 场景必跑。**
- `harness/agent-message-check.cjs` — `agent_message` 行（**106 条**）：`agentMessage` 字段取用、
  英文标签对齐官方 display model、畸形/缺失字段的降级（渲染成普通工具行，不伪造消息）。
  Paseo 0.16 的 app 已把 `agentMessage` 转发给插件 transformer（upstream PR #8492），所以
  `index.client.tsx` 里"缺字段就 `return undefined` 交还宿主"的老分支已删除——本检查改为**从源码
  断言这个分支不再回来**（`ifStatements` 结构化读条件/分支体，不靠正则拼写），并继续钉住
  "transformer 传整个 item、不挑字段"。**动了 `client/tool-call-data.ts` 的 `agent_message` 分支、
  `client/agent-message.ts` 或 `index.client.tsx` 的 transformer 必跑。**
- `harness/uploaded-file-check.cjs` — 附件块翻译与官方 `renderPromptAttachmentAsText` 逐字
  一致；text/image 形状不变、未知类型抛错。**动了 `server/session.ts` 的 `toDshContent` 必跑。**
- `harness/paseo-system-envelope-check.mjs` — 桥的 `<paseo-system>` 信封翻译（无属性/版本化
  两形、system 消息保持 user turn、非字符串拒绝）。**动了
  `dsh-bridge/lib/paseo-system-envelope.js` 必跑。**
- `harness/mcp-http-check.mjs` — 桥的 MCP streamable-HTTP 客户端（SSE/JSON、session id 有无、
  JSON-RPC 错误、取消路径），本地 loopback，不需要外部服务。**动了 `dsh-bridge/lib/mcp-http.js` 必跑。**
- `harness/mcp-stdio-check.mjs` — 桥的 MCP stdio 客户端（`dsh-bridge/lib/mcp-stdio.js`）：
  握手顺序（`initialize` 先于 `tools/list`、`notifications/initialized` 发出）、`tools/list`
  缓存与 `refresh`、`tools/call` 的参数、JSON-RPC error 变 reject、**stdout 混入非 JSON 行
  不能炸**（Playwright MCP 会往 stdout 打日志）、超时生效、子进程退出时在途请求被 reject
  且**后续调用立即失败**（不悬挂、不重启死进程）、`dispose` 收得掉子进程。用一个临时 .mjs
  假 server 驱动，纯离线但**依赖本机 DSH 安装，不进 portable CI**（`DSH_PACKAGES_DIR` 可覆盖
  包目录；环境策略使用真实 `dsh-subprocess`，不以 stub 代替）。**动了
  `dsh-bridge/lib/mcp-stdio.js`（含取消路径）或 gateway 的 stdio 分支必跑。**
- `harness/mcp-gateway-transport-check.mjs` — gateway 的传输判定（`transportOf`）与配置
  校验：`url` → HTTP、`command` → stdio，而**两者都给、都不给、给空串、拼错键名都必须
  报错点名**。`Schema.union` 是合并式匹配、**不排他**（同时给 `url` 和 `command` 会通过
  校验并保留多余键），所以排他判据只能在 `transportOf` 里，这个脚本钉住它。纯离线，
  依赖从 DSH 安装目录按绝对路径加载（`DSH_PACKAGES_DIR` 可覆盖）。**动了 `transportOf`、
  gateway 的 `Config` 或 `clientFor` 的传输分派必跑。**
- `harness/dsh-api-contract-check.mjs` — 桥依赖的 **DSH 内部 API** 还在不在（纯离线、秒级，
  不起进程、不耗 token）。桥不是 ACP 适配器，它直接 import 八个 DSH 内部组装包
  （`dsh-llm` / `dsh-agent` / `dsh-attachment` / `dsh-brand` / `dsh-cmdline` / `dsh-tools` /
  `dsh-subprocess` / `schemastery`），这些包**没有 API 稳定性承诺**。脚本断言三件事：
  **覆盖率**（桥源码里每个 `@deepseek-ai/*` import 都必须在 `EXPECTED` 清单里，且清单里没有
  桥已不用的条目——**双向**，所以新增依赖漏登记、删了 import 留下死清单都会红）、**存在性**
  （13 个符号仍被导出、类型没变）和**服务面**（2026-11-11 新增，`EXPECTED_SERVICE_SURFACE`：
  桥经 `ctx.get(...)` 拿到的 service 仍声明它调用的操作。`dsh-jobs` 的 `.d.ts` 必须仍声明
  `list`/`get`/`kill`，且 `dsh-jobs-local` 的 `LocalJobRegistry.prototype` 必须真的实现它们——
  `paseo/jobs/stop` 走的就是这个 `kill`，它是 **`dsh-tool-jobs` 的 `job_kill` 同一个入口**；
  抽象类上不挂实现，所以 d.ts 与实现类两边都要断言。服务面不是 import，第 1/2 项看不见它。
  2026-11-14 再补两处 rc.3 升版踩到的面：`dsh-subagent` 的委派等待方法**二选一**
  （`waitForTreeWork` / `waitForChildren`，两代名，桥的兜底都认；两个都没了才红）与
  `agentTeam` 投影形状**必须是已知两代之一**——`dsh-agent-team` 只认 `{enabled, tasks}`、
  `dsh-experimental-agent-team` 只认 `{members, tasks}`，且两个包只能装一个；这是
  projection key，不是 import，前两项永远看不见）。2026-11-15 perf-c 把 `dsh-session-persistence`
  的 `list`/`stat`/`open` 登记进服务面：桥用 `stat` 惰性读归档血缘 header，替代每次 open 的全仓
  `list()`——`stat` 一旦改名，归档子代理会被静默判成未归档（复活缺陷），只有一行窄 stderr。
  它查的是 FIELD-NOTES #58 那种失效：`{{cwd}}` 变量被上游
  删掉，每个回合都在提示词装配阶段抛错，界面只有一条空的 `[error]`，而 **doctor 全程是绿的**
  （doctor 只查安装完整性，查不出软契约）。另含 `dsh-token-meter` 的 `tokenUsageProjectionDefinition`
  漂移检查（不计入桥 `EXPECTED` import，直接读取已装 `dsh-token-meter/lib/types/usage-projection.js`，核对
  `key="tokenUsage"`、`stateVersion=2` 及同一步 `attempt → 覆盖 → llm/retry-started → 最终结算` 四桶结果，
  不符时提示核对 `shared/token-usage.ts`）。除上述小样本投影漂移检查外，**它不查完整运行时行为**——签名变了但符号还在，这里不会红，
  那由 `plugin-check.cjs` 的真实回合覆盖。**它覆盖的是 import 符号 + 上面那份服务面清单，
  其它实例方法仍不覆盖**（如 live agent 的 `runMaintenance`，类未导出）；升级时这里不会红，
  别当完整门。两个都跑才算数。
  **DSH 升版后必跑、优先于其它一切**：它最快、且失败信息直接点名哪个包的哪个符号没了。
  `DSH_PACKAGES_DIR` 可覆盖安装目录。
- `harness/bridge-assets-check.mjs` — `server/bridge-assets.ts` 必须与 `dsh-bridge/` 和
  `templates/` 逐字节一致（只读，不起进程）。**改桥后先跑它、再跑任何插件级脚本。**
- `harness/bootstrap-check.mjs` — 桥安装/替换的 verify-before-switch（**27 条**）：暂存目录逐文件
  写后**回读 size + SHA-256** 校验、失败不发布、旧代际保留、失败日志必须明确 NOT ready（不能把
  "没装成"说成 "profile ready"）；桥发布在 `$DSH_HOME/profiles/node_modules/dsh-paseo-bridge`
  （profile 的 `node_modules` 归 pnpm 管，见下一条），且旧位置的桥（真目录或 install.sh 的符号
  链接，只删链接不动 checkout）与 pnpm 停在 `.ignored/` 的副本（`dsh-paseo-bridge` /
  `_<n>`）会被迁移掉，别的包的 `.ignored` 副本与**本桥自己的 `dsh-paseo-bridge.bak-*` 备份
  保留且逐字节不变**（清理正则只认 pnpm 命名；把正则放宽成 `(?:[._].*)?` 时这条断言会红——这是
  P3-1 的回归门）。**动了 `paseo-plugin/server/bootstrap.ts` 的桥安装/替换/迁移/`.ignored`
  清理、`index.server.ts` 的 provisioning 日志、或 `bridge-assets.ts` 的 `BRIDGE_FILES` 结构必跑。**
- `harness/pnpm-bridge-check.mjs` — **pnpm 不能把桥拿走**（一次性 `mkdtemp` `DSH_HOME`，真
  `dsh` + 真 pnpm；不改真实 `~/.dsh`，不需要网络）：bootstrap 之后用真
  `dsh --profile <p> --dump-config` 断言组合里有桥层（独立 oracle，不是插件自己的路径常量）→
  跑真 `dsh plugin --profile <p> add file:<本地小包>`（pnpm 12 在 `nodeLinker: hoisted` 下把
  `<profile>/node_modules` 里未记录的目录挪进 `.ignored/`，正是这条命令让桥消失）→ 断言没有
  `.ignored/dsh-paseo-bridge*`、桥字节不变、DSH 仍组合桥层 → 再跑 `dsh plugin install` 复验 →
  模拟修前磁盘形态（profile 本地桥 + `.ignored` 副本）断言下一次 provisioning 迁移掉。**修前
  13 条红、修后 20 条绿。动了 `bootstrap.ts` 的桥位置/迁移、`doctor.mjs` 的桥位置判定、
  `pnpm-workspace.yaml` 的 linker 设置，或 DSH/pnpm 升级后必跑**（缺 `dsh` 或 pnpm 时按真实
  错误退出，不静默跳过）。
- `harness/doctor-check.mjs` — `paseo-plugin/lib/doctor.mjs` 的判定，驱动真实的 `runDoctor()`
  跑在沙箱 `DSH_HOME` 上：空 provider/model、缺 default-model、YAML 错、无值凭据、`refs:` 外
  凭据都必须 fail，完整配置仍通过（负向用例的对照）；桥缺 lazy 加载模块必须 fail 并**点名缺的
  那个模块**（以前只查 `lib/index.js` 一个入口，残缺桥照样报 provisioned、exit 0），完整桥仍
  报 provisioned（这一条是前一条的对照，防止"只会 fail"的检查也算通过）；`bridge-assets.ts`
  取不出键清单时必须 **fail 而不是 warn**——"没能检查"和"检查通过"是两个答案，只有一个可以
  exit 0（同样带可读清单的对照，免得被"什么都 fail"的 doctor 满足）。本轮补的三组契约层判据
  （用例 11/12/13）：**凭据文档契约**（缺 `version: 1`、0644、非法 `refs` 键名都必须 fail，
  旧扁平格式仍 ok 并说明会被 DSH 迁移）、**补丁能否被 DSH 应用**（补丁 `name` 写错时 dump
  告警必须让 doctor fail，干净时 ok）、**profile 就绪**（缺 `package.json`、`bundles` 不含
  `dsh-paseo-bridge` 都必须 fail，完整 profile ok）。stub `dsh` 的 `--dump-config` 用补丁里的
  marker 注释模拟 DSH 的判定，**真实组合语义由 `harness/doctor-live-check.mjs` 覆盖**。桥位置
  两处都判（用例 8b/8c）：桥在 `$DSH_HOME/profiles/node_modules`（bootstrap 现在发布的位置）也
  必须报 provisioned 并点名该路径；profile 自己的 `node_modules` 里还留着一份时，因为 DSH 先
  解析它，必须 **warn「legacy bridge copy shadows the provisioned one」** 而不是把共享那份报成
  生效。**动了 doctor 必跑。**
- `harness/probe-check.mjs` — `paseo-plugin/lib/probe-provider.mjs` 的退出码与泄密防护
  （200+error/HTML 判失败、4xx 回显 Authorization 不得泄 key、全 429 报 unknown、什么都没
  探测到必须非零）。**动了 probe 必跑。**
- `harness/session-request-check.cjs` — 两段非回合请求：`paseo/sessions` 导入列表
  （persistence handle/cwd/title/preview→description/updatedAt）与 `paseo/revert` 撤回回执。
  撤回那一半钉住：provider 声明三种撤回能力（`.both`/`.conversation`/`.files`，少一个 Paseo
  就不显示对应菜单）、成功发 `request.completed`、被拒必须 `request.failed`、**canary 恰好一条且
  出现在回执之前**（见 [撤回与宿主时间线](REWIND.md)）、被拒之后没有 canary、连续两次撤回的文案不同
  （序号递增）、`scope: "files"` 的撤回**不**发 canary（对话没被动过）、`scope: "both"` 的
  文案要点出文件那一半；仍然没有「正在回退，请稍候」这类刷新窗口通知。每条成功撤回还要有**恰好
  一条 completion notice**，文案按 scope 与回执 `restored`/`deleted` 数组计数，且必须在
  `request.completed` **之后**（与 canary 相反，补丁宿主会截断回执前的内容）；部分失败只发
  `文件回退未完成`，不得再发成功提示。这个脚本**直接驱动 provider 连接**、不发
  `PASEO_AGENT_ID`，所以完成报告走的是 provider 的**响亮降级**：没有 agent id 就没有可追加的
  时间线行，provider 打日志并退回 provider notice——本脚本钉的正是这条降级路径的文案/顺序/计数。
  正常路径（`timeline.append`、在 `agent.timeline.replacement` 之后落行）由
  `harness/rewind-notice-delivery-check.mjs` 覆盖。假桥 + 一次性 `DSH_HOME`。**动了 provider 的
  `session.revert`/`sessions` 分支、能力位声明、canary/完成报告的发出位置与文案、`dsh-process.ts`
  的这两个请求、或假桥对应分支必跑**；**`listDshSessions`/`#listSessions` 或 `DshProcess.sessions()`
  的 cwd 透传也算（断言出站帧 `params.cwd`）。**本轮补第 10 段：桥的持久化失败码经**真实
  `session.revert` 失败路径**到宿主——已知码（`flush-failed: disk full`）到宿主是本地化句子、
  保留桥的原因，且机器前缀不得出现在用户消息里；未知码原样透传（不套本地化文案）。文案表本身
  由 `harness/rewind-notice-check.cjs` 钉，纯函数断言不能替代这条路径。**
- `harness/rewind-transaction-check.mjs` — 撤回事务（真实 `PaseoHarnessServer` + 真实
  `FileSnapshots` + 记录型 ctx，私临时目录，无 profile/daemon/模型）：计划在日志写入前后各算
  一次、door 挡住中途的写入、durability 失败保留文件与 journal、`runMaintenance` 缺失时在
  取消回合之前失败、闸门与票据清空；本轮补上 **files-only**：不 append 撤回标记、不 flush、
  不 prune journal、不要求 session store，但同样取消/等待被撤回子代理；以及 files-only 后重复
  幂等、对更早/更晚消息做 `both` 时 `planRestore` 仍取目标消息自己的 pre-image。
  **本轮 28 条（原 22 + 6）**：刚 steer、尚未进入 surface 的消息撤回——host 流（已被预取消
  清空 inbox → 成功且不取消回合）/ direct 流（仍在 inbox → `remove` + 成功）/ files 作用域
  拒绝（「还没有进入对话，不能作为文件恢复的锚点」）/ 已被 claim 正在写入 → 拒绝「还在发送中，
  稍后再撤回」且保留跟踪 / 落 surface 后走正常撤回 / close 清理 pending 表。**动了
  `server.js` 的 `revert` 事务、`pendingUserMessages` 跟踪、`beginFileMutation`/
  `finishFileMutation`/`ownsFileMutation` 或 `file-mutation-gate.js` 必跑。**
- `harness/plugin-build.cjs` — **不是检查，是需要编译产物的 harness 共用的构建基础设施**
  （当前调用方见 `grep -l plugin-build harness/*`；`plugin-check.cjs` 的产物由它头部注释里的
  `buildPlugin()` 调用生成，它自身要先被复制进产物目录，所以不在这些调用方之中）。
  它决定已有的编译树能否复用（源码集合 + 构建戳），判错不会让产物看起来有任何异常，只会让
  **其它检查在陈旧或残缺的产物上假绿**——这是这里最危险的失效形态。`resolvePluginBuild()`
  自动编译到 `paseo-plugin/.dbg-*`（产物必须在仓库内，`/tmp` 下 node 向上找不到
  `paseo-plugin/node_modules`），每个调用方传自己的目录名以免并行任务共用一棵树。
  **动了它的源码集合推导、新鲜度判据或构建戳格式必跑 `harness/plugin-build-check.mjs`。**
- `harness/plugin-build-check.mjs` — `plugin-build.cjs` 新鲜度判据的回归，纯元数据（不 require
  产物、不写仓库：构造状态全在临时目录的私有副本里）。每个场景**双向断言**——构造状态断言判据、
  还原后再断言回到 fresh，所以卡在任一答案都会红，不只是判据太松会红。钉住：刚构建的树是 fresh
  且源码集合覆盖根级入口（`index.server.ts` 注册 provider、`index.client.tsx`，这正是它存在的
  原因）；源码比构建新时 stale 且报错**点名那个文件**；缺编译产物、源码已删而 `.js` 还在、缺
  `package.json`、缺构建戳、构建后新增了源码、空源码集合，全部 stale（fail closed，绝不信没有
  构建戳的树）；`PASEO_PLUGIN_BUILD` 绕行每次都要喊、外部树与源码不一致时仍告警；判据确实接在
  复用决策上（`buildPlugin()` 会重建缺产物的树、复用 fresh 的树）。**动了 `plugin-build.cjs`
  的判据必跑。** 之所以不能省：`plugin-build.cjs` 是这条链的地基，判据一松，它下游每个
  harness 都会在陈旧或残缺的产物上变绿，而红绿本身看不出区别——这个脚本是唯一能把"判据退化了"
  和"判据正常"区分开的东西。
- `harness/harness-gates-check.mjs` — harness 自己判据的回归：T01 `route-test` 按终态分
  WORKS/FAILS/TIMEOUT/CANCELED/EMPTY 且全失败必须非零、T02 `tools.mjs` initialize 与 prompt
  共用 sessionId、T03 `plugin-check` 不预过滤 assistant 行、T04 图片证据取插件发出的 prompt
  frame（模型自报的 `IMAGE-SEEN` 不再算数）、T05 `rewind-e2e` 的取答（只取最后一次
   `turn/start` 之后的 assistant 文本；同一条流上旧的整条流 `.at(-1)` 会把上一回合的文本当成
   这一回合答案、把空答案判成"不知道被撤内容"，新判据返回空串交给非空断言）与 `plugin:*`
   注入行的读取、HP-08 `session-calls` 无 schema 的调用必须
  exit 2 而不是 0、HP-05 隔离 home 的默认/opt-in 行为（克隆带共享锚点的桥、且是**真拷贝不是
  符号链接**——链接会让克隆写回真实 home；源没有锚点时不得凭空造一个；克隆里**把钉死的监听端口
  归零、把 `dsh-memory` 的 `dataDir` 指进临时 home**，源 profile 逐字节不变、已归零/无该插件时
  不发明条目；克隆还能按**行 id** 把请求的 profile 行改成 `disabled: true`——只动克隆、只动请求
   的行、已 `disabled: true` 的邻居与嵌套列表项不受影响，没有该行时报 `absent` 而不是失败，
   `--allow-real-profile` 下这个列表不生效）。端口那条是 2026-11-11 实测出来的环境坑：live profile
   为书签把 `webserver` 钉成 `127.0.0.1:44209` 这类固定值，隔离克隆继承后第二份 DSH 直接 `EADDRINUSE`，真实回合脚本读到的是
  "timed out waiting for session.ready"，看着像插件 bug。纯离线，会启动真实入口脚本 + 假 peer；
  真实 `dsh --dump-config` 的组合半在 `harness/isolated-home-bridge-check.mjs`。
  **动了 `route-test.mjs` / `tools.mjs` / `session-calls.mjs` / `plugin-check.cjs` 的判据，或
  `harness-gates.cjs` / `isolated-dsh-home.cjs` 必跑。**
  **2026-11-14**：新增 T05（取答 + 注入行）与 HP-05 的「按行 id 禁用克隆行」4 条，实跑 **68/68**。
  **2026-11-11**：隔离清单 `isolatedScripts` 增加 `jobs-stop-live.mjs` 与
  `identity-live-check.mjs`（真 dsh、耗 token 的脚本同样必须走一次性 home），实跑 **52/52**。
- `harness/harness-gates.cjs` / `harness/isolated-dsh-home.cjs` — **不是独立检查**：前者是
  `route-test` / `tools` / `session-calls` / `plugin-check` 共用的纯判据（终态分类、退出码、
  完整时间线投影、图片块断言），后者是真实 profile/模型脚本的一次性 `DSH_HOME`（克隆源
  profile **与共享锚点的桥**——桥已不在 profile 目录里，只克隆 profile 会让这些脚本在无桥的
  克隆上起 `dsh --profile`，只打印 skipping 然后静默降级；桥是真拷贝不是符号链接，避免写回
  真实 home；源没有锚点时保持旧行为。另：凭据只做 symlink、退出清理、`--allow-real-profile`
  opt-in。**克隆沙箱**（`sandboxClonedProfile`）：`webserver` 的固定 `port` → `0`（否则与
  live DSH 抢端口，真实脚本报 runtime failure）、`dsh-memory` 的 `dataDir` → `<克隆>/memory-paseo`
  （否则第二个写者落在用户真实记忆库上），只在克隆里改、源逐字节不动，改了什么写进返回的
  `sandboxed` 列表并打进那行 mode 输出。**克隆只沙盒了数据目录与端口，现在还按行 id 禁用行**：
   `prepareDshHome({ …, disable: ["<row id>", …] })` 只在这份克隆的 `cordis.patch.yml` 里给那些
   `- id:` 行加 `disabled: true`（缺键则插入、`false` 则改写；没有该行返回 `absent`，不算失败），
   真实 home 与调用方自备的 `DSH_HOME` 永不修改——请求列表以 `disableRequested` 返回，由
   `announceDshHome` 打印「禁用了哪些行 / 哪行不存在 / 为什么没生效」。用途是**结构性的**：一条测桥
   的检查不该被用户额外装的第三方插件决定红绿，`rewind-e2e` 因此默认禁用记忆类插件的行
   （`REWIND_E2E_DISABLE_ROWS`，默认 `dsh-memory`；传的是行 id 不是包名，别硬编码某个厂商的包）。
   改动它们必跑 `harness/harness-gates-check.mjs` 的对应段 +
  `harness/isolated-home-bridge-check.mjs`。
- `harness/isolated-home-bridge-check.mjs` — **一次性 home 克隆必须带得上桥**（真 `dsh`，
  一次性 `mkdtemp` 源 home，不碰真实 `~/.dsh`、不耗 token）：源 home 只有共享锚点的桥（迁移后
  形态）→ `prepareDshHome` 克隆 → 断言克隆里有桥、是真目录不是符号链接、写进克隆的桥不会落到
  源 home、且 `dsh --profile <p> --dump-config` 组合出桥层且**无 skipping**（这是
  route-test / stream-probe / tools / catalog / probe / rewind-e2e / rewind-merge-e2e 这些
  「克隆后直接起 dsh、不跑 bootstrap」脚本的真实前提）；源 home 只有 profile 本地桥（迁移前
  形态）仍克隆出可用 home；源 home 完全没有桥时不得凭空造。**修前 7 passed/5 failed，修后
  12/0。动了 `harness/isolated-dsh-home.cjs` 或 `bootstrap.ts` 的桥位置必跑。**
- `harness/frame-reader-check.mjs` — 插件的 stdout 分帧器（`paseo-plugin/server/frame-reader.ts`，
  共享 `dsh` 子进程的每一帧都过它）：20 MB 帧跨数千个 16 KB chunk 逐字节还原、一个 chunk 里的多帧按序到达、
  被 chunk 边界切断的帧能重组、空行被**跳过**而不是报成解析错（两者是 `#consume` 里不同的日志
  行）、`\r\n` 解析通过且保留 `\r`、尾部残行滞留不发、chunk 正好停在换行时不留残留、畸形行报错
  后后续行仍到达，并用**旧实现的随机分块对照**证明增量扫描不是 O(n²)（旧写法每个 chunk 重切整个
  缓冲，回放大会话时慢到 7–12 s）。纯模块：只把这一个文件编到 `paseo-plugin/` 下的临时目录，
  用完删掉。**动了 `server/frame-reader.ts` 或 `#consume` 的分帧/报错分支必跑。**
- `harness/fake-bridge-multi-check.mjs` — 假桥的 `multi` 场景，**纯协议层**（只 spawn 假桥说
  JSON-RPC，不经过插件）：一个桥进程带多个 Paseo 会话时各拿自己的答案、没有事件被路由到别的
  会话、每个会话恰好一次 `turn/end` 且回合号是自己的、`initialize` 不带 session id 也不打乱
  绑定、同一会话第二次提问不重放第一个会话的场景。它是插件层 `multi-session-check.mjs` 的
  前置——桥这一层先按会话隔离了，插件里再串台才可能是插件自己的问题。
  **动了 `fake-dsh-bridge.mjs` 的 `multi` 场景或桥的会话绑定必跑。**
- `harness/multi-session-check.mjs` — 两个 Paseo 会话共用**一个** `dsh` 子进程时在**插件层**
  不串台（桥的协议层由 `fake-bridge-multi-check.mjs` 覆盖，这里走插件自己的 `#sessions`、
  子进程 id 与引用计数，只有过一遍插件才能证明这一对是干净的）：两会话各自提问并各自拿到自己的
  答案、每个时间线只含自己的消息（任何事件类型下都看不到对方的文本）、各自一次 `session.turn`
  起止、关掉一个另一个仍能提问并作答；另外还钉住**共享子进程的引用计数**（每开一个会话加一个
  claim、关一个还一个；claim 现在只记账、**不再决定回收**——子进程在连接存活期内常驻，见 FIELD-NOTES 第 100 条）与**孤儿帧的清理**（一个会话关闭时它的
  帧桶与计时器一起消失，不会 5 s 后打一条误导的「no ancestor announced」，而另一个会话的桶
  仍然照常上报——正对照，免得"清理过头"也通过）。**环境段**钉住共享进程按会话下发不了的 env
  怎么报：用户真的设了才会以**键名**告警（不报值），宿主按 agent 注入的三键（`PASEO_AGENT_ID`
  / `PASEO_AGENT_CWD` / `PASEO_WORKSPACE_ID`，0.16 `agentIdentityEnv`）不触发告警、同日 cwd
  不同 workspace 也不告警；而 **spawn 出去的 `dsh` 子进程里一个身份键都没有**——用一层 wrapper
  记录子进程真实的 env，正对照（非身份键）证明剔除是选择性的，不是"子进程没拿到 env"。
  假 `dsh` + 一次性 `DSH_HOME`，自己编译到私有目录，**49/49**。**动了多会话路由、
  `#deliverLive`、`provider.ts` 的引用计数、env 差异豁免，或 `session.ts` 的会话归属逻辑必跑；
  或 `dsh-process.ts` 的 prompt/close 时序、spawn env 组装也必跑。**（2026-11-11 新增 3 条：
  父进程 env 带桥的 `DSH_PASEO_AGENT_ID`/`_AGENT_CWD`/`_WORKSPACE_ID` 时，子进程 env 三个
  `DSH_PASEO_*` **和**三个 `PASEO_*` 都不许有——`BASH_ENV` 会把前者映射回后者，只删 `PASEO_*`
  挡不住外层会话身份漏进共享子进程；去掉 `dsh-process.ts` 的 `DSH_AGENT_IDENTITY_ENV_KEYS`
  剔除就红 6 条。）
- `harness/reload-port-race-check.mjs` — **插件重载的固定端口竞态**（假 `dsh` + 一次性
  `DSH_HOME`，自己编译到私有目录，**51/51**）：Paseo 只给插件进程 **2 s** 软关闭预算
  （`@getpaseo/server` `plugins/runtime.js` 的 `SOFT_SHUTDOWN_TIMEOUT_MS = 2000`，随后 SIGTERM/SIGKILL），
  而插件自己的 teardown 上界更大（每会话 10 s + 子进程 `shutdown` 5 s + 等它退出 5 s；池的空闲 5 s
  退役已删除，见 FIELD-NOTES 第 100 条）；旧插件进程被切在半路时，它 spawn 的共享 `dsh`
  成了孤儿——profile 的固定 `webserver` 端口仍被它占着，新插件进程的首个 open 就撞
  `listen EADDRINUSE … webserver (required)`。断言：spawn 同 tick 就写下
  `$DSH_HOME/paseo/shared-dsh.json`（pid + 启动身份 + profile，写完不是 spawn 之后）、子进程退出后
  记录被清掉、**旧 dsh 还在退时新 child 必须等它退出后才 spawn**（旧进程自己写退出时间戳，断言
  `spawn.at >= old.exitAt`，不靠睡等）、同进程内 sibling 连接不能与「正在退役」的 child 重叠
  （用假桥 `DSH_FAKE_HOLD_METHOD=shutdown` 把退役停在关机帧上，不靠时序）、**pid 复用**（记录里的
  启动身份与现进程不符）不等、超时**响亮失败且报出 pid**（`Refusing to start a second dsh`）、
  死 pid 记录不花等待。**2026-11-11 补分级回收的 5 条**（`reclaimPreviousSharedDsh`）：3 s 内自退
  → 全程不发信号；**忽略 SIGTERM → 2 s 后 SIGKILL**（日志逐级可见）；**SIGTERM 即退 → 不升到
  SIGKILL**；pid 被别的程序复用 → 不杀（真身份不符就只等）；**记录属主插件进程仍活 → 不杀**，
  只等并响亮失败（文案带"still owned by a running plugin process"）。变异都红：去掉等待 21/28
  （旧 child 还没退就 spawn）、去掉启动身份校验 26/28、**跳过身份核实直接杀 39/41**（把旁观进程
  SIGTERM 掉）、**跳过 SIGTERM 直接 SIGKILL 38/41**（SIGTERM 那一级与"不必升到 SIGKILL"都没了）。
  **verify4 收口后 +8 条（41 → 49）**：记录**按 profile 分文件**
  （`shared-dsh.<safe-profile>.json`），另一 profile 的活 child 只算 `foreign`——**不等、不杀**，也不
  拖慢本 profile 的 open（模块级 + provider 级各断言一次）；身份与 cmdline **都读不到**时是
  `unknown`：等、**不发信号**、按 `verified:false` 报出（盲探针只对 child pid 盲、对属主 pid 仍
  如实——否则该用例会为错误理由变绿，实测踩过）；**路径是行为断言**（`sharedDshRecordPath(home,"a")
  !== …(home,"b")` 且文件名带 profile），所有路径一律来自该解析函数、检查与真机脚本都不硬编码文件名。
  变异：**去掉 profile 隔离** 47/49（foreign 那条 + 真的 SIGTERM 了别的 profile 的 child）、
  **「无法核实」当成自己的** 47/49（SIGTERM+SIGKILL 打在一个它证明不了的 pid 上）、**路径不带
  profile** 49/51（两条路径断言）。**动了 `server/shared-dsh-record.ts`、
  `provider.ts` 的 `#awaitPreviousSharedDsh` / `#onSharedDshSpawned` / `#forgetSharedDsh` /
  `SERVING_SHARED_DSH`，或 `dsh-process.ts` 的 `onSpawned` / `pid` 必跑。**
  2026-11-15 起**同一记录等待也接在探测进程上**（`provider.ts#withProfileProbe`），并且**所有**
  profile child 的 spawn（常驻 child 与一次性 probe）都走模块级**串行门**
  （`withProfileChildGate`），因为 profile 的固定端口同时只能给一个 child。这两条由
  `harness/profile-child-gate-check.mjs` 覆盖；改了 `provider.ts` 的 `withProfileProbe` /
  `withProfileChildGate` / `#probeAccess` / `#awaitPoolSpawn` 或 `prewarmSharedDsh` 必跑。

- `harness/profile-child-gate-check.mjs` — **profile 固定端口下所有 dsh 子进程的串行与预热**
  （假 `dsh` + 一次性 `DSH_HOME`，自己编译到私有目录，**18/18**）。真实 `paseo` profile 把
  `webserver` 钉在一个 host:port 上（用户为书签/Cookie 固定的），所以同一 home 同一 profile
  同时只能有一个 `dsh` 进程；插件却有两类 child 都会启动整台 profile：常驻共享 child 和一次性
  探测进程（catalog/sessions/archive）。假桥用 `DSH_FAKE_PORT` 真的监听一个端口（第二个 child
  的 bind 报 `listen EADDRINUSE` 并以 1 退出，复刻 profile 启动失败）、`DSH_FAKE_EXIT_HOLD_MS`
  让 SIGTERM 后仍占着端口（`DshProcess.kill()` 立即返回、+4 s 才 SIGKILL 的 teardown 窗口）、
  `DSH_FAKE_EXIT_LOG` 记退出时刻。断言：**a)** catalog 缓存为空时 `connect()` 仍 spawn 一次并写入
  记录（route 延迟，`deferRoute`；旧代码在这里打 `prewarm skipped` 且零 spawn）；首个 open 复用
  该 pid、零二次 spawn；**b)** 一次 catalog 请求的 probe 被 kill 后，**下一个 child（池的 spawn）
  必须等它真的退出后才 spawn**（spawn 时间 ≥ probe 的退出时间，不靠睡等）；旧代码里 pool 在 probe
  还占端口时启动，得到 `listen EADDRINUSE`，open 或碰撞路径变红；**c)** 前一个插件进程的共享 dsh
  还活着（记录在、属主进程已死）时，后继进程的第一个请求/预热 spawn **先分级回收**（3 s 自退窗口
  → SIGTERM，日志两条），回收完成后才 spawn（spawn 时间 ≥ orphan 退出时间）；旧代码零等待；**d)**
  **同一连接的并发两条 catalog 请求**：两个 probe 的 spawn/exit 区间**不许重叠**（用
  `DSH_FAKE_EXIT_HOLD_MS=1200` 把关前/关后区分开：串行是两条 ~1.2 s 的寿命一前一后，并发时其中一个
  bind 失败几十毫秒就死，区间必然交叉）。这一条是**为 M1 变异而加**：删掉 `withProfileProbe` 的
  `withProfileChildGate` 时，前三节全部顺序请求，检查仍绿（验证报告实测的漏洞）；加上 d) 后 M1 红
  （`1 failed / 17 passed`：`…alive …1077→2326 | …alive …1081→1144`），还原后 `18/18`。
  **变异（红跑）**：在未修复的 HEAD 副本上 `7 failed / 6 passed`（`prewarm skipped`、probe 与 pool 的
  spawn/exit 顺序、orphan 未回收），修复后 `14/14`；第二轮加 d) 后 18/18、M1 红。**动了 `provider.ts` 的
  `withProfileProbe`/`withProfileChildGate`/`#probeAccess`/`#awaitPoolSpawn`/`prewarmSharedDsh`、
  `dsh-process.ts` 的 `deferRoute`/`pinRoute`/`#start`，或 `fake-dsh-bridge.mjs` 的
  `DSH_FAKE_PORT`/`DSH_FAKE_EXIT_HOLD_MS`/`DSH_FAKE_EXIT_LOG` 必跑。**
- `harness/identity-env-check.mjs` — 离线钉住「每会话身份只到自己的会话」：真 `PaseoHarnessServer`
  的 identity 表（两会话不同值、未知会话返回 `{}`、子会话沿 `children.parentId` 继承父身份、
  re-initialize 无 identity 清行、process-level identity 被拒）+ `identity-env.ts` 的 BASH_ENV 脚本
  （无 `DSH_PASEO_*` 时 unset 而非空、部分字段只导出存在的、用户原 BASH_ENV 末尾保留、脚本在
  `$DSH_HOME` 下）。**17/17**，不需要模型/daemon。**动了 `dsh-bridge/lib/server.js` 的身份表、
  `paseo-plugin/server/identity-env.ts`，或 provider/session 的 identity 传参必跑。**
- `harness/identity-live-check.mjs` — **真机、耗 token（5 个模型回合）**：一个共享 dsh 下三个会话
  （两个 agent 不同身份 + 一个无身份），模型各跑 bash、sandbox、后台 job 的 `printf`，断言
  `PASEO_AGENT_ID|PASEO_WORKSPACE_ID` 各自等于自己的值、两会话不同、无身份会话为 `<unset>`。
  一次性 DSH_HOME 必须放 `$HOME` 下（`/tmp` 是沙箱 tmpfs，BASH_ENV 不可见——envparity E6）；
  `env -u DSH_HOME node harness/identity-live-check.mjs`，**7/7**。**动了身份投递链
  （provider → initialize → shellEnv → BASH_ENV）必跑。**
- `harness/shared-process-cwd-check.mjs` — 共享 `dsh` 子进程**自己的 cwd** 必须是不属于任何
  会话的稳定目录（FIELD-NOTES 91）：插件曾按第一个打开会话的 cwd 启动共享进程，工作区（Paseo
  worktree）被删后 `/proc/<pid>/cwd` 变 `(deleted)`，而 DSH 的 Linux scope 启动器用
  `process.cwd()` 起 `systemd-run`（`@deepseek-ai/dsh-subprocess-local` `lib/index.js:546,575`），
  于是**所有**会话的 bash 都报 `spawn systemd-run ENOENT`。假 `dsh` + 一次性 `DSH_HOME`，自己
  编译到私有目录；用一层 wrapper 记录插件**实际** spawn 出的 cwd（`pwd -P`）与 pid。钉住：spawn
  cwd 是 `stableProcessCwd()`（home，home 缺失时回落 tmp）、不是第一个/第二个会话的工作区；进程级
  `initialize` 带同一目录；两个会话各自的 `initialize` 仍带自己的工作区（会话 cwd 没有被挪到
  home）；删掉第一个会话的工作区后 spawn cwd 仍存在、同一个 pid 继续服务后续 prompt 并作答；
  `stableProcessCwd` 的现有 home / 缺失 home / 空 home 三个分支。**动了 `provider.ts` 的
  `#acquirePoolProcess` 或共享进程的 spawn cwd、或 `dsh-process.ts` 的 `stableProcessCwd` /
  `#start` 必跑。**
- `harness/pool-prewarm-check.mjs` — **插件加载时预热共享 `dsh`**（假 `dsh` + 一次性 `DSH_HOME`，自己编译到
  私有目录，**49/49**）：`connect()` 不等首个 open 就把共享子进程起起来，并让它在连接存活期内**常驻**，
  把一次整台 `dsh` 的冷启动（真机实测 spawn→`listening` +8.4 s、→可用 +23.2 s）从"用户点开会话"挪到
  "插件加载"阶段。断言：**a)** connect 之后、没有任何会话时已 spawn **一次**，且 `poolClaimCount` 仍为 0
  （热身不持 claim，它不是用户）；**b)** 首个 open **复用**那个 pid（会话自己的 `initialize` 帧带该 pid）、
  零二次 spawn；open 撞上预热**在飞**的 spawn 时也只 spawn 一次（假桥 `DSH_FAKE_HOLD_METHOD=initialize`
  把 `DshProcess.start()` 停在初始化帧上，不靠睡等）；**c)** 最后一个会话关闭后 **6.5 s**（跨过旧的 5 s
  空闲退役窗口 + teardown）子进程仍在、没收到 `shutdown` 帧、下一个 open 复用同一 pid；**d)** `close()`
  之后子进程退出、且桥确实收到 `shutdown`（teardown 仍是唯一会退役 child 的路径）；**e)** 预热失败
  （假桥 `failopen` 拒 `initialize`）时 `connect()` 照常成功、stderr 一行说明、随后 open **重新 spawn** 并在
  再失败时把错误报给用户——失败不会被记成"已就绪"；**f)** 预热 spawn 的 `initialize` 带的是 **catalog 缓存
  里的 `fallbackRoute`**（`cache-lane/cache-default-model`），不是硬编码的 provider/model；**g)** profile
  还没有 catalog 缓存时**仍然 spawn 一次**、不起探测进程，stderr 一行说明 route 已**延迟到首个
  会话**（`catalog-cache.ts` 的冷缓存；旧行为是「跳过预热交给首个 open」，那正好把整台 profile 的
  冷启动还给用户，见 FIELD-NOTES 第 100/34 条）。读冷 catalog 要再启动一整台 profile，那正是预热
  要省的，所以只延迟 route（`DshProcessOptions.deferRoute`），不读缓存、不起 probe。另有**退役路径**（
  `#retireUnusedPrewarmFor`）一节：**h)** 只带三个身份键的 env **不触发**退役（复用 pid、零额外 spawn、
  stderr 无 "retiring it"）；**i)** 首次 open 带了**非身份键**时——恰好**多 1 次 spawn**、新 pid ≠ 旧 pid、
  新 child 的 spawn env 里真有该键（wrapper 记录子进程实际 env）、仍没有三个身份键、旧预热 child 收到
  `shutdown` 且已退出、stderr 那行点名旧 pid 与该键、且这次 open 不出「会话环境变量未生效」告警。
  **第二轮补**：首个 open **撞上在飞的预热 spawn** 也必须走同一条退役重起路径（`#acquirePoolProcess`
  先 `#awaitPoolSpawn()` 再 `#retireUnusedPrewarmFor`；预热 child 在 publish 的同一 gate 内就置
  `#poolPrewarmed`），否则同一输入会因时序得到「env 生效/仅告警」两种结果（`multi-session-check`
  因此从 49/49 掉到 38/49，见 FIELD-NOTES 第三十四轮补记）。
  **j) 预热 child 的「冷/暖」分类**（FIELD-NOTES 106，`reused` 唯一的消费面）：假桥 `replay` 模式带一条
  日志停在回合中间、没有终态的 `child-K`（被杀子代理的形状）。预热**已完成**后的首个 open 必须把它结算为
  `canceled`（悬着的工具行同样 settle），第二个会话在**同一连接**上再开则保留 running（adoption）；open 撞上
  预热**在飞**的 spawn 时同样按冷启动结算。脚本读的是 `reused` 的消费者（重放结算），**provider 不为测试加
  只读访问器**。
  **变异：去掉 `prewarmSharedDsh()` 调用 → 14 红（a/b 全灭）；把 5 s 空闲退役恢复回去 → 3 红（c 三条）；
  在飞 join 分支改回 `reused: true` → 2 红（j 的在飞两条）；已完成预热的 `existing` 分支改回 `reused: true`
  → 2 红（j 的首开两条）——两处变异互不串台，说明分类真的在 `#ensurePoolProcess` 里；
  去掉 `#acquirePoolProcess` 里的 `#retireUnusedPrewarmFor` 调用 → 6 红（h/i 那一节：会话告警出现、
  没有替换 spawn、新 child 环境里没有该键、旧 child 没被关、stderr 无那行）**，均记录后还原。**动了
  `provider.ts` 的 `prewarmSharedDsh` / `#prewarmRoute` / `#ensurePoolProcess` / `#acquirePoolProcess` /
  `#retireUnusedPrewarmFor` / `#releasePoolProcess` / `#poolPrewarmed` / `#prewarmSpawn` / `connect()`，或
  `catalog-cache.ts` 的 `readAnyCatalogCache`／`loadCatalog` 必跑。**
- `harness/concurrent-open-check.mjs` — 同一个 DSH 会话的两次并发 `session.open` 不能毁掉成功的
  那次：只有一次到达 `session.ready`；另一次**响亮失败**（`request.failed`，不是沉默）；失败方
  被 in-flight 守卫拒掉（"another open … is already in flight"），**不是** `attachSession` 的
  "already attached"——走到 attach 就是失败方的 catch 拿着胜者状态的成因；胜者仍能提问并作答
  （没有 "unknown session"，这是用户可见的那一半）；失败事务释放了守卫，之后重新 open（新
  provider session id + persistence handle，跟 reload 一样）仍然成功。冷连接复现不出这个窗口，
  需要 `replaced` 分支那几个 await 的交错，所以脚本先开一次到 ready、再并发发两次。假 `dsh` +
  一次性 `DSH_HOME`，自己编译到私有目录。**动了 `provider.ts` 的 open/close 事务或 `#opening`
  守卫必跑。**

  脚本第二部分钉住 `#opening` 单独一个守卫盖不住的另外两个窗口，都是把**第二条请求放进第一条的
  await 里**（假桥的 `DSH_FAKE_HOLD_METHOD` 让它在指定方法上停住，直到测试写释放文件——不靠
  睡等时序）：**(a)** 开事务在旧 holder 的 `close()` 里停住时，一个 `session.close` 落在同一
  provider id 上，该 open 必须**响亮失败**且**不发布** `session.opened`/`session.config`/
  `session.ready`（修复前这三条照发，界面显示已就绪而 daemon 已关掉它）；**(b)** 同一 provider
  id 在第一次 open 还没结束时被重新绑定到**另一个** native 会话（Paseo 用新 agent id 重开导入
  会话就是这形状），第二次必须被拒（"another open for this provider session is already in
  flight"），且该 provider id 只发布一次 readiness。**(a) 的 hold 在 `session/close`、(b) 的在
  `paseo/commands`**，所以它们同时覆盖"close 使进行中的 open 失效"与"provider 身份也是排他的"。
  **动了 `provider.ts` 的 `#openTransaction` / `#assertOpening` / `#openingProviders`，或假桥的
  `DSH_FAKE_HOLD_*` 必跑；open 发出的 `session.config.modes` 必须与 catalog 的 modes 全等（单源）。**
- `harness/session-state-check.cjs` — 会话状态机（真实编译 `DshSession` + 假传输，不 spawn、
  不读凭据）：`#turnId`/`#turnStarted`/统计 reset、`configure` 的提交顺序与回执回读（被拒不落
  本地值）、切模型后 `thinkingOption` 回写、`DshSessionOptions.modes` 单源、子会话 opened/label
  闸门、`DshChildSession.fail` 守卫、prompt 在 running 后失败仍有回合终态、**统计行只在有首字的
  步骤发布**（无 live 首字不出行、不覆盖 `#lastStats`、换回合清掉未消费的 live 窗口；之后
  `turn/end` 与上下文刷新重发的仍是上一条带首字的行，且已发布的行必须全部带 `firstTokenMs`）；
  另覆盖实时与重放（经 `historyEvents`）重试与同一步用量对齐 DSH `token-meter`（`llm/retry-started`
  边界累加 `attempt + final` 且不重复计步、无匹配重试边界的同一步更新覆盖前值含清零、流内 `usage` 回退、
  无 `turn/step` 旧消息独立累加、仅失败 `attempt` 回合仍更新 `session.metrics` 为 0 步）。**动了
  `server/session.ts` 的回合状态、`configure` 的提交顺序/回执回读、`DshSessionOptions.modes`、
  子会话 opened/label 闸门、`DshChildSession.fail`、`#emitStreamStats`、或 `shared/token-usage.ts` /
  `server/metrics.ts` 用量计量必跑。**
- `harness/subagent-check.cjs` — 原生子代理可见性（脚本化假 `dsh` 驱动真实编译插件 +
  一次性 `DSH_HOME`，不 spawn 真 DSH、不连 daemon；**131 条**）：能力位与 `restoration:"parent"`、
  父子/嵌套归属、多子混排、未知子不误归属、子只读拒绝、恢复去重与 provider id 复用、
  **Paseo 父能力门控**、无 subsession 时只回退根会话、父未就绪缓冲、`turn/end` 终态
  （completed/aborted/failed）、`skip`/`replay` 重建、fork own-suffix、两个根观察同一 native
  子会话不冲突、归档不重播、plugin reload 后子 id 不翻倍。**2026-11-08 新增 7 条**（假桥
  `reuse`/`replay-hang` 模式）：同一 native child 的第二个回合不重播 `session.opened`；每回合
  恰好一条 `session.turn started` 且 turnId 不同（agent status 与子会话 `turn/start` 同回合到达
  必须去重）；**只发子会话自身 `turn/start`、不发 `session.status` 时仍出 started**（DSH
  0.2.2-rc.1 回归的形状）；**turn/start 先到、status 后到仍每回合恰一条**（latch 顺序无关）；
  `replay`/`skip`/reload 打开时子代理树与 running 证据必须发布在 `session.ready` **之前**
  （宿主 rehydrate 快照窗口；改回 ready 后 `void replaySubagents()` 时间接败）且 root 的
  `session.opened` 仍先于 child；**子会话 history 读挂起时 `session.ready` 仍须在 4 s 预算
  （`SUBAGENT_REPLAY_READY_BUDGET_MS`）+ slack 内发布、open 不卡死**（假桥把这条读 park 到测试
  写 release marker；无预算时实测 30 s 才 ready）。
  **以下直到本节末尾的「2026-11-15 回退」段都是历史（该名字机制已于 2026-11-15 按产品决定整体删除）**：
  **2026-11-14 新增 13 条（rc.3 具名子代理的 title/description 规则，第二轮把两字段对调）**：`childIdentity` 是唯一规则点——**宿主把
  `description` 画在轨道行第一行、`title` 画在第二行**（`label = description ?? title`）；
  **2026-11-14 第三轮补 4 条**：假桥按真实 rc.3 时序（label 先、父 catalog 的 name 晚约 14 ms 到）
  断言 `session.opened` 仍是 `title=name`、`description=label`，且等待期间的子会话帧按序补发；
  另断言无命名能力声明（rc.1 形状、`catalog-absent` 模式）时 label-only 子会话**立开**、不等，
  且 announce 早于其后的根帧——这是"等待不得对 rc.1 生效"的判据。**2026-11-14 第四轮再补 8 条**：
  真实时序的**两层**形态（孙的名字在**其直接父（子会话）**的 catalog 里，`catalog-tree` 模式）与
  `catalog-tree-early`（假桥按「孙先于父」发出）都必须让孙的 `session.opened` 为 `title=孙名`、
  `description=label`，且打开的**事件序号早于**随后的根帧（证明不是等满 750 ms 定时器）。
  **但这条例外：`catalog-tree-early` 的乱序在插件层不可达**——`dsh-process.ts` 的 `#holdOrphan` 会把
  未知父会话的 `child-opened` 扣到父通知到达后再重放，实测插件看到的是「父通知 → 孙名 → 孙帧」，
  两个变体的先后被对调（2026-11-15 复审实测）。所以该场景实际钉的是「孙名来自其父会话的 catalog」，
  **不证明**插件能处理「孙先于父被 announce」；两层命名的真机证据为 0（唯一真机捕获是直接子代理）。
  **2026-11-14 第五轮再补 3 条（旧实现，见下一段）**（假桥 `name-bound-gated` 模式）：**那段代码当时**
  用帧数界（`CHILD_NAME_WAIT_EVENTS = 8`）结束名字等待；界在**另一道闸门仍扣着**（此例无 label、
  descriptor 迟到）时到期，`#nameExpired` 粘性标记**当时**必须让它只打一行日志（第四轮代码上是 5 行：
  第 8–12 帧各一行、每帧空跑一次 flush）；随后 descriptor 放行，子会话仍以 label 打开、无 description，
  12 帧按序各出现一次、无丢帧。**帧数界与那行「held 8 frames」日志在第六轮已整体删除**，本段只作历史记录；
  当前判据见本节末尾的「2026-11-15 回退」段。
  **2026-11-15 第六轮（历史，已随回退删除）：帧数上界删除（真机证伪），catalog 事实只记 name，无 catalog 事实的子会话走 750 ms 兜底**。
  真机三行日志（子会话 `a571658b-…`，8 帧落在 9 ms 内、catalog 晚 3 ms）证明桥的 buffered flush 是一次
  批量：帧数衡量批量大小而非时间，任何小上界都会抢在 catalog 前触发、把行定死成 label。所以
  `CHILD_NAME_WAIT_EVENTS`/`#openIfNameWaitExceeded` 整体删除，**唯一上界是 750 ms 定时器**。
  事实形状（读 rc.3 源码核实）：catalog v3 联合体**必带 `name`**（mode 只有 `continuable`/`external`），
  本地 descriptor 恒 `continuable` 且写 v3+name，caller-delivered external **不建 catalog**——所以
  「catalog 回答这个子会话没有名字」不存在，`#observeCatalogName` 只记 name 并在记 name 时**停掉该子会话的
  750 ms 定时器**（否则 name 已到、行还被别的闸门扣着时会误报兜底）。
  新增假桥 `catalog-after-flush`（一次批量 10 帧 + 3 ms 后 catalog：断言 `title=短名`、`description=label`、
  0 行「name wait is over」类日志——该日志已随帧数界删除，此断言是防回退、当前恒真、10 帧各出现一次）与
  `catalog-name-early-gated`（label 闸门扣着时 name 先到：断言 0 行「has no catalog name」、行仍以
  `title=name`/`description=label` 打开、重复 fact 不重复打名字日志）。`catalog-none` 钉兜底：无任何
  catalog 事实时行必须在根帧**之后**才打开（帧数不是出口）、兜底日志恰好 1 行；`name-bound-gated` 的
  descriptor 延到 850 ms，只钉「兜底到期时仍被 label 闸门扣着 → 日志仍只 1 行、descriptor 到时按 label
  正常打开、12 帧按序无丢」，**不再声称它证明帧数粘性**（帧数界已不存在）。
  **2026-11-15 回退（当前判据，用户决定）**：第二行（短名/路径）被判无价值，等待机制本身才是
  成本，所以整套名字机制整块删除——`title = label`、不带 `description`、不读 `name`/`path`；
  桥不再发 `serverInfo.subagentNames`，`session.child-opened` 不带 `name`/`path`/`listed`，而
  `paseo/subagents` 列表**保留 `name`**（插件 `team()` 的新一代 roster 用它，`row.name ?? row.sessionId`）
  并去掉 `path`。断言随之改反：`catalog-late`/`catalog-after-flush`/`catalog-name-early-gated`
  断言行**立即**以 label 打开、迟到 catalog 事实不改 `title`/不带 `description`、且 0 行名字或
  catalog 日志；`catalog-none` 从「根帧之后才打开、兜底日志 1 行」改成「**根帧之前**就打开、
  0 行等待日志」；`name-bound-gated` 只钉 label 闸门（descriptor 延到 850 ms，放行后按 label
  打开、12 帧按序、0 行名字日志）；`nested` 三级带 `name`/`path` 的 notice 断言三级各自
  `title=label`、无 description、标题互不覆盖；`name-missing` 断言 rc.1 形状无 description、
  非字符串 `name`/`path` 被忽略且行照常打开并出流；`name-only` 断言有 name 无 label → 行
  **无标题**（name 不是标题）、label==name → 只有一行；replay 段断言 `child-A`/`child-B` 与
  冷重放的 `child-K` 都以 label 为标题、无 description。桥侧 `bridge-server-check` 同步改为：
  列表保留 `name`、去掉 `path`，`session.child-opened` 不带 `name`/`path`/`listed`，`initialize`
  不再有 `subagentNames`，非字符串 `name` 只被忽略（不再打 stderr 行），catalog 事实仍按普通
  `session.event` 原样转发（**116 条**）。**动了
  `session.ts` 的 `DshChildSession` 回合状态（`event`/`status`/`#announceTurnStarted`）、
  `#openChildNow`/`replaySubagents` 的标题字段或 `provider.ts` 的 open 顺序/`replaySubagents`
  接线/ready 预算必跑；假桥 `reuse`/`replay-hang`/`nested`/`name-missing`/`name-only` 模式、桥的
  `registerCatalogChild`/`openChild`/`subagents` 列表形状改动同样必跑。**
  **2026-11-14（FIELD-NOTES 106）**：冷启动用例改用**新连接**取得未服务过任何会话的 child（池改成按连接
  常驻后，「关会话 + 睡 12 s」退休不掉它；同一连接内的 reopen 由 adoption 用例承担），并删掉那段 12 s 等待与
  临时诊断块——冷起点变成了代码性质，而不是等待性质；**动了 `provider.ts` 的 `#ensurePoolProcess`（`reused`
  分类）/`#prewarmSpawn`/`#poolPrewarmed` 必跑。**
- `harness/mcp-gateway-guard-check.mjs` — gateway 的 `tool` 参数守卫（`resolveTargetTool`，模块
  私有，所以驱动真实的 `apply()` + `defineTool` 注册路径，用 loopback 假 server 接住本该成功的
  调用）：空串与纯空白、把网关自己的元工具名当目标（含大小写变体、零宽字符、CJK 键盘打出的全角
  写法）或把 `archive_subagents` 当目标、把整个 `mcp_call_tool` 折进另一调的 `arguments`，都必须
  **在请求发出前**被点名拒绝并说出期望形状（被拒的用例不能到达 server）；正常名放行并拿到真
  schema，padding 被 trim 后才转发（trim 是便利不是绕过）；未知但合法的名字保留自己的错误、不与
  守卫的错混成一条（两种失败不能塌成同一句话）；schema 路径与 call 路径共用守卫所以都要守，非
  字符串目标由 schema 拒绝、报错措辞要断言在 schema 上（只断言"抛了且没回显"在守卫被删后仍成立，
  等于覆盖不到那个缺陷）。纯离线，只走 loopback；`@deepseek-ai/schemastery` 与 `dsh-tools` 按
  绝对路径从 DSH 安装目录加载（`DSH_PACKAGES_DIR` 可覆盖）。**动了 gateway 的
  `resolveTargetTool` 守卫或元工具注册必跑。**
- `harness/mcp-gateway-call-check.mjs` — `mcp_call_tool` 的结果投影与取消穿透：`structuredContent`
  保留、文本为空时以 JSON 渲染、`CallToolResult` 的畸形形状（非数组 content、非布尔
  `isError`、task 结果）响亮拒绝、`exec.signal` 贯穿到 HTTP socket / stdio
  `notifications/cancelled`、取消后不投影不落盘。**动了 `dsh-bridge/lib/mcp-gateway.js` 的
  `mcp_call_tool` 结果投影或 `exec.signal` 转发必跑。**
- `harness/transport-frame-check.mjs` — 桥的**入站**分帧器（`dsh-bridge/lib/transport.js` 的
  `#onData`）：一个桥进程服务所有会话，所以这里一次 O(n²) 扫描会卡住全部会话（13 MiB 图片帧
  曾阻塞事件循环 2.2 s）。20 MiB 帧跨数千个 16 KB chunk 逐字节还原、一个 chunk 里的多帧按序
  到达、被 chunk 边界切断的帧重组、空行跳过、`\r\n` 保留 `\r`、尾部残行滞留、畸形行报错后
  后续行仍到达，并用**旧实现当 oracle** 跑随机分块（相等，不是"差不多"）+ 耗时对照。纯模块：
  `transport.js` 只 import `node:string_decoder`，所以直接 require 真实文件而不是抄一份。
  **动了 `#onData` / `#dispatchLine` 或 `#partial` 的分帧机制必跑（含未终止帧上限/溢出语义）。**
- `harness/bridge-server-check.mjs` — 桥 server 本体（`dsh-bridge/lib/server.js`）的只读路径，
  用模块解析钩子把 `@deepseek-ai/*` 映到 DSH 安装目录后**驱动真实类**（假桥只能证明协议形状，
  证明不了 server 自己的副作用；**77 条**）：`usage()` 不得复活已关闭的会话（`closedSessions`
  闸门；重新 initialize 过的与恢复会话的首次查询仍必须创建）、两处归档状态读取失败要**点名
  原因**（服务缺失每进程一行、读取抛错每次一行，策略不变）、`paseo/permission/set` 必须真的
  到达一个方法上（3047948 删了 `setPermission` 却留下 `case`，权限预设从此静默不生效），以及
  **`handleRequest` 的每个 `case` 调用的方法都必须在原型上**——那正是该回归的形状，任何行为
  断言都看不出来。**2026-11-08 新增 5 条（adopted child）**：桥进程重启后，DSH 已有子会话
  （插件 reload 前创建的）不会重发 `subagent/descriptor`/父 `subagent/catalog`；检查记录
  `ctx.on` handler 与 `transport.notify` 帧后断言——读 durable catalog（`paseo/subagents`，插件
  每次 open 都会调）必须顺带登记该 child 并**在目录行带 label 时释放先前被 hold 的 status 帧**
  （修前 0 帧，修后 child-opened+status；**无 label 的 one-shot 子会话不在此修复范围**，仍按 CAP
  语义延后，见 FIELD-NOTES #93「覆盖范围」）、此后该 child 的 `session/event turn/start` 必须
  转发且不重复 announce、重复读 catalog 不重复登记/宣告。**再补 4 条（2026-11-08 收尾）**：
  登记后 0 帧时 `opened` 仍为 false（不提前 announce）、label/mode 传递且 cwd 回退正确（无主会话
  取 server cwd、孙级继承父 entry 的 cwd）、登记循环跳过 archived 行、archived 行不被后续
  catalog 读重新武装（其帧仍 hold）。**2026-11-14 再补 6 条（rc.3 的 name/path，实跑 116/116）**：
  目录行与 `session.child-opened` 两处都必须带 `name`/`path`（有：具名子目录行、child-opened
  同值；无：rc.1 形状两处都**没有该键**、label 照旧）、非字符串 `name`/`path` 被忽略（列表与
  通知都不出现伪值）、子会话仍按 label 打开、**每个 child 每字段恰好一行 stderr**（两次目录读
  不重复打）、且 `subagents()` 第二次读仍 `available:true`。**2026-11-14 第三轮再补 5 条
  （当时实跑 121/121）**：`initialize` 回执的 `serverInfo.subagentNames` 在服务有 `namesOf`/`rootOf`
  时为 true、只有 rc.1 面（`listChildren`/`listDescendants`）时为 false（插件据此决定是否等
  catalog 的 name）、live 子会话的 `session.child-opened` **不带** `listed`、目录登记的子会话带
  `listed:true` 且仍带 name/path、父会话 `subagent/catalog` 事件**原样转发**（name 不被剥掉）。
  **2026-11-15 回退（当前判据）**：名字/路径第二行按产品决定删除，上述断言随之改反——目录行
  **保留 `name`**（插件 `team()` 的 roster 消费 `row.name ?? row.sessionId`）但不再转发 `path`；
  `session.child-opened` 不再带 `name`/`path`/`listed`；`initialize` 不再有
  `serverInfo.subagentNames`；非字符串 `name` 只被忽略（不再打 stderr 行，roster 回退到会话 id）；
  父 `subagent/catalog` 仍按普通 `session.event` 原样转发。删掉能力位 2 条、`listed` 2 条、
  stderr 行 1 条（合计 5 条），并把列表/通知断言改写后**实跑 116/116**。
  **依赖本机 DSH 安装，所以不进 CI**
  （`DSH_PACKAGES_DIR` / `DSH_INSTALL_DIR` 可覆盖，解析失败 exit 2 并打印实际目录）。**动了
  `server.js` 的请求分派或这些只读路径必跑**；**另外，凡动了 `server.js` 的请求分派、会话生命
  周期（`prompt`/`cancel`/`createSession`/`closeSession`）、`listSessions`、持久化读取区段，
  或 `children` 的登记/hold/open（`observeChildSession`/`registerCatalogChild`/
  `holdChildFrame`/`openChild`/`subagents()`）也必跑**（新增断言覆盖 queued plan 双向应用、
  query/cwd 不做窄预过滤、persistence signal/迟到句柄、冷会话创建中 cancel）。
  **2026-11-10 job_output 标题段（返工 2 后实跑 106/106）**：`jobDescriptionFor` 走
  `job/registered`（`toolCall.callId`）↔ `tools/execute`（`exec.callId`）的精确 join——
  同命令两 job 各取各自标题、注册先于描述时惰性解析、注册无 callId 时不回落到命令文本
  （避免串位）；`job/registered` 的 `label` **不入表**（无消费者，留着会被误当回退路径）。
  `pwsh` 只进 join 的 call 表，**不进** jobs pill 的 command 表（pill 行为保持 bash-only）。
  两张 join 表：`session/close` **不删**（Paseo refresh = close 后立即同 id 重开，同进程重放
  要用），随 `#trimSessionRouteTables` 的 500 会话上限回收；每会话上界 500，淘汰优先丢
  **无 job 注册引用**的 call，全部被引用时才按最老淘汰。`withJobTitle` 只给
  `type === 'tool/call'` 且 `name === 'job_output'` 的事件加 `data.jobTitle`（返回副本，**源事件
  不被改**），bash 行/未知 id/坏 JSON 原样通过，`arguments` 的 JSON 字符串形同样解析；
  held 子会话在 flush 时才注入；lookup 抛错按原因锁存 stderr（断言不依赖测试顺序）。
  **重放**两向断言：同进程（表还在）持久化出口与 **live-snapshot 出口**都带标题，新进程
  （无捕获表）保留裸 id，且 log-only 的 `job/registered` 不进入可见重放。**动了
  `withJobTitle` / `jobDescriptionFor` / `observeJobRegistration` / `rememberToolDescription` /
  `history()` 的两个出口 / `#trimSessionRouteTables` / `#forgetSessionState` / `jobs()` 必跑。**
  **2026-11-15 perf-c 再补 27 条（实跑 142/142；三轮先红后绿）**：`paseo/subagents` 的归档血缘与树读取
  不再付全仓价——`sessionPersistence.list()` 一次都不许调（S1：旧桥每次 open 把 2585 份会话日志的
  首帧全解一遍，实测 747–837ms）；缓存命中路径不许再调 `listDescendants`，而树形状的四类变化
  必须让缓存失效：新增直接子代理（父 log 的 `subagent/catalog` 推动父 revision）、新增孙代理
  （子 log 的 revision）、本进程观察到 live `subagent/catalog` 事件（live 父没有 stored revision
  变化，靠 catalog 世代计数器）、以及归档状态——归档**不缓存**，每次从 registry 重算，所以
  「归档根会话后整棵树不再报出」在缓存命中路径上也成立（旧桥在无 header 列表时漏判，本检查先红）。
  另断言归档祖先在 opened root 之上时仍隐藏其子代理、血缘 walk 不需要任何子会话 header（子 header
  读失败也不改答案）、失败读数每次点名（`stat` 抛错）。**动了 `subagents()` 的读取/缓存/归档判定
  必跑**；先红后绿：基线 `server.js` 上 9 条红（122/131），实现后 131/131；第二轮补缓存构建竞态 3 条（假 `stat` 延迟制造窗口），再红 2 条（132/134）后 134/134；第三轮把不变量改成「token 不得晚于 rows」——新增 6 条（外部写者落在读树与 stat 之间的 3 条、close→外部追加→reopen 2 条、正常路径第二次建缓存/第三次命中 1 条），并随语义调整 14a/14f/14g 三次调用口径（净 +9 → 142/142；对 pre-r3 实现红 9 条）。
- `harness/model-route-check.mjs` — 桥的**实时模型/思考档切换**是否真的到达 DSH（0.2.1/0.2.2
  双契约）：DSH 0.2.2 把 `installModelSelection` 改成单参（只装切换提示监听），实际路由由
  `agent.model.select()` 写入 durable `model/selection` 投影；旧桥还传第二参并只改
  `control.selection.current`，于是 `paseo/config/set` 回执成功、下一步仍跑旧模型——静默能力
  丢失（FIELD-NOTES #58 同类：doctor 全绿、功能消失）。0.2.1 仍是两参 + caller-owned ref，
  所以桥必须用 `installModelSelection.length >= 2` 在运行时分流：旧线走两参并继续依赖
  `control.selection`，新线走单参 + `agent.model.select`；live `configSet`/`initialize` 在
  `agent.model?.select` 不存在时只更新 ref（0.2.1），存在时才 select。断言：对已 live 会话
  `paseo/config/set` 必须让 recording agent 的 `model.select` 收到完整新 route（只改内存镜像
  不算通过）、`reasoningEffort:null` 以省略键清空、`maxTokens` 不进 selection 但保留在
  pinned route、`model.select` 抛错时请求必须失败且两处镜像都不更新（不假装成功）、
  `initialize` 的 live 分支经 `agent.model.select` 应用路由且在写路由表之前、`createSession`
  分流两支的源码守卫、**queued→resume**（先 `config/set` 到未物化会话、再用真实 `AgentModel`
  的旧持久 selection 触发 resume，新 route 必须覆盖旧值）、无 `agent.model` 的 0.2.1 live
  路径只更新 caller-owned ref。模块解析钩子驱动**真实** `server.js`（同 `bridge-server-check`）。
  **依赖本机 DSH 安装，所以不进 CI**（`DSH_PACKAGES_DIR` / `DSH_INSTALL_DIR` 可覆盖，解析
  失败 exit 2 并打印实际目录）。**动了 `server.js` 的 `installSelection` / `configSet` /
  `initialize` live 分支 / `createSession` 的 initial route 应用或 DSH 升版后必跑。**
- `harness/session-title-adoption-check.mjs` — Paseo 的 agent title 透传成 DSH session title
  （桥这一半）：Paseo 给自己的 agent 起名（UI 显示的就是它），经 `config.title` → 插件 → 会话的
  `initialize` 帧 → 桥记住并 `sessionTitle.rename()`。DSH 标题服务只从人类 `user` 消息派生标题，
  而 Paseo agent 的首条消息是宿主信封，所以没有透传时 DSH 会话列表显示未命名。断言：`initialize`
  带 title 后**新建分支**与 **resume 分支**都写到 live session（且是同一个 Session 对象）、重开时
  标题相同不重复 append、无 title 不写、非字符串/空串/纯空白 title 忽略而不报错、已有不同标题被
  Paseo 名字覆盖、title 按会话隔离且进程级 `initialize`（无 sessionId）不会命名任何会话、标题服务
  缺失 / `rename` 拒绝只写 stderr 且会话照常打开。模块解析钩子驱动**真实** `server.js`
  （同 `bridge-server-check`）。**依赖本机 DSH 安装，所以不进 CI**
  （`DSH_PACKAGES_DIR` / `DSH_INSTALL_DIR` 可覆盖，解析失败 exit 2 并打印实际目录）。
  **动了 `server.js` 的 `initialize`/`applySessionTitle`/`createSession`，或插件侧
  `provider.ts`/`session.ts`/`dsh-process.ts` 的 title 透传必跑。**
- `harness/bridge-entry-check.mjs` — 桥入口 `dsh-bridge/lib/index.js` 的 `startBridge` 工具
  生命周期接线（模块解析钩子把 `@deepseek-ai/*` 换成 stub，使用 Cordis 4.2 的 `Context.root`，加载**真实**入口）：
  `fs/observed` → `recordObservedFsMutation`、`tools/execute` → `beginFileMutation` →
  `captureFileBeforeTool` 的顺序、`post-execute` → commit/finish、`tools/result` → drop/finish、失败路径；
  另覆盖 `settings/document-updated` → `paseo/settings/changed` 的接线（已暴露 ns 转发、未暴露 ns 不转发、
  effect dispose 后不再转发）与输出失败仅触发一次 `Context.root` 释放；纯离线、无需 DSH 安装。**动了
  `dsh-bridge/lib/index.js` 的 `startBridge` 工具生命周期接线（`recordObservedFsMutation`/
  `beginFileMutation`/`captureFileBeforeTool`/`commitFileTool`/`finishFileMutation`/
  `dropFileTool`/`rememberToolDescription`）或 settings 事件订阅必跑。**
- `harness/assistant-retry-check.cjs` — 同一 `turn/step` 内**重试**的助手文本：DSH 在已经流出
  文本后失败重试，第二个 attempt 从空快照重新增长，而 Paseo 对"不是前缀的快照"的规则是整段
  追加——旧行为把两次 attempt 的文本粘成一行，读起来像模型语无伦次。断言两次 attempt 拿到不同
  item id（首个保持历史的 `assistant:1:1`，第二个 `assistant:1:1:2`）、durable `assistant/message`
  落在**第二个** id 上（答案只出现一次）、逐字复刻宿主折叠规则后最终答案恰好一行、第一个 attempt
  的行仍独立存在、reasoning 同样带后缀。假桥 `DSH_FAKE_MODE=retry` 驱动，下面全是真实插件。
  **动了 `server/timeline.ts` 的 attempt 后缀或桥的 `paseo/assistant-delta` 载荷必跑。**
- `harness/process-crash-check.mjs` — 大帧写向一个**已经死掉**的共享子进程：`stdin.write` 的
  EPIPE 是异步 `'error'` 事件，`#send` 的 try/catch 看不到，没有监听就是 uncaught exception →
  整个插件进程退出 → 该连接上**所有**会话一起断。断言：>256 KB 的帧打给死子进程时测试进程
  没有 uncaughtException、请求**立刻**失败（远早于 120 s RPC 超时）而不是悬挂、失败可见（经
  `onProtocolError` 或 reject，绝不静默丢），并带"子进程活着时同一路径正常"的正对照。
  **动了 `dsh-process.ts` 的 `#start` / stdin 写入、`#failAll`、`#request`/`#pending` 或出站队列必跑。**
- `harness/child-crash-check.mjs` — 共享子进程在**子代理回合中途**死掉：`#exitAll` 只覆盖
  attach 过的根会话，原生子代理不在那张表里（视图在 `DshSession.#children`），而
  `DshChildSession` 原本没有任何失败通道——子代理行会永远脉冲"运行中"、它持有的提问卡永不
  结算。断言：子会话确实在回合中（正对照）、子视图收到点名**子会话 id** 的
  `session.runtime_failed`、根也收到自己的、**子先于根**（宿主把 `runtime_failed` 当该会话的
  终态，后发的会被丢）、子会话不补编一个 `session.turn` 终态。崩溃由脚本自己 `SIGKILL` 假桥
  记录的 pid 制造（不给假桥加场景）。**动了 `session.ts` 的子会话终态或 `dsh-process.ts` 的
  进程退出扇出必跑；回归同时钉住「已完成子会话不被进程退出改写为 failed」。**
- `harness/fake-dsh-bridge.mjs` 的**默认行为变严**：`session/prompt` 现在按会话校验
  `initialize`（文案与真桥一致），漏发 `initialize` 的插件 bug 不再在假桥上一路全绿——`f084c33`
  那个「每个会话都能打开、第一次提问必失败」的缺陷当初就是这么漏过去的。**严格是诚实默认**；
  只有刻意测 `initialize` **之下**协议层的脚本（目前仅 `fake-bridge-multi-check.mjs`）显式
  `DSH_FAKE_ALLOW_UNINITIALIZED=1` opt-out，并在自己的调用点写明理由。另有 `mcp-late` 场景：
  `paseo/mcp/set` 像真桥那样**抛错**（不是回 `mounted: false`），钉住插件把"会话已建好之后
  再设 MCP"失败成 `request.failed` 而不是静默成功。长驻子进程的场景切换用
  `DSH_FAKE_MODE_FILE`（spawn 时的环境已冻结，改 `DSH_FAKE_MODE` 对已在跑的 child 不可见）。
- `harness/source-shape.cjs` — **不是独立检查**，是几个必须读 `.tsx` 源码的检查共用的
  **TSX 结构读取器**：解析 JSX 开标签及其属性，让"这个元素自己测布局""图标按状态与可编辑性
  取色"这类只存在于 JSX 里的接线也能断言。它取代的是按格式匹配的正则——换行、属性顺序、单行
  写法都能让组件仍然正确却让正则变红，误报一次就会把后来的真回归放过去。故意不是通用解析器
  （无嵌套树、标签内注释、属性表达式里的模板字面量），读不出来就**跳过而不猜**（fail closed）。
  **动了它的 JSX/调用读取规则必跑所有 `require` 它的检查**（`grep -l source-shape harness/*`
  看当前集合，别按记忆列名单）。

## 2026-11-03 补齐的登记

本节记录撤回、假桥、真实 profile 和 `p003-*` 的断言与触发条件。
执行顺序和真实 daemon 的使用条件见 [撤回验证](REWIND.md#验证)。

### 撤回链（离线）

- `harness/revert-check.mjs` — 桥的撤回规划与接线：只有 `user/message` + `source.kind="user"`
  才是撤回目标（注入的 user-role 消息永不解析）、区间取自 `session.surface.nodes`（compacted
  或已撤回的消息拒绝）、令牌解析与前置条件、回执形状、文件层、**canary 先于
  `request.completed`**、共享子进程接线；接线部分编译插件后用真实 `DshSession` + 假进程传输
  做行为断言，不是源码正则。provider 级的「共享子进程生命周期」用例在**一次性 `DSH_HOME`**
  下驱动：`#ensurePoolProcess` 起子进程前会先 `#awaitPreviousSharedDsh`，读本 home 的
  shared-dsh 记录；真机上有运行中的 daemon 时那条记录指向别人拥有的活子进程，provider 会
  **正确地拒绝**再起第二个 dsh（防的是两个进程抢同一 profile 的固定端口 →
  `listen EADDRINUSE`），于是假 transport 永远不 spawn、
  断言只会读到 `undefined`。隔离 home 后没有记录、没有等待，用例才真的在测 pool 的
  acquire/attach/release/retire。恢复 `DSH_HOME` 与删除临时目录在 `try/finally` 里：用例中途
  抛错也必须还原，否则后续检查会跑在空 home 上、临时目录也会残留。**动了 `dsh-bridge/lib/revert.js`、`provider.ts`/`session.ts` 的
  撤回分支或 `server.js` 的 revert 事务必跑。**
- `harness/surface-check.mjs` — 重放折叠（`dsh-bridge/lib/surface.js`）：只折本桥撤回缝
  （`user/message` + `source.kind="paseo-rewind"`，含被撤回合的尾随日志事件；空 `system/message` 替换与非本桥旧标记均不折）、
  compaction 替换不折（折了会丢用户已读的对话）、DSH 系统提示维护不折、无法对当前 surface 解析的替换不改变
  任何东西（绝不猜）；另覆盖单节点替换懒索引回归（64 次单点查询阈值后建索引、交错工具结果裁剪、范围替换失效与
  再次超阈值重建、建表/追加/单点替换引入重复 seq 时的首现语义回退、自替换、`-0`/`NaN` 以及 10,000 次批量单点裁剪）。
  **动了 `surface.js` 或 `replayHistory` 的折叠必跑。**
- `harness/file-snapshot-check.mjs` — 撤回的文件层（`dsh-bridge/lib/file-snapshots.js`）：写前
  状态按工具调用捕获、成功才提交；目标之后新建的文件被删、改过的恢复最早 post-target 内容、
  没动过的不碰；从未被编辑工具碰过的 bash/用户改动永不记录；`str_replace_editor` 只认写命令；
  恢复前 rescue；一条路径失败不打断其余；同一路径两次捕获按读到的字节顺序排序（含第一次读被扣住时）。
  **2026-11-07 方案 B：边界重扫 reduce/reconcile 与 114 条断言**（2026-11-07 返工：symlink
  不跟随、旧 journal 排序口径、boundary 判别力增强）：每条人类 `user/message` 对
  journal 已存在路径先 `lstat`、普通文件直接 `readFile`（`O_NOFOLLOW`）后内容比对（最新记录按
  `captureSeq`，旧行按文件序），变化则记
  `origin="boundary"`、anchor=`该消息 seq` 的 pre-image，bash/外部进程对已跟踪文件的改动因此
  进入后续撤回的 pre-image；纯 bash 未跟踪文件仍不处理；非普通文件 / 超 8 MiB / 读失败记
  `skip` → `unrecoverable`。**本轮补的失败面**：读后捕获失败（objects 建不了 / 对象写失败 /
  父身份 realpath 失败）与 journal 写不进都落 skip/unrecoverable 并进回执（不再报「这条消息
  之后没有改动文件」）；损坏对象（截断或同长度哈希不符）不写回用户文件、不产生 rescue；
  写已原子落盘后被判 `isError` 仍落 journal 行（会话关闭路径在 dispose 之后结算）；并发
  `planRestore` 等得到另一个调用者正在结算的关闭快照（R4）；`isError` 变更判定先比长度、
  长度相同才读哈希（R1）。**动了 `file-snapshots.js` 的
  capture/commit/restore/journal/GC/reconcile/trackedPaths 或 `server.js` 的关闭与回执接线必跑。**
- `harness/snapshot-lifecycle-check.mjs` — 捕获序号必须跨进程重启续数：第二个实例接着第一个
  的编号、跨该边界的撤回仍恢复原始 pre-image；并行父子捕获顺序反转仍取最早捕获；失去又拿回
  写者身份的进程重读 `beginOwner` 高水位；旧 journal（无 `captureOrderVersion`）有歧义时
  `planRestore` 拒绝而不是猜，并保留 journal 与备份作为证据。**动了 `FileSnapshots` 的序号/
  所有权或 `planRestore` 的 journal 版本判定必跑。**
- `harness/file-mutation-gate-check.mjs` — 根作用域文件写入闸门：`freeze` 排空在飞写入并挡住
  新写入、释放后按序准入且 map 归零；排队写入被 abort 后不泄漏 waiter；超时的 `freeze` 重开
  准入（否则一次慢写入会永久拒绝该会话后续编辑）；根之间互不影响；同根第二次 `freeze` 被拒
  而不是排队。**动了 `file-mutation-gate.js` 或撤回的 freeze/drain 接线必跑。**
- `harness/factory-ownership-order-check.mjs` — `beginOwner` 的接线：真实
  `PaseoHarnessServer.createSession` 必须在 factory 的 `setup` 里、第一笔捕获之前为会话续读
  journal 高水位，且序号尊重别的进程已推进的高水位（`snapshot-lifecycle-check` 只证明机制、
  证明不了桥用了它）。**依赖本机 DSH 安装，不进 CI；动了 `server.js` 的 createSession 接线或
  `FileSnapshots.beginOwner` 必跑。** **0.2.2 起 `dsh-agent`/`dsh-agent-loop` 的接线在
  `[Service.init]`，离线装配必须走 `ctx.plugin()`**（直接 `new` 是半初始化，第一次 create 就报
  `no agent factory registered`）；0.2.2 起会话在 setup 前已进入 store，所以脚本只断言「agent
  发布前」这条关闭捕获窗口的顺序。
- `harness/rewind-merge-check.mjs` — 父子文件归并（`snapshot-owners.js` / `child-anchors.js` /
  journal 归属）：子与孙都解析到根、断链 fail-open、子编辑落根 journal 且子无自己的 journal、
  独立会话树不交叉、孙锚定在直接父正在跑的回合而不是根最新消息。**动了 `rootSessionFor` /
  `recordDelegatedTurn` / `observeDelegatedTurn` / `snapshotAnchorFor` 必跑。**
- `harness/revert-shape-probe.mjs` — 撤回写本身的真实 DSH 形状（纯内存离线，用本机已装
  `@deepseek-ai/dsh-session`，`DSH_SESSION_MODULE` 可覆盖路径）：空 `assistant/message` 替换
  必被拒（曾导致每次真实 append 抛错）、`system/message` + 空内容 + `sourceEventSeqs` 被接受、
  被撤回合离开 `surface.nodes`/`deriveMessages()`、marker 不进上下文、原始日志只增不删。
  **改了替换事件形状必跑。**
- `harness/replay-fidelity-probe.mjs <session.v4.jsonl.zstd>` — 用真实多帧 zstd 会话日志跑同一
  折叠，按纯 surface 节点独立推导预期重放序列：对完整回放、人类转写与原始 `tool/result` 同时校验事件对象身份、
  `seq` 与顺序一致（排除生效的工具裁剪副本与本桥撤回区间、兼容含无 `seq` 头部或残缺结构的旧日志），并以
  `base.expected` 与目标 `seq` 独立推导合成尾部撤回期望（验证保留无 `seq` 头部、前置事件与撤回缝本身）；
  日志只读，解不开要报错、不静默当空。**动了 `surface.js` 的折叠或 DSH 日志形状必跑。**
- `harness/rewind-e2e.mjs` — 真 `dsh --profile paseo` 的 3 回合端到端（耗 token，默认一次性
  `DSH_HOME`）：替换写入、重放折叠、文件回退、记得 BETA。第 3 回合的答案**只取最后一次 `turn/start` 之后的 assistant 文本**，且**先断言
  答案非空**（空答案算失败：旧写法会把"模型什么都没答"判成"不知道被撤内容"，实测假绿过一次），
  再断言含 ALPHA、不含 BETA；另有一条**注入面**判据：`paseo/history` 里没有任何 `plugin:*` 来源的
  `user/message` 携带被撤文本（没有记忆类插件时自然通过）。克隆 profile 默认按行 id 禁用记忆类
  插件的行（见上一条），首部打印实际禁用了哪些行；`--with-memory` 保留插件、把「被撤文本出现在
  `plugin:memory` 注入行」当**已知缺口的可观察行为**打印出来（不判红）。**动了撤回任一层、要出包前
  必跑；动了取答/注入面判据连 `harness-gates-check.mjs` 的 T05 一起跑。**
- `harness/rewind-merge-e2e.mjs` — 真机父子归并（耗 token）：父写 + 子代理写 → `both` 撤回 →
  两个文件都删、根 journal 两行、子会话无 journal。**动了父子归并必跑。**
- `harness/rewind-native-check.mjs` — 经真实 daemon 的撤回（`agent.rewind.request`，耗 token，
  必须 `--allow-real-daemon`）：被撤消息消失、provider session id 不变、撤回期间无 loading、
  后续回合看不到被撤内容。它走宿主 `agent-manager.rewind()`，桥的离线脚本到不了那一层。
  **改了宿主侧撤回行为后跑，跑完人工核对真机六步。**

### 假桥驱动的插件层回归

- `harness/steer-check.cjs` — 插话回执（假桥 `DSH_FAKE_MODE=steer`）：running 状态先于 prompt
  回执（真 DSH 的顺序）；只有 prompt 结果是 `steer` 且 `turnId` 等于宿主绑定的回合才算送达，
  否则回退取消+替换（复刻宿主 `steerOrReplaceActiveTurn`）；每帧进 `DSH_FAKE_LOG`，断言打在
  协议边界。**本轮 34 条**（2026-11-08 新增 9 条：`cancel-hang` 假桥永不回 `session/cancel`、
  `cancel-reject` 回 error，两种都断言 interrupt **<2 s 拿到 request.completed**（不是 failed）、
  `session/cancel` 恰一次、本地兜底发出与 live turn 相同 turnId 的 `session.turn canceled`；
  hang 释放后的迟到 `turn/end` 不得产生第二个终态；reject 同样无第二终态；`close()` 在断开前
  为运行中回合补发同样的 canceled 终态。取消正常路径的既有断言保留：`session/cancel` 到达、
  无后续输出、终态 canceled、会话存活）。**动了 `session.ts` 的 steer 分支、`interrupt()` /
  `close()` 的终态结算、`dsh-process.ts` 的 `cancel()` 超时或 `provider.ts` 的插话转发必跑。**
- `harness/mcp-injection-check.cjs` — Paseo 注入的 MCP server 必须真的到 DSH：per-session
  `paseo/mcp/set { sessionId, entries }` 帧、HTTP 与白名单 stdio 走 gateway、非白名单 stdio
  仍原生、legacy SSE 按名字拒绝。**动了 `mcpEntries()` / gateway 分派 / `paseo/mcp/set` 必跑。**
- `harness/assistant-stream-check.cjs` — 助手文本流式（假桥 `DSH_FAKE_MODE=stream`）：一步内
  多个增长快照、同 id 且 `messageId` 相同、durable `assistant/message` 落在同一 id、
  reasoning 同样；按 Paseo 自己的两条折叠规则投影后每类恰好一行。**动了流式
  （`agent/assistant-stream` / `paseo/assistant-delta`）必跑；真实端到端另跑 `stream-probe.mjs`。**
- `harness/image-check.cjs` — 图片工具结果（假桥 `DSH_FAKE_MODE=image`）：带 `hostPath` 的图片
  块恰好多出一条 markdown `assistant_message`、路径逐段编码、无 `hostPath` 不出行、过
  `ProviderEventSchema`、`history: "replay"` 重建同一条。**动了图片块翻译必跑。**

- `paseo-plugin/test/question-answer.test.cjs` — 提问卡的两条回答通道、拒绝并停止、待答卡片
  id 唯一化（直载 `server/provider.ts` + `test/register-typescript.cjs`；假 `dsh` 用
  `harness/fake-dsh-bridge.mjs` 的 `live` 场景，不 spawn 真 DSH、不读 profile、不耗模型）。
  **9 条**：多选按问题自己的选项标签读（标签本身含 ", " 不被拆开）、"其他"文字进 `custom`、
  无选项题一律 `custom`、单选标签/文字回归、deny + message 进 `custom`、`uniqueCardId` 四组；
  集成两条用假桥 `DSH_FAKE_LOG` 的请求帧断言协议边界：child 卡 deny+interrupt 只发 child native
  id 的 `session/cancel`、root 卡取消 root、不带 `interrupt` 不产生 cancel 帧。运行：
  `cd paseo-plugin && npm ci && node --test test/question-answer.test.cjs`（已登记在
  `harness/offline-checks.cjs` 的 `pluginTests` 清单里，portable CI 会跑）。**动了
  `server/session.ts` 的 `selectAnswer` / `readMultiSelect`、`resolvePermission` /
  `#interruptAfterDenial`、问题/计划卡 id 生成必跑。**

### 真实 profile / 诊断工具

- `harness/plugin-check.cjs` — 插件层总检（驱动真实插件，无 daemon）：`session.usage` 真实
  计数与 turn id、非文本内容块到达 DSH、不支持的输入类型 `request.failed`（不是
  `request.completed`）。默认一次性 `DSH_HOME`（克隆源 profile），`--allow-real-profile` 才用
  live home；`--self-test` 只验证编译产物加载与图片块翻译。**动了插件层必跑（含真实模型回合，
  耗 token）；改判据后先跑 `--self-test`。**
  **环境坑（2026-11-11 实测）**：本机 live `~/.dsh/profiles/paseo/cordis.patch.yml` 把 webServer
  端口钉成 `44209`，隔离克隆继承该行，于是 harness 自己起的 `dsh --profile` 报 EADDRINUSE、以
  `session.runtime_failed` 收尾（`40/40` 之外的会话就绪超时）。解法：在**一次性克隆**里把
  `port: 44209` 改成 `port: 0`（**不动 live profile**），再以 `DSH_HOME=<克隆>` 跑；
  现成包装脚本 `/tmp/paseo-dsh-orch/push-evidence/run-plugin-check-isolated.cjs <repo>/paseo-plugin/.dbg`。
  改完实测 `40/40 passed`。
- `harness/route-test.mjs` — 逐条路由跑真实回合，按终态分类 WORKS/FAILS/TIMEOUT/CANCELED/
  EMPTY（不按"有没有文本"判），全部 WORKS 才 exit 0；默认一次性 `DSH_HOME`。**动了 catalog/
  路由，或要选模型前跑（耗 token）。**
- `harness/catalog.mjs` — 用 `dsh --profile` 自己报的 catalog 列出 provider / 模型 / 每个模型
  的真实思考档位（诊断工具，读真实 profile，不起回合）。**怀疑「模型列表为空 / 档位不对」时
  先跑它。**
- `harness/probe.mjs` — 不经 Paseo、直接驱动 `dsh --profile paseo` 的 JSON-RPC 端到端：initialize
  → 提问 → 提问卡（`paseo/question`）→ `paseo/plan/get|set` → `paseo/config/set`，帧落
  `frames-probe.jsonl`。**桥单独排障、改提问卡/plan/思考档位必跑（耗 token）。**
- `harness/stream-probe.mjs` — 真实 `dsh --profile paseo` 的流式端到端：多个
  `paseo/assistant-delta` 早于 durable `assistant/message`、快照单调增长、最后一个覆盖全文、
  首帧远早于 durable；默认一次性 `DSH_HOME`。**动了流式必跑（耗 token）。**

### p003 组（真实 DSH 的 approval / projection 契约）

- `harness/p003-live-support.mjs` — **不是独立检查**：p003 组共用的一次性 `base+bridge` profile
  构造器（用你已有的 route/凭据，不写 live profile、不改已装 DSH）。
- `harness/p003-bridge-check.mjs` — 真实桥模块 + 记录型 transport：controller/live projection
  语义（结果与 `AbortSignal` 原样透传、真实 snapshot 语义、不创建 agent/不缓存）、cold read
  关闭观察、projection 失败与取消要响亮、`bridge dispatch` 的键选择与畸形/未知键拒绝、prompt
  注册与 scope、审批 waterfall（外来请求下传、自己的请求回 DSH 词表）、超时/撤回/畸形应答、
  回合取消穿透到反向请求。无 profile/模型调用。**动了 `approval.js` /
  `session-projections.js` / prompt 注册或 projection 读取必跑。**
- `harness/p003-permission-check.cjs` — 真实 `DshProcess` + `DshSession`、只把 stdio 对端换成
  脚本：权限卡的请求-回执生命周期（deny/allow 行为、resolved 计数、超时/取消的响亮失败与
  notice、重复应答、会话关闭时在飞权限卡的结算）；不起模型/daemon。**动了权限卡翻译或
  `respondToPermission` 的接线必跑。**
- `harness/p003-approval-preflight.mjs` — 真 DSH + 无害模型调用：断言 `approval/asked` →
  `approval/decided` 的真实配对与拒绝路径，且 `never` 策略绕过 answerer。**耗 token；动了审批
  接线后跑。**
- `harness/p003-live-check.mjs` — 真实插件 + 真实 DSH + 配置的模型：per-session systemPrompt
  到达模型且 A/B 隔离、取消撤回真实审批后会话仍可用、真实 workflow/goal 行快照、后台工作流
  跨回合、重开后重放同一终态、冷 projection 读取（含未知键拒绝）、所有事件过
  `ProviderEventSchema`（一次性 profile/session 状态）。**耗 token；改了 activity 投影/
  持久化/事件形状必跑。**

### 本轮新增（2026-11-03）

- `harness/doctor-live-check.mjs` — 真 `dsh` 的 doctor 契约回归（DLV-01/02/03）：一次合规安装
  + 每个缺陷（凭据缺 `version: 1` / 0644 / 非法 ref 名、补丁 `name` 写错被 DSH 跳过、profile
  缺 `package.json`、`bundles` 不含桥）都断言 doctor 的判定与退出码，并用
  `dsh --profile <p> --dump-config` 与 DSH 自己的 `parseCredentialsDocument()` 交叉验证夹具就是
  它声称的形状。**真 DSH、不耗 token、不碰 daemon、不写真实 `~/.dsh`；不进 CI**（CI 没有 DSH
  安装）。动了 doctor 的 profile/补丁/凭据检查或 DSH 升版后必跑。
- `harness/dsh-binary-check.mjs` — 显式 `DSH_BINARY` 不可用时不得静默回退到 PATH 上的 `dsh`：
  不存在的路径、不可执行的文件、目录都让 `start()` 点名失败且**不 spawn**；未设置时保持历史
  行为（`spawn("dsh")`）；有效路径逐字使用（阳性对照）。编译插件后把 `child_process.spawn`
  换成记录器，红态（回退）也不会真起 `dsh`。**动了 `resolveBinary()` 或 `DSH_BINARY` 语义必跑。**
- `harness/subagent-history-check.cjs` — 子代理 `paseo/history` **抛错**必须与
  `available:false` 对称：发「子代理历史读取失败」notice、丢掉回放窗口内为该子会话缓冲的帧
  （判据是第二次成功回放后那帧不出现；同一帧正常回放的行 `REPLAYED-H` 必须出现，否则"没出现"
  可能只是回放没跑）。真实 `DshSession` + 假 `DshProcess`，不 spawn、不连 daemon、一次性
  `DSH_HOME`。**动了 `session.ts` 的 `replaySubagents` 失败分支必跑。**

上面清单之外还有四个容易被当成同类、其实不是的：`harness/tools.mjs`（真 `dsh` 的工具目录
转储）、`harness/subagent-live.mjs`（实机子会话可见性）、`harness/fake-dsh-bridge.mjs`
（上面几个假桥脚本共用的 scripted 替身，不是独立检查脚本），以及
`harness/session-calls.mjs`——**诊断工具，不是回归**：它读 `$DSH_HOME/sessions` 下的会话
日志，把每个 `tool/call` 的参数**键**与同一会话里 `request/header` 真正下发给模型的 schema
做 diff，报出未声明的键并以 `exit 1` 结束；有调用查不到 schema（或参数不是 JSON）时
`exit 2`，不把"没检查"当干净。用来回答"我到底发出去了什么"：界面和模型读到的
转写都是渲染，不能当证据。它刻意绕开两个坑——会话日志是**多帧** zstd
（`zlib.zstdDecompressSync` 只解第一帧，会把 1.6 MB 的会话读成 172 字节的头部），以及
**绝不静默跳过**解不开的文件。用法：`node harness/session-calls.mjs --list` /
`--latest` / `--session <id>`，可再加 `--tool <name>`、`--raw`。

## 目标（goal）链（2026-11-03）

五个脚本覆盖 goal 的三层：桥的 `paseo/goal`、插件的两个 RPC 与 pill 数据层/面板渲染、时间线续跑行。
设计见 [GOAL.md](./GOAL.md)，摸底见开发期的 `goal-survey.md` A–F 节（不随仓库分发）。
断言数均为回填时实跑值。

- `harness/goal-bridge-check.mjs` — 桥的 `paseo/goal` 读取路径（真 `PaseoHarnessServer` +
  假 `goals` 服务；不 spawn `dsh`、不读 profile、不起模型），**15 条**：live agent 的
  `GoalView` 原样透传（含 `activation`）、无目标 `{goal:null}` 而不报错、`goals` 服务未挂载
  **抛带说明的错误**（插件据此判终态 `goal_unavailable`）、未知/未打开会话保留
  `requireSession` 错误且**不物化会话**、`handleRequest('paseo/goal', …)` 真的被 dispatch。
  **依赖本机 DSH 安装**：按 `bridge-server-check` 的方式从全局安装解析 `@deepseek-ai/*`
  （`DSH_PACKAGES_DIR` / `DSH_INSTALL_DIR` 可覆盖；没有 DSH 的机器 exit 2，不进 CI）。**动了
  `dsh-bridge/lib/server.js` 的 `paseo/goal` 或 dispatch 必跑；改桥后先重生成内嵌桥
  （`node paseo-plugin/scripts/generate-bridge-assets.mjs`）再跑 `bridge-assets-check.mjs`，
  否则真机检查跑在旧桥上假绿。**
- `harness/goal-pill-check.cjs` — goal pill 与行式面板的**数据层与 UI 规则**（**323 条**；假订阅
  宿主 + 假目录页，不 import React/host；2026-11-11（0.16 订阅改造）：
  - **订阅控制器**一节（`client/agent-subscriptions` + `projectGoalAnswer`）：首答发布、同答案不
    重发、phase 变化与 `goal=null` 各自发布；**瞬态失败保持上一状态**（不发布、不摘 pill、不释放）；
    终态码摘 pill 并释放、再推送不重读、upsert 不重开、新 snapshot 重建；只注册本 provider 且
    有 workspace 的 agent；**upsert 把整条 agent（含 metadata）交给 pill**；snapshot 只移除离开的
    agent、`drop` 移除。
  - **"seen" 换到 agent metadata**（`shared/pill-metadata` + `client/seen-metadata`）：无 metadata
    → 可见；观察到 `dsh.goalSeen` → 隐藏；错类型/空串不算签名；确认关闭先入内存再写
    `paseo.agents.ref(id).setMetadata`；写入回声不算可见变化；过期 snapshot 不改可见答案（pending
    优先）；写失败一条 console 且本会话仍隐藏；两次关闭按调用序写；移除/`dispose` 不抹掉已读键。
    源码钉：唯一写点在 `advanceSeen` 的 confirmed-close 分支、目标键走 agent 记录、pill 不再碰
    plugin settings、轮询/控制器模块不写、`index.server.ts` 不再注册 settings 且服务
    `goal.snapshot`、`goal.control` 成功后 `goalFeed.refresh`。
  - 纯规则不变：五态可见性/label/tone、`goalSeenKey`、面板几何、facts 行、运行环真值表、编辑页
    草稿/键盘/高度、`goalPanelNext`、目标/后台两颗独立 pill 与入口源码钉、popover 关闭是
    confirmed-close。
  - **节拍断言已搬走**：原来的"轮询节奏与 jobs 逐字一致"一节（`LIVE_POLL_MS`/退避/抖动/首抖）随
    计时器移到 `harness/pill-feed-check.cjs`（服务端 4000/30s/20%/2000）。
  **跑了 `npx tsc -p ../harness/goal-pill.tsconfig.json` + `.dbg-goal` 后 `node goal-pill-check.cjs`。
  动了 `client/goal-polling.ts`、`client/goal-popover.tsx`、`client/goal-pill.tsx`、
  `client/goal-running.tsx`、`client/deepseek-mark*.tsx`、`client/seen-metadata.ts`、
  `client/seen-close-gate.ts`、`client/agent-subscriptions.ts`、`shared/goal.ts`、
  `shared/pill-metadata.ts` 或 `client/locale.ts` 的 goal 表必跑。先红后绿证据：
  `/tmp/paseo-dsh-orch/push-evidence/mutation3-goal.log`（丢掉 pending 优先 → 2 红）。**

- `harness/goal-popover-render-check.cjs` — 面板的**渲染行为**（**269 条**；用 esbuild 现编真实
  `contributeGoalPill` / `contributeJobsPill` / `contributeTeamPill` + `makeGoalPopover`，经
  react-native-web 渲染进 jsdom，`HOST_APP` 提供 react/esbuild/jsdom）：目标的编辑/保存/清除/
  Esc/IME/防误触、关闭是 confirmed-close、两颗/三颗 pill 各按自身规则显示、目标徽标几何。
  **2026-11-11（0.16 订阅改造）**：假宿主改为**推送式**（`client.subscribe` + `pushAll()`，不再有
  轮询等待）；`makeGoalPopover` 不再收 `refresh` 回调（控制成功后由服务端 `goalFeed.refresh`
  重读，"保存后仍请求一次读取"的断言改为"只发一次 control 调用"）；并**修正两处过时断言**——
  它们早于 2026-11-10 的 jobs 可见性反转（FIELD-NOTES #97），仍期待「registry 读不到时 jobs pill
  可见」，现按现行规则断言隐藏 + 隐藏槽静态 mark；另把"结算后又以同一 id 复活"的场景改成**新
  job id**（结算闩锁按 DSH 真形状投影，同 id 不应复活）。**动了 `client/goal-popover.tsx` /
  `client/goal-pill.tsx` / 任一 pill 的入口或订阅接线必跑；未设 `HOST_APP` 时按脚本自身约定
  exit 2（incomplete）。**

- `harness/goal-server-check.cjs` — 插件侧 `goal.snapshot` 订阅与 `goal.control` RPC + `currentTask`
  （**41 条**，含 4 条跨层
  断言；真实插件 + `fake-dsh-bridge.mjs`，一次性 `DSH_HOME`，不 spawn 真 `dsh`）：无会话=
  准确空答案（`available:true, goal:null`）、`GoalView` 只映射绘制字段外加 `id`/`revision`（完成态已读键，透传）、
  时间戳不泄漏、`blockedReason` 透传、四码分级（含真实桥 unknown-method 文案 →
  `bridge_too_old`）、`goal.control` 走命令注册表（`name:"goal"` + DSH 参数语法）、DSH 拒绝变
  `ok:false` 原文、空 edit 不发帧；**+8 条 `currentTask` 三态**：有 `in_progress`（合并进
  `GoalState.currentTask` 且 trim）/ 无 in_progress / `todos:null` / 投影 key 缺失 / 老桥无
  `projections` 方法 / 真实读失败（字段缺省 + 一次性 stderr，goal 读取不受影响）；跨层断言
  逐字比较「桥的缺失服务文案 / 插件常量 / 假桥常量」三方。运行：从仓库根
  `node -e "require('./harness/plugin-build.cjs').buildPlugin({dir:'.dbg',quiet:false})"`
  编译插件到 `paseo-plugin/.dbg`（会复制 `server/*.mjs` 并写好 CJS `package.json`），
  再 `cd paseo-plugin/.dbg && node goal-server-check.cjs`。
  **动了 `server/provider.ts` 的 goal/`currentTask` 读写、`server/session.ts` 的
  `goal()`/`currentTask()`/`controlGoal`、`server/dsh-process.ts` 的 goal 分级与
  `currentTask`、`index.server.ts` 的 goal handler 或桥的缺失服务文案必跑。**
- `harness/goal-timeline-check.cjs` — 自动续跑轮次行**实时与重放是同一行**（**6 组断言**；
  真实 `DshSession` + 假进程传输，`plugin-build.cjs` 自编译到 `.dbg-goal-timeline`）：实时
  路径出 `tool:goal:round:<goalId>:<round>`（name `goal_round`、completed、文本是 locale 的
  「第 N 轮」半段、无 body、无 revertToken）、`replayHistory()` 重放深相等的同一行且不为它出
  `user_message`、人类消息照旧重放、行落在自己的 `turn:history:<turn>` 区间、子会话实时/重放
  同样出这一行、同一轮幂等且不同轮次 id 不同。**动了 `server/activity-timeline.ts` 的 goal
  轮次行、`server/session.ts` 的 `user/message` 来源过滤（两条重放路径）或
  `server/locale.ts` 的 `goalRound` 必跑。**
- `harness/goal-tool-rows-check.cjs` — 时间线里的 goal 行（真实 `TimelineBuilder` →
  宿主 `ProviderEventSchema` → 客户端 `toolCallData`，按宿主 `turnId + callId` 合并；
  `plugin-build.cjs` 自编译到 `.dbg-goal-tool-rows`）：状态行名 `goal_state`、标题「目标状态」、
  全时间线只有模型真实的那一行叫「查看目标」；`get_goal`/`update_goal` 成功结果是 DSH
  `goalDetail` 字段卡（objective 作行头、等待继续 / 受阻原因 / 没有目标）；解析不了的结果原样
  留在 body；失败调用不出卡；`metadata.errorCode` 过宿主 schema 仍在，已知码给中文短句与解释、
  `error` 仍是 DSH 原文，未知码（含 `constructor`）不给人话。夹具复刻一次真实会话；第一个参数可
  给一份解压后的真实 `session.v4.jsonl` 另行重放（路径只在命令行上）。运行
  `node harness/goal-tool-rows-check.cjs [log]`。**动了 `server/activity-timeline.ts` 的状态行、
  `server/timeline.ts` 的 `#toolResult` metadata、`client/tool-call-data.ts` 的 goal 卡 / 失败码、
  `client/locale.ts` 的 `goalCard` / `toolLabels.goal_state` 或 `index.client.tsx` 的
  dsh-tool schema 必跑。**
- `harness/goal-state-order-check.cjs` — 目标状态行排在引起它的 `/goal` 命令行**之后**（**6 组
  断言**；真实 `DshSession` + 假进程传输，`plugin-build.cjs` 自编译到 `.dbg-goal-state-order`）：
  实时路径 `/goal` 行紧接着状态行；`replayHistory()` 的 goal 行顺序与实时逐个相同、状态行深相等；
  被 compaction 认领（命令行被丢掉）的命令里的 goal 变化仍出状态行；日志停在括号中间时
  `settleRunningTools` 放出状态行且幂等；括号未关时先出的别的行不会越过暂存的状态行；失败的命令
  也放出它。运行 `node harness/goal-state-order-check.cjs`。**动了 `server/timeline.ts` 的
  `consume` / `#heldGoalRows` / `settleRunningTools`、`#commandRun` / `#commandDone` 或
  `server/session.ts` 的重放循环必跑。**

## 团队（team）链（2026-11-04）

设计见 [TEAM.md](./TEAM.md)。三个新脚本 + 两个既有脚本的团队段；断言数为回填时实跑值。

- `harness/team-server-check.cjs` — 插件 `team.snapshot` 订阅（假桥 `team` 模式 + 一次性 `DSH_HOME`）：只读 `agentTeam`
  这一个 projection key；无会话 / `null` / `migration-required` / 缺键 → `team: null`；无 `paseo/projections` → 终态
  `bridge_too_old`；未知 key → 终态 `team_unavailable`（且插件前缀与桥源码逐字一致；**rc.3 上 agent-team 服务加载失败、
  投影因此不存在时也是这一条**，不是瞬态 `rpc_failed`）；未知会话 → `session_missing`；
  其它抛错与形状不符 → `rpc_failed`（不清空成空看板，混合形状 `{members, enabled}` 同样红）；DSH 字段原样；
  **`running`**：空闲根的 Lead 为 false、未托管队员无此键、托管中队员回合未结束为 true、已结束为 false、失败成员无此键。
  **两代形状**（2026-11-14，2026-12-16 对齐 DSH 0.3.0-rc.2 / `037c361`）：`dsh-agent-team` 的 `{enabled, tasks}` 也解析，成员来自假桥脚本化的 `paseo/subagents`
  （`DSH_FAKE_SUBAGENTS_FILE`）——DSH 侧 `TeamTaskBoard.resolveAssignee` 经 `listDescendants` 过滤 `kind !== 'diagnostic' && mode === 'continuable'` 并使用 `member.path`，
  本桥 `#archivedClassifier` 与插件在此基础上补充排除 `archived: true`（含直属与嵌套）并对缺少 `path` 的行提供 `name ?? sessionId` 兼容兜底；
  用例覆盖多级斜杠路径、不同分支同名按全路径去歧义、无 `path` 兼容夹具与无名父节点下 `name` 回退、缺名退回 `sessionId`、直属及嵌套 `one-shot`/已归档/非 `continuable` 过滤、`label` 作 description、不编 `phase`、`running` 仍按本进程托管的子会话叠加、`enabled: false`
  是正常答案、目录读失败/抛错是瞬态 `rpc_failed` 而不是「0 名成员」。**目录读有门控**（2026-11-14 第二轮）：
  `enabled: false`、`enabled: true` 但无任务、`tasks` 畸形都不发 `paseo/subagents`（用脚本化目录在被调用时抛错证明
  「没发」），有任务时恰好发一次；理由是避免无看板会话承担周期性目录读取开销（现为带缓存的 `listDescendants` + 懒读祖先，见 FIELD-NOTES 109）。编译同 `goal-server-check`（`.dbg` + 拷入本脚本与
  `fake-dsh-bridge.mjs`）。**动了 `server/{dsh-process,session,provider}.ts` 的 team 部分、`shared/team.ts`、
  `dsh-bridge/lib/server.js` 的 `paseo/subagents` 或假桥 `team`/`paseo/subagents` 必跑。**
- `harness/team-pill-check.cjs` — `client/team-polling.ts` 纯规则 + 订阅适配 + "seen" 元数据
  （**224 条**；2026-11-14 补 rc.3：可见性多一道 `enabled` 门（关掉团队即便有历史任务也不亮 pill）、
  两代投影 union 的契约（旧 `{members, tasks}`、新 `{enabled, tasks}`、混合形状必须不解析）、
  无 `phase` 成员的未知态、负责人 `ownerName ?? ownerId`；2026-11-11（0.16 订阅改造）：纯规则（可见性只看任务、`teamCompleteSeenStep`、
  成员 chip、负责人标记、任务 mark/分组、facts 字段、错误码契约）不变；**适配层改为订阅**——
  DSH agent 注册并开一条订阅、好答案发布看板、瞬态失败不发布不摘、终态码摘并释放、agent 更新把
  整条（含 metadata）交给 pill；**"seen" 换成 `dsh.teamSeen` agent metadata**——无签名看板可见、
  观察到签名隐藏、工作进行中/新 revision 不受影响、确认关闭先内存后写 agent、回声不算可见变化、
  另一窗口的关闭算变化、写失败一条 console 且本会话仍隐藏、移除后仍记住；源码钉：唯一写在
  confirmed-close 分支、`client.subscribe(teamSnapshot…)`、不再碰 plugin settings、
  `index.server.ts` 服务 `team.snapshot` 且不注册 settings、状态不是 seen 信号。
  **跑了 `npx tsc -p ../harness/team-pill.tsconfig.json` + `.dbg-team` 后 `node
  team-pill-check.cjs`。动了 `client/team-*.ts(x)`、`client/seen-metadata.ts`、
  `client/seen-close-gate.ts`、`client/agent-subscriptions.ts`、`shared/team.ts`、
  `shared/pill-metadata.ts` 必跑。**

- `harness/team-popover-render-check.cjs` — 真实 `TeamPanel` / `makeTeamPopover` 经 react-native-web 渲染进 jsdom（**93 条**）：
  分区与分组顺序、已完成默认折叠且原地展开、被阻塞任务不在可开始、不画逐个成员行、标题行（鲸鱼 +「DeepSeek」+ 队员数 + chip，0 队员不写「0 名成员」，chip 18px/4px 圆角/无边框，失败红底首位，运行态缺失只剩完成 chip，0 不出，四个隐藏量宽副本）、负责人运行环与「已停止」（列表与详情页）、进行中标题的已停止计数、10 个任务负责人全部已停止、
  facts/警告、描述两行多行截断、详情页（返回行、字段、完整描述保留换行、返回回列表）、空看板、只有 Lead、failure 首行红字、
  只读（按钮只有任务行与折叠行）、容器订阅 store 重绘、关闭时上报最后一块看板（seen 信号）。**需要 `HOST_APP`**，未设 exit 2。**动了 `client/team-popover.tsx` / `team-pill.tsx` 必跑。**
- `harness/tool-call-check.cjs` 团队段（399 → **459**；2026-11-14 补 rc.3：`list_agents` 的 `{name,status,description}`
  路径行（根行不算队员、混合形状退回原始 JSON）、`team_task_*` 工具的 `owner` 键、`send_message`/`interrupt_agent`
  的 `{agent}` 参数与渲染回执）：`team_task_get/create/update/list` 字段卡、update 动作词（未知原样）、
  list 计数与筛选词、`nextCursor`；**任何形状不符都保留原始 JSON**（非 JSON、多键、少键、deleted、列表坏项、列表多键）；
  失败行不画卡，已知 DSH 原文中文进 `errorShort`/`errorHint`、原文保留在 `error`，未知句不翻、非团队工具不过团队表、英文不翻。
- `harness/locale-check.cjs` 团队段（505 → **661**，L2 的 `toolCards` 段再 +46 → **707**，2026-11-05 jobs 表：+`pillLabel` 3 条、删 `liveLabel` 并断言其不存在，净 −1 → **706**；2026-11-07 当前 **762**）：`team` 表中英键一致、非空、不互抄；成员词与分组词逐字；未知成员词不是运行中/空闲；`toolCards` 同口径（字符串叶子键集/非空/不互抄、6 个 formatter 键一致且中英不同、状态词与回执句逐字）；
  拒绝句译文表（含 `Error:` 前缀、未知原样）；**读本机 `dsh-experimental-agent-team/lib/index.js` 的每个 `TeamError` 字面量，实例化变量后确认都有中文**
  （找不到包时 NOTE，`DSH_AGENT_TEAM` 可覆盖路径）。

## DSH 配置透传链（2026-11-05）

第三方插件的简单布尔开关从 DSH 运行时透传到 Paseo 会话配置菜单（`ProviderConfigState.settings`
的 `select` 行，`on`/`off` 两个选项；桥协议仍是 boolean）。范围与语义见 README「DSH 配置透传」。
断言数为回填时实跑值。

- `harness/settings-bridge-check.mjs` — 桥的 `paseo/settings/list|set`（真 `PaseoHarnessServer` +
  假 `settings`/`configEditor`/`loader`+`pluginPackages`；不 spawn `dsh`、不读 profile、不起模型），
  **52 条**：生产过滤（第三方单字段布尔表单，以及新版 `dsh-unrestricted` 的 `enabled` 主开关；官方/
  其他多字段/非 boolean/dict/缺值/整 schema boolean/`cordis:` specifier/非整数 revision 全部排除，
  另含 `simpleToggleField(form, fieldName)` 正反例、`moduleName` trim 与 `dsh-unrestricted` 缺或非
  boolean `enabled` 跳过）、
  主开关写入保留其他字段，写其他字段被拒绝、标题以语言字典原样透传
  （`meta.title` 的 `{en,zh}`，桥不选语言；无 metadata 时不出 title，由插件回落模块名）、
  `include:` 前缀 entry id 匹配、`configEditor.configuration()` 一次 list 只调一次、无 settings 服务
  → `{available:false,items:[]}` 且写请求 `settings_unavailable`、写路径带 ns/path/value/revision、
  成功后重新 describe 回读、stale revision → `conflict`、未暴露 ns/path → `not_found`、非法写 →
  `invalid_request`、`expectedValue` 与当前值不一致 → `conflict` 且 0 次 mutate、缺省时仍走 revision、
  `settingsNamespaceTracked` 只认已暴露 ns、`handleRequest` 每个 case 都有对应方法、两个 RPC 真的被
  dispatch。**依赖本机 DSH 安装**（同 `bridge-server-check` 的解析方式；`DSH_PACKAGES_DIR` /
  `DSH_INSTALL_DIR` 可覆盖，没有 DSH 的机器 exit 2）。**动了
  `dsh-bridge/lib/settings-discovery.js`、`server.js` 的 settings 段或 dispatch 必跑；改桥后先
  `node paseo-plugin/scripts/generate-bridge-assets.mjs` + `bridge-assets-check.mjs`。** 夹具用真实
  schemastery `toJSON()` 的 `{uid,refs}` 线格式（不是 plain `{type,dict}`）：原始线格式必须选不出、
  `new Schema(wire)` 必须选出——这是「真实格式下菜单静默为空」P0 的回归门；另断言 `describe()`
  收到的 options 带 `redactSecrets:true`、`revision` 必须是有限整数（NaN/浮点转红）；服务 API
  漂移门（补契约检查看不见 `ctx.get('settings')` 的盲区）：`import('@deepseek-ai/dsh-settings')`
  后 `SettingsForms.prototype.describe/mutate` 仍是函数、`SettingsConflictError` 仍存在；
  **`available:false` 早退清空已暴露 ns**（无 settings 服务与 `describe()` 抛错两条早退都要清）：
  `settingsNamespaceTracked` 在不可读之后不再为旧 ns 返回 true（否则还会为已不显示的行走
  `settings/changed` 转发）。
- `harness/settings-passthrough-check.cjs` — 插件侧（假桥 `DSH_FAKE_SETTINGS_FILE` 脚本化
  `paseo/settings/list|set`，`DSH_FAKE_SETTINGS_TRIGGER` 模拟 DSH Web 界面改同一个 profile 开关，
  `DSH_FAKE_SETTINGS_FAIL_FILE` 脚本化写失败），**71 条**：list 变成 `session.config` 的
  `controls` 行 + `providerOptions` 值（Paseo 0.16 的成对形态；旧的 `settings` 数组不再上报，
  同一条断言里钉住这一点：control key `dsh:<ns>:<path>`、label=插件显示名字典按本进程 LOCALE
  选、`providerOptions[key]` 为 `on`/`off`、choices 为纯「开启/关闭」词（设置名在行 label 上，
  option 不重复）、描述写明全局）、configure 在 `changes.providerOptions` 里发 `on`/`off` 时桥
  收到 `paseo/settings/set {ns,path,value(boolean),revision,expectedValue}`、回执值重新发布为
  select 值、同值不写、**`null`（上游语义「回到 provider 默认」）不写、只 log 一行、回发运行时
  值为准**、
  **旧 agent 的 boolean 回传兼容**（同值不写、异值仍按 boolean 写、随后 select 值继续可用）、
  `paseo/settings/changed` 后**所有**打开会话都重发新值（且整个通知只 `list` 一次，不是每会话
  一次）、无 settings 服务不出行且桥给的 reason 只 log 一次（latched，第二次 open 不重复）、
  **有 settings 服务但无合格行（`{available:true,items:[]}`）同样不出行，且不误报
  「unavailable」**（两种状态原因不同）、
  冲突/不存在/无服务三种码各自的中文文案且 provider 重发真实 config、**新建面板值挂起到首次
  prompt 才写**（open 时 0 次 set、prompt 前写、回执值发布；select 值与旧 boolean 两种 pick 都
  覆盖）、**写失败出时间线 warning 且 prompt 照发**、**未 prompt 就关闭（草稿）不写**、**resume
  带旧值不写、不发 notice、daemon stderr 一行**、**resume 的 select 值与运行时一致时不误报
  divergence**、`dshSettingLabel` 中英与回落、`dshSettingSelectValue` / `dshSettingBooleanValue`
  的投影与归一化（`on`/`off`/boolean 都认，其它值拒绝）、option label 是纯 on/off 词（不拼设置
  名）、失败文案保留
  桥原文、服务端 locale 中英表（描述含「全局生效 / 影响本机所有 DSH 会话」、`on`/`off` 词条
  （开启/关闭、On/Off）、4 个错误码非空且中英不同、
  pending warning 标题、非预期值文案点明菜单只提供开启/关闭）、**子会话只读**（原生 subagent 会话
  不出 `dsh:` 行，对它 configure 被拒）、**pending 失败 warning 的本地化**（zh 下 description
  含「创建会话时选择的 DSH 全局开关未能写回」，另起一个 `DSH_PASEO_LANG=en` 子进程跑同一失败
  场景，断言 description 无任何 CJK 字符/全角标点且为英文原意——LOCALE 在模块加载时定死，英文
  文案只能这样端到端验证；同一 en 子进程还断言 select 行 option label 为
  `On`/`Off`（无 CJK）、configure 的两条失败文本无 CJK：非预期值的
  `received an unexpected value ... On/Off` 与桥拒绝的 label+分隔符+错误码文案）、**刷新读取的
  第一个会话失败不影响其它会话**（给 `DshSession.readDshSettings` 打一个只对首个会话抛错的补丁
  → 其它打开会话仍收到 `session.config` 新值；全部失败时只写一条 stderr，含
  `failed for every open session`——快速原型里 `#refreshSettings` 固定读 `sessions[0]` 会整次
  丢弃刷新）。跑法只有一种：先从仓库根把插件编译进 `paseo-plugin/.dbg`（用
  `node -e "require('./harness/plugin-build.cjs').buildPlugin({dir:'.dbg',quiet:false})"`
  构建，它复制 `server/*.mjs` 并写好 CJS `package.json`），再**从仓库根**跑
  `node harness/settings-passthrough-check.cjs`——它 require `paseo-plugin/.dbg/index.server.js`，
  假桥从 `harness/` 取，无需拷贝。在 `.dbg` 内部跑不行：脚本按 `__dirname/..` 定位 `dsh-bridge/`，
  从 `.dbg` 会指到 `paseo-plugin/dsh-bridge`（V-P3）。**动了 `server/{dsh-process,session,provider}.ts`
  的 settings 段、
  `locale.ts` 文案或假桥 settings 支持必跑。**
- `harness/plugin-check.cjs` 真机段：真实 profile 克隆（`prepareDshHome` 的一次性 `DSH_HOME`）里
  打开会话后断言 `paseo/settings/list` 的 `available:true`（唯一能证明 profile 真的组合了 settings
  服务的检查），用 select 值 `on`/`off` 把第一个第三方布尔开关写到反值 → 断言 `session.config`
  的行是 `select`、option 值为 `on`/`off` 且 option label 精确等于本进程 locale 的
  `On`/`Off`（从编译产物的 `server/locale.js` 取，不写死语言）、与重新 `describe()`
  的回执（boolean）一致 → 再开第二个会话断言同值（全局语义）→ 写回原值（隔离克隆保持干净）。
  **「本机应该有哪个开关」是显式期望，不写死插件名**（这个仓库给别人用）：设置
  `PASEO_EXPECT_DSH_TOGGLE=<ns>[,<ns>]`
  （settings namespace，如 `unrestricted`）时，list 里缺任何一个就**转红**（静默空菜单）；未设置
  时，profile 有合格行就跑写入往返、没有就打印 skip 原因（并提示该变量）。**耗 token（真实模型
  回合）**；跑前先 `bridge-assets-check.mjs`。

## 空闲回收否决链（2026-11-19）

Paseo 回收空闲会话前会问 provider「现在释放运行时会不会杀掉 DSH 里还在跑的工作」
（`session.can_stop_runtime`）。这条链横跨桥与插件两层，而且答错的代价是**杀掉用户的后台任务**：
答 `canStop:true` 但实际有 job/子代理/提醒在跑 = 静默丢工作；答不出来 = Paseo 保留运行时（安全）。

- `paseo-plugin/test/runtime-activity.test.cjs`（**纯离线**，不需要真实 DSH profile，不耗 token）：
  - `dsh-bridge/lib/activity.js` 的 `runtimeActivity`：root 只问自己 + 子代理子树（不是整个进程，
    见 FIELD-NOTES 112 的 fork 差异）、child 只问子树、live child 用会话 header 补父链、
    环结束、未知 kind 也算活动、缺 waterfall / 缺 agents registry / 非数组答复一律抛错；
  - 桥 `paseo/activity` 分发表（root/child 答案、`unknown session`、缺 sessionId）——需要已安装的
    `@deepseek-ai/dsh` 提供内部包解析，**没装 DSH 时该用例 skip**，其余照跑；
  - `DshSession.canStopRuntime`（假 process 注入）：无活动→true、有 job→false 且日志点名、
    child 的 job 按 child 原生 id 阻止 root、桥抛错→拒绝、已关闭→true 不问桥；
  - `DshChildSession.open` 的 `session.opened.capabilities` 含 `session.can_stop_runtime`；
  - 真 provider 连接 + 假桥：协商到能力位、未知会话只回 `request.failed`。
    跑法：`cd paseo-plugin && node --test test/runtime-activity.test.cjs`（已登记在
    `harness/offline-checks.cjs` 的 `pluginTests` 清单里；测试用
    `paseo-plugin/test/register-typescript.cjs` 的 transpile 钩子直接 require 源码，
    并把 `DSH_HOME` 指向一次性目录，不会碰到真实 profile / 正在跑的共享子进程记录）。
- `harness/plugin-check.cjs` 真机段（3b，**耗 token**）：空闲会话 `canStop:true`（事件类型必须是
  `session.can_stop_runtime`，不是 `request.completed`）→ 真实回合运行中 `canStop:false` →
  中断、回合结束后又 `true` → 未知会话 `request.failed`。跑前先 `bridge-assets-check.mjs`，
  按该文件头部把插件编译进 `paseo-plugin/.dbg`，`env -u DSH_HOME` 从 `.dbg` 运行。

- `harness/dsh-api-contract-check.mjs` 的 **3d 段**（纯离线，秒级）：本链依赖的两处
  DSH 内部运行期契约，import 检查看不到，而改名恰好往「静默放行」方向坏——事件名一改，
  activity.js 的 `waterfall` 找不到 listener，Cordis 调用它传入的空 `next` 返回 `[]`，
  canStop 变 `true`。断言三件事：① `dsh-bridge/lib/activity.js` 的 `ACTIVITY_EVENT` 字面量
  必须等于期望名；② 本机 DSH 的 workspace registry 入口仍以该名调用
  `waterfall('workspace/session-activity', …)`；③ 已安装包里至少有一个 provider 仍以
  `on('workspace/session-activity', …)` 注册该事件（0.2.2-rc.3 实测 4 个：dsh-agent、dsh-jobs、
  dsh-schedule、dsh-subagent）；同一段还钉 `agents` 服务：`super(ctx, "agents")` 注册名、
  Context 增强里的 `agents: AgentRegistry`、以及运行期 `AgentRegistry.prototype.list`。
  **变异口径**：把脚本里的期望事件名临时改错，这三条断言必须转红（恢复后 27/27 绿）。

**改动区域必跑**：动了 `dsh-bridge/lib/activity.js`、`dsh-bridge/lib/server.js` 的
`paseo/activity` / `session/close` 段，或 `paseo-plugin/server/{session,dsh-process,provider}.ts`
的能力声明与关闭段 → 上面三项 + `harness/bridge-assets-check.mjs`（改桥后必须先重生成内嵌桥）
+ `harness/dsh-api-contract-check.mjs`（本链的事件名与 `agents` 服务契约在 3d 段，改名必须转红）。

## Windows 启动器（2026-11-18）

- `paseo-plugin/test/process.test.cjs` — Windows npm 启动器与进程回归。断言：`dsh.cmd` shim
  按官方 npm 布局解析成 `node.exe <package>/<bin>`（相邻 `node.exe` 优先、原生 `dsh.exe` 不被
  改写）、入口缺失时带说明失败且不回退为直接 spawn `.cmd`、macOS/Linux 启动命令不变、
  `DSH_BINARY` 从插件进程环境生效、spawn 与 catalog 指纹同源且优先于 PATH、argv/stdin/stderr/退出码原样传递、doctor 识别 npm
  DSH 且 Windows 上把缺失 `paseo` CLI 降为 warning。用一次性 npm 布局夹具，不需要凭据/profile/
  模型；测试先经 `harness/plugin-build.cjs` 编译（Node 24）。
  命令：`cd paseo-plugin && npm ci --ignore-scripts --no-audit --no-fund && npm run typecheck && npm run test:process`
  （本文件也随 `npm test` 跑；`harness/offline-checks.cjs` 的 `pluginTests` 清单同样覆盖它）。
  CI：`.github/workflows/process-compatibility.yml`（windows/ubuntu/macos 三平台）。
  **改了 `server/dsh-command.mjs`/`.d.mts`、`server/dsh-process.ts` 的 spawn 段、
  `server/catalog-cache.ts` 的版本探测、`lib/doctor.mjs` 的 CLI/dump 段、任一 harness 启动
  dsh 的脚本，或 `harness/plugin-build.cjs` 的 runtime asset 复制必跑。**
- `harness/plugin-build.cjs` 现在会把 `paseo-plugin/server/*.mjs` 原样复制进编译树（`tsc` 不
  emit 非 TS 文件），并把它们计入构建新鲜度。改这一段必须同时跑
  `node harness/plugin-build-check.mjs` 与 `node harness/bridge-assets-check.mjs`。
- 改 `resolveDshBinary()` 的 DSH_BINARY 语义（显式路径必须可执行、不静默回退）时，另跑
  `node harness/dsh-binary-check.mjs`。
