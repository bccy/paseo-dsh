# Windows 进程兼容

本 fork 的 provider、`doctor` 与 harness 都支持 Windows 上 `npm -g` 安装的官方
`@deepseek-ai/dsh`：启动器在**daemon / 会话提供的 PATH**（或插件进程的 `DSH_BINARY` 覆盖）
里找到 npm 生成的 `dsh.cmd`，读取该安装 `package.json` 的 `bin` 入口，然后用 Node 直接执行。
参数始终是 argv 数组，**不经过任何命令 shell**；npm 同目录的 `node.exe` 优先，没有才用 PATH
上的 `node.exe`。

这样 DSH 子进程的 stdin/stdout/stderr 管道和现有的终止逻辑保持不变。会话启动环境会提供
PATH 与 `DSH_PASEO_PROFILE`；`DSH_BINARY` 从插件进程（daemon）环境读取，和 catalog 指纹
使用同一条规则（避免 spawn 与指纹分叉）。macOS/Linux 以及原生可执行文件覆盖保持原来的
启动命令不变。不是官方 npm 布局的自定义 Windows 命令包装器不会被当作 npm 启动器解析；
解析失败时 spawn 错误会说明原因并指向本文档与 `DSH_BINARY`。

## 常见安装目录兜底发现（未设 `DSH_BINARY` 时）

桌面版 Paseo 交给会话的 PATH 不一定包含安装器选中的 per-user 目录（典型：`fnm` 把默认
版本放成别名、nvm-windows 用符号链接、npm 全局前缀在 `%APPDATA%\npm`）。因此当**未设**
`DSH_BINARY`、命令是裸名 `dsh`/`dsh.cmd`/`dsh.ps1`、且 PATH 上**一个** `dsh.exe`/
`dsh.com`/`dsh.cmd` 都找不到时，启动器按固定优先级探测这些稳定目录（忽略会随会话变化的
`fnm_multishells` 临时目录）：

1. `%APPDATA%\npm`
2. `%FNM_DIR%\aliases\default`（`FNM_DIR` 已设置时）
3. `%APPDATA%\fnm\aliases\default`
4. `%NVM_SYMLINK%`
5. `%LOCALAPPDATA%\Volta\bin`
6. `%LOCALAPPDATA%\pnpm`
7. `%USERPROFILE%\scoop\shims`

目录内 `dsh.exe`/`dsh.com` 原样执行，`dsh.cmd` 仍要求官方 npm 布局（相邻 `node.exe` 优先、
`package.json` 的 `bin` 入口存在），布局不成立就换下一个命中候选。**显式 `DSH_BINARY`
路径完全不参与这个回退**：操作员指定的路径不存在或不可执行时仍然响亮失败。

报错也因此分成两种、不再共用一句话：

- PATH 与上述常见目录**都没有** launcher → 提示安装 DSH、把安装目录加进 PATH，或把
  `DSH_BINARY` 指到 launcher / Node 入口文件；
- 找到了 `dsh.cmd` 但**不是官方 npm 布局** → 保留原来的布局说明并点名找到的文件。

## 为什么直接执行 Node

Windows 上的 `spawn("dsh", ...)` 无法执行 npm 的 `.cmd` 启动器，
`execFileSync("dsh.cmd", ...)` 也会以 `EINVAL` 失败（见
[Node 关于 Windows 上启动 .bat/.cmd 的说明](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows)）。
直接执行 Node 入口比插入一个 `cmd.exe` 更小：不增加 shell 进程，不需要为 shell 的子进程树
另写终止逻辑，不会让引号/`%PATH%`/`&` 之类的字符经过第二层解析，也不需要提高 Paseo SDK
的版本要求。

`DSH_BINARY` 仍然优先：它可以指向原生 `dsh.exe`（原样执行），也可以指向官方 npm 布局里的
`dsh.cmd`（解析成 Node 入口）。指向不存在的路径时 `doctor` 会明确失败，不会悄悄退回 PATH
上的另一个 `dsh`。

## 各入口共用同一个解析

`paseo-plugin/server/dsh-command.mjs` 是唯一的解析实现：

- `server/dsh-process.ts`：provider 真正的子进程启动；
- `lib/doctor.mjs`：`dsh --version` 与 `dsh --profile <p> --dump-config` 的探测；
- `server/catalog-cache.ts`：catalog 指纹里的 `dsh --version`；
- `harness/` 下所有会启动真实 `dsh` 的脚本（catalog、probe、route-test、stream-probe、
  rewind 系列、jobs、subagent、tools、archive、pnpm/isolated home、reload、p003、
  doctor-live 等）。

新增启动 DSH 的代码时走这一个函数，不要自己拼 `dsh.cmd` 或 `shell: true`。

兜底发现同样只在这一个模块里：`windowsDshFallbackDirs(env)` 给出固定目录优先级，
`windowsDshLookup(env, cwd)` 给出诊断用的命中列表（PATH 命中在前、常见目录在后）。两者都是
纯函数（只读 env 与文件存在性，不 spawn），所以 `dsh-process.ts` 的报错文案、离线测试与
后续新增入口看到的是同一套规则。

## Windows 上的 doctor 行为

Windows 桌面版可以没有 PATH 上的 `paseo` CLI 而独立承载 provider，因此 `doctor` 找不到
`paseo` 时在 Windows 上是 **warning**（提示在应用内确认版本），在 macOS/Linux 上仍是
**fail**。DSH 缺失在任何平台都是 fail。`PASEO_CLI` 可以显式指定 CLI 可执行文件，`doctor`
会先试它，再试桌面版内置 CLI（见下）、`/Applications/Paseo.app`（macOS）和 PATH。

### 桌面版内置 `paseo.cmd` 的发现与安全执行

Windows 桌面版把 CLI 放在应用目录里，不在 PATH 上。`doctor` 在 `win32` 上依次探测：

1. `%ProgramFiles%\Paseo\resources\bin\paseo.cmd`
2. `%LOCALAPPDATA%\Programs\Paseo\resources\bin\paseo.cmd`

然后是 PATH（先 `paseo.exe`，再扫 `paseo.cmd`/`paseo.bat`）。用户设的 `PASEO_CLI` 依然最优先，
指向 `.cmd`/`.bat` 也走同一套安全执行。

`.cmd`/`.bat` **不会**被裸 `execFile`：Node 20+（含 24/26）在 Windows 上直接执行批处理会以
`EINVAL` 失败（同上面的 DSH 启动器）。安全路径有两条：

- **桌面版布局**：`paseo.cmd` 旁有 `Paseo.exe` 与
  `resources\app.asar.unpacked\dist\daemon\node-entrypoint-runner.js` 时，改为执行
  `Paseo.exe <runner.js> ...args` 并注入 `ELECTRON_RUN_AS_NODE=1`，argv 仍然是数组、不经过
  shell；
- **其它 `.cmd`/`.bat`**：回退到 `cmd.exe /d /s /c "<cmd>" <args>`，但参数必须命中白名单
  （`--version`、`plugin`、`ls` 这类 `[A-Za-z0-9._-]` 形态）；任何不合法参数直接判定本次
  探测失败，**不拼接**进命令行。

### 空路由的跨 profile 提示

当前 profile 的 `cordis.patch.yml` 尚无有效模型路由时，`doctor` 还会只读扫描同一
`$DSH_HOME/profiles/` 下其它 profile（常见 `web`、`acp`）：若其中有 `llm-pi-ai` 路由，就在
`model-route` 的 detail/fixHint 里点名可参考的 profile 与文件路径。首次 `bootstrap` 写入模板
时也会在 stderr 打一条同类提示。**只是提示**——不复制、不覆盖、不修改任何 profile。

## 语言与本地化兜底

显示语言仍按 `DSH_PASEO_LANG` > `LC_ALL` > `LC_MESSAGES` > `LANG` 决定，**优先级不变**。
Windows 的 daemon 通常不继承任何 POSIX locale 变量，于是这几个都没设置时，兜底读运行时自己的
系统 locale（`Intl.DateTimeFormat().resolvedOptions().locale`）：`zh` 开头用中文，其余用
英文（`en`）。显式设置 `DSH_PASEO_LANG=en` 仍是覆盖中文系统的唯一开关。

同一规则也决定权限档位的**显示名**：内置 `read-only` / `workspace-write` /
`danger-full-access` 分别显示为「只读 / 工作区可写 / 完全访问」（英文 Read-only /
Workspace write / Full access）；如果用户在 `cordis.patch.yml` 里给档位自定义了 `name`，
自定义值优先；`value`（wire 值）永远不翻译。

## Antigravity 控制台（Windows）

- **`agy.exe` 发现**：配置里的命令既认 `/` 也认 `\`；裸名在 `win32` 上按 `.exe` → `.cmd`
  → `.bat` 补全；PATH 按 `;` 切分并去掉两端引号；默认系统候选是
  `%LOCALAPPDATA%\agy\bin\agy.exe`（缺失时退到 `<home>\AppData\Local\agy\bin\agy.exe`）；
  POSIX 仍是 Homebrew 与 `/usr/local/bin`。检查可执行性在 Windows 上等同「是普通文件」
  （Node 的 `X_OK` 在 win32 是 no-op）。
- **多账号 HOME 镜像**：profile 是用链接镜像真实 home 的。Windows 上目录目标改用
  **junction**（不需要管理员或开发者模式），避免 `EPERM`；文件目标（如 `~/.gitconfig`）
  的符号链接在未提权时仍会 `EPERM`，此时**跳过并在 stderr 警告一次**（点名 link/target，
  提示开发者模式或提权）——不会把文件复制进 profile，凭据隔离不被破坏。凭据命名的条目
  仍然照旧不镜像。
- **子进程隔离**：Windows 原生程序读 `USERPROFILE` 而不是 `HOME`，所以 per-account 环境的
  `HOME` 与 `USERPROFILE` 都指向 profile home；只设 `HOME` 不足以让 agy 看见隔离后的用户目录。

## 共享 dsh 子进程的启动身份（Windows）

reload 后要等上一个插件进程遗留的共享 `dsh` 退出（否则固定 profile 端口冲突）。该等待靠磁盘
记录里的「启动身份 + 命令行」识别 pid 是否被复用。Windows 没有 `/proc` 也没有 `ps`，现在经
`powershell.exe`（失败再试 `pwsh.exe`）查询 `Get-CimInstance Win32_Process` 的
`CreationDate`（作为启动身份）与 `CommandLine`，超时约 2 秒。三条硬规则：

- 只有**空输出**才表示进程不存在；shell 失败、超时、CIM 拒绝一律视为「无法确认」，
  只等待、绝不发信号，也绝不读成「已退出」；
- 等待循环每 100ms 轮询，所以先用 `kill(pid, 0)` 做廉价存活判断，身份/命令行按 pid 缓存
  2 秒（pid 复用窗口以该 TTL 为界），避免每次轮询冷启 PowerShell；
- 身份读不到时不再刷 `could not read its start identity` 警告，但仍会按「无法确认」保守等待。

## 在本 fork 上安装 / 更新（Windows）

本仓库的插件通过 Paseo 的插件目录加载，不发布 npm 包：

```powershell
# 先备份 daemon 配置与现有 DSH profile；同 ID 已安装时先用 Paseo 移除旧安装。
& $env:PASEO_CLI plugin remove dsh-paseo
& $env:PASEO_CLI plugin install '<checkout>\paseo-plugin' --id dsh-paseo
& $env:PASEO_CLI plugin ls dsh-paseo --json
```

更新 checkouts 后：

```powershell
Set-Location '<checkout>'
git pull --ff-only origin main
npm --prefix paseo-plugin ci --ignore-scripts --no-audit --no-fund --replace-registry-host=always --registry=https://registry.npmjs.org/
npm --prefix paseo-plugin run typecheck
npm --prefix paseo-plugin run test:process
& $env:PASEO_CLI plugin reload dsh-paseo --json
```

桌面版的插件页面也接受插件目录路径并提供 Reload。目录源直接读 checkout，不会跟随 npm
上游包或 registry 列表更新。

## 回归检查

在 `paseo-plugin` 下运行（需要 Node 24 或更新版本；测试用 `harness/plugin-build.cjs` 把
TypeScript 编译成 CJS 后再加载）：

```bash
cd paseo-plugin && npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm run test:process
```

`test/process.test.cjs` 使用一次性 npm 布局夹具，不需要凭据、profile 或模型调用。覆盖：
`dsh.cmd` shim → Node 入口解析、相邻 `node.exe` 优先、原生 `dsh.exe` 不被改写、入口缺失时
带说明失败（不回退为直接 spawn `.cmd`）、macOS/Linux 启动命令不变、`DSH_BINARY` 来自插件
进程环境且 spawn 与 catalog 指纹同源、argv/stdin/stderr/退出码原样传递、doctor 的 npm DSH
识别与 Windows `paseo` 警告、以及「找不到 dsh」与「找到了但不是官方 npm 布局」两种文案的
区分。`.github/workflows/process-compatibility.yml` 在 Windows、Linux、macOS 三平台跑同一组
测试。

Windows 适配的逐模块回归在 `test/process-regressions/`（每个 `.cjs` 导出 `register(context)`，
由 `test/process.test.cjs` 在编译后统一加载，因此同属 `npm run test:process`）：

- `dsh-win.cjs`：兜底目录顺序/去重/大小写 env、官方 npm 布局解析、PATH 优先于兜底目录、
  显式 `DSH_BINARY` 不回退、两种报错文案互斥、browser gap 同 reason 去重；
- `antigravity-win.cjs`：`;` PATH 与 `.exe/.cmd/.bat` 补全、`%LOCALAPPDATA%` 默认候选、
  反斜杠配置路径、junction/EPERM 纯函数判定、`USERPROFILE` 与 `HOME` 同步；
- `locale-permission.cjs`：locale 优先级链、系统 locale 兜底、显式 env 不读系统（离线确定性）、
  权限档位中英显示名与自定义名优先；
- `doctor-win.cjs`：桌面版 `paseo.cmd` 候选与 `Paseo.exe`/runner 启动、`cmd.exe` 回退的
  白名单防注入、空路由跨 profile 提示（只读、不复制）；
- `shared-record-win.cjs`：Windows `Win32_Process` 输出解析、argv 拆分、失败降级为
  unknown 而非 gone、存活先判 + 缓存行为。

并行跑测试时用独立编译目录，避免多个任务共用 `.dbg-process-test`：

```bash
cd paseo-plugin
PASEO_PROCESS_BUILD_DIR=.dbg-process-test-<name> npm run test:process
```

`antigravity.test.cjs` 的既有用例（`resolveAgy`/`shouldRegisterAntigravityOpenHookSync` 等）
仍需 `node --test test/antigravity.test.cjs` 全绿；`doctor-core.mjs` 改动另跑
`node harness/doctor-check.mjs`、`harness/bootstrap-check.mjs` 与
`test/diagnostics.test.cjs`；`shared-dsh-record.ts` 改动另跑
`harness/reload-port-race-check.mjs` 与 `harness/profile-child-gate-check.mjs`。

真实的模型回合仍由 `harness/plugin-check.cjs` 等真实 profile 检查覆盖（需要有效路由与凭据），
它不能替代本组进程级测试，本组也不能替代真实回合。
