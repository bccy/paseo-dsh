# 撤回（Rewind）

Paseo 在每条用户消息下方提供一个撤回按钮；点开是「此操作无法撤销」+ 回退范围。
OpenCode / Codex provider 有这个按钮，DSH provider 原本没有——本文记录它现在是怎么接的、
为什么这么接、以及哪些前提不能破。

**实现路线：自研（不安装任何 DSH 撤回插件）。** 对话回退是一条约 30 行的表面替换事件；
文件回退是编辑工具级的写前备份；时间线刷新靠**宿主自己的重建**——Paseo 0.15.0 已原生修好
#4667（PR #8368），撤回后按持久化会话重放、时间线自动变短；0.14 上不刷新，由一条 canary
通知告诉用户怎么刷新（本地截断补丁已退休，见「刷新」一节）。
历史上曾复用 `dsh-rewind-plugin`（方案 A），已废止，仓库不再依赖它。

## 契约（来自 Paseo，不是我们编的）

| 事实 | 位置 |
|---|---|
| 撤回是 provider 能力位 | `@getpaseo/plugin/dist/server/provider.d.ts` 的 `PROVIDER_CAPABILITIES`：`session.revert.both` / `.conversation` / `.files` |
| 请求形状 | 同文件：`{ type:"session.revert", requestId, sessionId, token, scope }` |
| 令牌来源 | 时间线项的 `revertToken`（`ProviderTimelineIdentity`）；Paseo 按行缓存，点击时原样回传 |
| 按钮显示条件 | `plugin-provider.js`：`supportsRewindBoth/Conversation/Files` 由能力位算出 |
| 宿主刷新语义 | `public-docs/plugins/providers`：Paseo 用「关闭当前 provider 会话并带 persistence 重开」刷新 agent，没有单独的 reload 操作 |

所以"加一个按钮"需要三处同时成立：**声明能力位**、**行上带令牌**、**处理请求**。

## 实现（自研）

```
Paseo 撤回按钮
  → provider.ts      声明 session.revert.both / .conversation / .files；分发 session.revert
  → DshSession.revert(token, scope) → DshProcess.revert
  → 桥 paseo/revert { sessionId, token, scope }
  → dsh-bridge/lib/revert.js：令牌 → 锚点 user/message 的 seq → 表面节点区间
  → 可选（both / files）：file-snapshots.js 恢复该消息之后被编辑工具改过的文件
  → 仅 conversation / both：session.append('user/message', marker, { surfaceOp:{op:'replace',startSeq,endSeq}, sourceEventSeqs })
  → 仅 conversation / both：await sessions.flush(session)（保证回执前落盘）
  → 回执成功；conversation/both 时 daemon 随后关会话、带 persistence 重开并按 DSH 持久化会话
    重放（Paseo 0.15.0 原生，PR #8368），时间线自动变短；files 不动对话，宿主也不重建，无需 reload
```

### 对话回退：一条表面替换

撤回 = 向 DSH 会话**追加**一条替换事件，把「目标消息（含）→ 当前可见面尾部」整段遮蔽。
日志只追加、不删除；模型上下文由 `surface.nodes` 推导，所以下一次请求自然看不到被撤内容。

标记事件是 `user/message`，`source.kind = "paseo-rewind"`：

- **为什么不是 `system/message`**：DSH 会话日志 v4 格式要求 `system`/`developer`/`assistant`
  消息必须处于**打开的 turn+step** 内；撤回发生在 agent 空闲时，追加系统消息会让整份日志被
  判定 corrupt（`history` 读回空、重开会话丢失全部历史）。`user/message` 没有这个约束。
- **为什么 source 不是 `user`**：非 user 源让它同时满足四件事——不会被当作撤回锚点、
  Paseo 重放会跳过它（不显示成用户气泡）、记忆插件不采集、`storage` 侧不需要 turn 归属。
- **代价**：`deriveEventMessage` 会把它投影成一条 `(empty message)` 用户消息，模型上下文里
  多一轮无内容用户消息（与 `dsh-rewind-plugin` 的做法一致，实测无副作用）。
- `surfaceOp` 必须恰好 `op`/`startSeq`/`endSeq` 三键，两端必须是**当前 surface.nodes 里的
  seq**（不能用日志 seq）；`sourceEventSeqs` 必须覆盖全部被遮蔽节点，否则 `append` 抛错。
- 追加前必须使 agent **空闲**（`settleAgentForRevert`，`dsh-bridge/lib/server.js`）：
  `cancel` 当前回合 → **同步**丢弃两条收件箱队列 `nextStep` + `nextTurn` → `await
  whenIdle(15s)` → 会话级 inflight 互斥。清队列必须在第一个 `await` 之前：取消是异步收敛的，
  晚一步驱动就可能领走排队回合。**排队回合不在撤回范围内，但必须一起丢**——只清 steering
  （`nextStep`）时，排队的 follow-up 回合（`nextTurn`）会在被取消回合落 idle 的瞬间把驱动
  叫醒，`whenIdle()` 于是还要等一整个额外回合：撤回可能卡到 15s 上限，在**已经取消用户回合
  之后**才失败；而这些消息尚未进入 surface，按构造就在目标之后，丢弃与撤回范围一致。否则
  撤回后仍在产生的事件会追加到替换节点之后，被撤内容"复活"。
- 撤回成功后必须 `sessions.flush(session)`：宿主在回执后立刻读日志重建时间线，缓冲未落盘的
  标记会让重放仍带着被撤行。flush 失败（或 profile 没有 session store）时整个撤回直接失败：
  **不做文件回退、也不取消子代理**——否则会出现「对话仍带被撤行、文件已回滚」的不可见错位。

### 前提：持久化的 session store（`flush` 必须生效）

对话撤回（`conversation` / `both`）只有在**替换标记真的落盘**后才算成功。这是平台前提，
不是实现细节：

- **`await sessions.flush(session)` 必须返回 `true`。** DSH 的 `SessionStore.flush` 语义是
  "至少有一个持久化监听者参与了写入"：返回 `false` 表示没有任何持久化后端真正写了这份日志，
  即使没抛错也按失败处理。桥把 `false` 与抛错同样对待（都不会继续）。
- **profile 组合换了 store 就整体失效。** 撤回复用 profile 组合出的 `sessions` 服务及其持久化
  监听者。若换成只挂内存 store（或干脆没有 `sessions` 服务）的组合，`conversation` / `both`
  撤回不可用：桥在**改动文件与取消子代理之前**就抛错，所以文件不会被回退、子代理不会被取消，
  但这一次撤回整个失败。**`files` 作用域不受影响**——它不追加标记、不 flush、不动对话，
  只依赖文件快照 journal。
- **失败怎么呈现**：桥的三个失败路径（没有 `sessions` 服务 / `flush` 抛错 / `flush` 返回
  非 `true`）都带 `rewind-persistence:` 前缀回给插件（`dsh-bridge/lib/server.js` 的
  `REWIND_PERSISTENCE_PREFIX`），插件按当前 locale 换成一句点名前提的文案
  （`paseo-plugin/shared/rewind-notice.ts` 的 `rewindPersistenceFailure`，中英各一份）。
  看到「撤回需要持久化的会话存储……」就是本节场景，不是撤回逻辑坏了；`flush-failed` 的
  括号里还带着 DSH 自己的原因（`detail` 原样嵌进句子，允许含冒号与换行；桥没给原因时该
  括号整段省略，中文句里不会夹英文占位）。
  **文案强度有前提**：三条路径都发生在替换标记 append 之后、flush 之前。`session.append`
  带 `surfaceOp` 时会**同步**改写内存 surface（`harness/revert-shape-probe.mjs` 钉住
  `surface.nodes` 立即缩小），所以本进程的对话面其实已经变了，失败的只是「落盘」——
  文案因此写「本次撤回没有落盘」，**不写**「未撤回任何内容」。文件层与子代理取消都在
  flush 之后，这三条路径上确实未动，文案照实写。
  **重开后的结果只在 `flush-failed` 里被提到**（括号「重开会话会恢复被撤内容」，因为那条
  路径上有磁盘日志、只是缺 marker，重放会带回）；`no-session-store` 与 `not-durable` 不
  承诺重开结果——两种组合下重开表现尚未真机验证，可能表现为历史不可用而不是恢复被撤内容。
  插件只认 `no-session-store` / `flush-failed` / `not-durable` 三个码；**更新版桥新增的码
  原样透传**桥的原文（不猜本地化句子），非本前缀的错误同样原样返回，只有这三码被翻译。
- **怎么自查**：
  1. `dsh --profile <name> --dump-config`（会重写生成的 `cordis.yml`）看组合里有没有会话持久化那一行；
  2. 试撤回一次：收到上面那句提示即为本节场景；
  3. 三条已知码（`no-session-store` / `flush-failed:<DSH 原因>` / `not-durable`）会被翻成本地化
     句子，其中 `flush-failed` 括号里原样带出 DSH 的原因；**本模块不认识的码**才原样透传桥原文。
     桥不另写 stderr。`no-session-store` 的重开表现尚未真机验证（可能表现为历史不可用，而不是
     「恢复被撤内容」），所以那句话不承诺重开后的结果。

### 重放折叠：只折撤回缝

桥的 `history()` 是 Paseo 重开会话时重建时间线的数据源，必须折叠撤回缝。规则：

- 只折叠 `source.kind === "paseo-rewind"` 的替换事件，遮蔽 `[startSeq, seamSeq-1]`
  （含被撤回合的 `step/end`、`turn/end`、`command/*` 等尾随日志事件）。
- **compaction 的 replace 不折叠**：DSH 的 surface 是模型可见面，不是人类转写；把 compaction
  也折掉会让重开的会话丢掉压缩前的全部对话（实测 205 条用户消息剩 60 条）。

### 文件回退：编辑工具级写前备份

只撤「智能体用编辑工具改过的文件」，不碰用户自己的改动，也不要求 git/干净工作区：

- 桥通过 DSH 原生钩子 `ctx.inject(['fs'])` 监听 `tools/execute` / `tools/post-execute` /
  `tools/result`：`write`/`edit` 执行前读旧内容，成功后按锚点记一行 journal；失败/中断丢弃。
  **工具成功但无法快照**（超过 8 MiB、非普通文件、`stat`/`readFile` 失败）时，journal 仍记一行
  `skip`（带原因）；撤回时该路径进 `unrecoverable`，回执与提示会点名原因，而不是当成没改过。
- **已跟踪文件的人类消息边界重扫（方案 B）**：每条人类 `user/message` 到达时，桥对 journal
  里已存在的路径重扫磁盘（`FileSnapshots.reconcileTracked`，接线是 `dsh-bridge/lib/index.js`
  的 `ctx.on('session/event')` → `server.reconcileFileBoundary`）：先 `lstat`（符号链接/非普通
  文件记 `skip`、不读目标），读取普通文件时在支持的平台使用 `O_NOFOLLOW`，与
  最新一条 journal 记录（`captureSeq` 最大，旧行按文件序）比较内容；不同就记一条 `origin: "boundary"`、
  `anchorSeq = 该消息 seq` 的 pre-image（非普通文件 / 超过 8 MiB / 读取失败记 `skip`，撤回时
  报 `unrecoverable`）。因此 bash 或外部进程对**已跟踪**文件的改动会保留在后续撤回的
  pre-image 中（撤到该边界消息时保留改动），而从未被编辑工具碰过的纯 bash 文件仍不处理。
  无变化不重复记录；边界快照与工具捕获共用同一路径串行队列和 journal 写队列，撤回计划
  （`planRestore`）会等待在飞的重扫（`settle()`）。
- **子代理编辑归并到根会话**：工具跑在原生子会话里时，沿 `header.parentSession` 上溯到
  根会话（`dsh-bridge/lib/snapshot-owners.js`），快照写进**根会话**的 journal/objects。
  pending 键用「执行会话 id + callId」而不是 owner 键：父/子可能撞同一个 provider 铸的
  callId，pending 是进程内的瞬时状态，键错了会静默覆盖掉一方、让它不进 journal。
- **捕获顺序与提交顺序分开记**：父子并行编辑同一路径时，journal 行按 commit 顺序追加，
  可能和 capture 顺序相反；每行记 `captureSeq`（从 journal 高水位续数、带 `captureOrderVersion`，
  跨重启不归零），且**按路径串行、读完字节之后才分配序号**——否则先拿到小序号的一方可能后读到
  文件，`planRestore` 会选错 pre-image。恢复时按 `captureSeq` 取「目标之后最早一次捕获前的
  状态」，不再被 commit 顺序误导（旧行没有该字段，按旧文件序；旧行之间出现歧义时 fail-closed
  拒绝恢复）。
- 同一路径有较早锚点的保留编辑时，`commitThrough` 记录提交时已经发出的捕获序号上限，
  `overlapAnchor` 记录读文件期间发生的提交。冲突判断也检查追加失败的台账。
  无法证明保留编辑先于要撤销的捕获时，跳过该路径并报告冲突。
- 跟踪工具执行前先持久化待结算标记。独立标记无法保存时尝试写入失败台账，两处都无法记录则拒绝这次写入。
  工具完成后先写 journal 或台账，再删除标记。两者都写失败时，重开仍可从待结算标记识别存在风险的路径。
  正常条目带同一 `intentId`，可识别已结算但没有清理干净的旧标记。重写 journal 前，先核对标记的
  `intentId`、路径和锚点。已结算的独立标记或备用台账无法清理时，保留原 journal 并报告维护失败。
- 工具报错或关闭时，即使文件内容与捕获时一致，也检查同一路径的跨锚点写入。比较内容摘要前后复核
  文件标识、大小、权限和文件时间。无法确认写入是否生效时保留记录，避免撤回误删保留任务的成果。
- **锚点 = 派发/续接该子代理回合的直接父级当前回合锚**：子会话每次 `turn/start` 时继承
  **直接派发者**的当前回合锚（`dsh-bridge/lib/child-anchors.js`）；只有直接父就是根会话时，
  才读根会话当时最新人类消息 seq。派发者不可观察（父会话不 live、header 缺 `parentSession`）
  时 **fail open**：该子代理的编辑**不记 journal**（stderr 一行跳过），不拿根最新消息兜底——
  否则后台子代理跨轮写文件会被归到下一轮。根会话自己的编辑仍取执行时的最新人类消息。
- 相对路径按**工作目录服务**的当前目录解析（`ctx.get('workingDirectory').get(session)`；
  `cd` 与子代理的 `cwd` 参数都生效，服务不可用时才回退 `header.cwd`），与 `write`/`edit`
  的解析方式一致——`header.cwd` 只是会话最初的项目目录，不是工具执行时的目录。
- 根目录 `~/.dsh/paseo-rewind/<sessionId>/`：`journal.jsonl` + `objects/`（内容寻址）+
  `rescue/`（恢复前当前内容的备份）。
- 撤回 `both` 或 `files` 时：读 journal，取每个路径「目标消息及之后最早一次**捕获**前的状态」——
  新建的文件删除，被改的写回，未被编辑工具动过的不碰；覆盖前把当前内容存入 rescue。
- **保留失败路径的恢复材料**。逐文件写入失败记入 `files.failed`，身份不符或保留任务随后改写同一路径时记入
  `files.skipped`。冲突另列在 `files.conflicts`，撤回跳过该路径，其他文件仍可恢复。
  捕获失败归入 `files.unrecoverable`。`alreadyAbsent` 表示待删除的文件已不存在。
  `files.error` 携带计划、冲突或维护诊断。成功恢复后若维护失败，`maintenanceFailed` 为真，
  界面分别报告已恢复的文件数量和维护错误。仅实际生成救援副本时提示其目录。
- **按根会话串行维护**。读取、筛选、同目录临时写入和原子替换在同一队列内执行。
  遇到损坏行、短写、空间不足或替换失败会停止清理。再次追加前先隔离末尾残行。
  未落盘事实按路径和锚点保存。关闭多个根会话时，各会话在释放自己的代理后单独结算暂存快照。
  第一条可见的人类消息仍能单独恢复文件，其快照不会因为对话撤回受限而被丢弃。
  文件边界扫描是异步观察，外部程序在扫描前的写入可能影响观察值。
- **journal 是本地状态，但恢复会按它写/删路径**：`readJournal` 只接受绝对路径与 64 位十六
  进制内容哈希（或显式 `null`）；`restore` 先复核捕获时记录的**父目录 canonical 身份**
  （`dirPath` / `dirReal`：最深的已存在祖先目录，逐段 lstat 必须是真实目录），再对目标做
  `lstat`——符号链接、目录、socket 一律跳过、绝不跟随。**旧 journal 没有目录身份，仍只查
  末端组件**，这是升级前的边界（不破坏已有撤回数据），新写入的行才有完整校验。
  现有普通文件用同一文件句柄核对身份、保留救援副本并写回。平台缺少 `O_NOFOLLOW`
  时，在打开前后复核路径、父目录和句柄身份。无法取得可靠文件标识时报告失败。
  救援期间复核文件大小、修改时间、状态变更时间和内容摘要，发现并发修改会跳过。
  删除操作还需按路径执行，
  外部进程在末次检查和实际删除之间更换路径仍有竞态。`backup` 限定为内容哈希。
- **撤回范围内的子代理被中断**：`targetSeq` 及其之后被撤回，锚 `>= targetSeq` 的子代理
  （派发回合被撤）通过 DSH `subagents.interrupt(childId, {kind:'ancestor', agent})` 中止；
  锚更早的继续运行。`interrupt` 是 fire-and-return：调用后最多等 3s（`waitForChildren`，
  超时记 stderr）再动文件，减少「恢复后子代理又写几笔」的窗口；锚未知时不取消（保守）。
  **`conversation` 作用域不拿文件闸门、也不依赖 `agent.runMaintenance`**：它不动文件，只做
  对话表面替换；只有文件恢复才需要闸门，且只等**本次被撤回的**子代理，不等全部子孙。
- **重开时活着的子代理保持 running**：撤回后的刷新会关 provider 会话再带 persistence 重开；
  会话 join 的仍是**同一个共享 dsh 进程**（进程按引用计数回收，关一个会话不会退掉它），插件
  重放子代理时把「历史停在 turn 中途」视为仍在运行，不再误标 canceled（冷启动仍按被杀处理）。
  **只对 `turnOpen` 生效**：进程里「从未开始过 turn」的子会话没有活证据，仍按 canceled 收尾
  （进程连续不等于这个 child 还活着）。
- **重放窗口缓冲 + 历史不可读**：`replaySubagents()` 在 listing 之后、每个子代理历史读完
  之前，把该 child 的实时帧缓冲起来，重放完成后立刻派发（否则 history 往返期间到达的
  `turn/end` 会被当未知 child 丢掉，adopted 子代理永久 running）；若缓冲里已有
  `turn/end`，重放不再先发一个 canceled 终态。`history.available === false` 时跳过该
  child 并弹 `session.notice`（「子代理历史读取失败」），不再把不可读当空历史。
- **追踪哪些工具**：`write`/`edit` 用 `file_path`；`str_replace_editor` 用 `path`，且只认
  `create`/`str_replace`/`insert` 三个写命令——`view` 是读，未知命令同样不算写（把一次读记成
  "宣告该文件最新状态的编辑"，撤回会去重写一个根本没被改过的文件）。名字级过滤是
  `TRACKED_TOOLS` / `isTrackedTool`，参数级判断在 `mutationPathOf`
  （`dsh-bridge/lib/file-snapshots.js`）；该工具由一等公民包
  `@deepseek-ai/dsh-tool-str-replace-editor` 提供，base/web
  bundle 默认不挂载，部署挂上就生效。
- 不跟踪：从未被编辑工具碰过的文件（纯 bash/pwsh 或用户/外部进程产生的改动没有 journal
  条目可作锚点，仍不处理）、符号链接目标、> 8 MiB 文件（已跟踪文件在边界重扫时记为 `skip`，
  撤回报 `unrecoverable`）。已被编辑工具跟踪过的文件随后被 bash/外部进程改动时，会在下一条
  人类消息边界被重扫并记入边界快照（见上）；子代理编辑属于归并而不是跳过；只有上溯失败
  （父会话不 live、header 缺 `parentSession`、血缘成环）时才退化为不跟踪，stderr 记一行跳过日志。

### 只回文件（files-only）

`scope: "files"` 恢复工作区，**不动对话**：不追加撤回标记、不 flush、不折叠时间线、不发
canary，会话日志里的消息与 `surface.nodes` 原样保留。宿主两侧也是按这个语义实现的：
`agent-manager.rewind()` 对 `mode === "files"` 跳过 force-hydrate，`plugin-provider.js` 的
history 截断只在 `scope !== "files"` 时执行。

与 `both` 相同的部分：取消运行中的根回合（`settleAgentForRevert`）；取文件闸门
（`fileMutationGate.freeze`）并在 `agent.runMaintenance` 里执行；恢复前取消并等待锚点
>= 目标消息的子代理（`cancelWithdrawnDelegations` + `settleDelegatedWork`），避免恢复后
又被子代理写回。缺 `agent.runMaintenance` 时和 `both` 一样在取消回合之前响亮失败。

与 `both` 不同：**不 prune / trim / GC 文件 journal**。files-only 之后对话仍在，用户之后
可能再撤回到更早或更晚的消息，那些 pre-image 是后续 `both` 的材料。重复 files-only 是幂等
的（每次取同一个「目标之后最早一次捕获」的 pre-image）；files-only 后对更晚消息做 `both`
时，`planRestore` 仍按既有规则取该目标消息自己的 pre-image（即目标消息当时的状态），不会被
files-only 留在工作区的内容带偏。`files` 的成功回执只说文件（`Restored files to seq N`），
不说"已撤回消息"。

### 刷新：宿主侧时间线重建（0.15 原生）+ canary 自证

撤回只把请求转给插件；**时间线刷新是宿主的事**。这里有两代宿主行为，别混：

**Paseo 0.14 及更早**：插件 provider 适配层把翻译后的时间线事件放进一个**只追加**的内存数组
（`PluginAgentSession.history`），撤回只把请求转给插件、不动该数组；宿主撤回后
`rewind()` 会 `hydrateTimelineFromProvider({force:true})` 强制从它重建时间线，于是旧行复活
（上游 issue #4667）。当时的修法是本地补丁在 `revert()` 里截断 `this.history`——**该补丁已
退休**，0.14 不再打。

**Paseo 0.15.0+**：上游 PR #8368 原生修好 #4667。`PluginAgentSession.revert()` 在
`bridge.revert` 回执后关掉旧 provider 会话，带着协商到的 persistence handle 重新打开，
按 DSH 持久化会话**重放**（已撤回后的）历史；`agent-manager.rewind()` 随后的 force-hydrate
读到的是重建后的短时间线。所以 conversation / `both` 撤回后时间线**自动刷新**，不需要
Reload。前提是会话协商过 `session.persistence` 并给了 persistence handle——本插件满足
（`provider.ts` 声明能力、`session.opened` 发 `restoration:"core"` + handle）；子会话是
`restoration:"parent"`，按宿主设计禁用 conversation 撤回。files-only 不动对话、不要求
persistence。依据：0.15.0 的 `plugin-provider.js` `ensureReplay()` / `replayBinding()`（先
`clearBinding()` 清空旧 history，再 `reopen(persistence, config)` 重放）与
`agent-manager.rewind()` 的 `hydrateTimelineFromProvider({force:true})`。

**本地补丁不再提供**：rewind 补丁早先已退休（它依赖的 `this.history` 数组在 0.15 被
`PluginSessionHistory` 取代，PR #7675，注入的 `truncateHistoryFrom()` 成了运行期 no-op）；
剩下的 turnId target 也随 `local-patches/` 一起删除，因为上游到 0.16.0 仍未修
（`agent-manager.js:3508,3563`），维护成本高于它修的那一个缺陷。现在只有宿主原生的刷新，
仓库里没有任何改写已安装 dist 的脚本。

**canary 自证**：插件在**自己进程里**看不出对面是哪种宿主（没有"会刷新 history"这个能力位），
所以撤回成功时先发一条 info「撤回已生效」（HH:MM:SS · #seq + 一句"若此提示一直停留…执行
Reload agent 或重开会话"），**再**发 `request.completed`：

```
撤回成功 → 插件发 info「撤回已生效」
         → 插件再发 request.completed
```

这条通知的**可见性分两层，别混**（依据 Paseo 0.15.0 的 `plugin-provider.js` 与
`agent-manager.js`；**真机「0.15 撤回」尚未复验**）：

- **live 投递看不到（所有宿主都一样）**：撤回期间宿主持有 foreground run lock
  （`AgentManager.rewind` 的 `createPendingRun` … `finally settleForegroundRun`），
  `enqueueSessionEvent` 把 provider 事件压进 `pendingRun.stagedEvents`，run settle 时随
  `clearRun` 一起丢弃。所以它不会实时出现在时间线上。
- **Paseo 0.15+（含 0.16）：看不到（预期行为）**。`revert()` 内先 `clearBinding()` 清空旧
  history，再按持久化会话重放；canary 在回执前已进旧 history，随旧 history 一起被清掉，
  重建后的时间线里没有它。它也不进 DSH 日志，重开会话后不存在。

**历史宿主（Paseo 0.14，插件已不支持）**：那时没有 #8368，宿主 `accept(event, live)` 在 emit
之前先把通知推进 `PluginAgentSession.history`，`translateNotice()` 把 `session.notice` 译成
timeline 通知；conversation / `both` 撤回在 `revert()` 返回后
`hydrateTimelineFromProvider({force:true})`，`streamHistory()` 原样重放**未变**的这段 history，
于是它出现在重建后的时间线里，告诉用户执行 Reload agent 或重开会话。history 只增不减，后续
每次重建都会把历史里所有 canary 一起带出来（会看到多条）。`paseo-plugin/paseo-plugin.json`
的 requirements 现在只接受 Paseo ≥0.16.0 正式版，这条只作历史记录。

**顺序就是机制本身。** 放到 `request.completed` 之后，0.15 上它也会留下来，变成
「时间线没刷新」的**误报**。所以 `provider.ts` 的 `session.revert` 分支里，通知必须在回执
之前发出；`scope: "files"` 的撤回不动对话，没有可刷新之物，不发通知。顺序由
`harness/revert-check.mjs` 的源码位置门（`rewindCanaryNotice()` 的调用先于
`type: "request.completed"`）守着。旧的 `harness/host-contract-sim.mjs` 断言的是 0.14 截断
补丁的宿主行为，已随补丁一起删除；0.15 的宿主行为目前只有上面的源码依据（真机未复验），
**复验前别删改 canary**。

### 完成提示：成功与部分失败

canary 只回答"时间线刷没刷新"，不回答"这次撤回了什么"。所以每次**成功**的撤回都要再给出一条
completion 报告。它**不是** provider notice：宿主在整段撤回期间持有 foreground run lock
（`AgentManager.rewind` 的 `createPendingRun` … `finally settleForegroundRun`），锁在时
`enqueueSessionEvent` 把 provider 事件压进 `pendingRun.stagedEvents`，settle 时随 run 一起丢弃。
旧实现把报告排到猜测的 300 ms 之后发出，daemon 日志里已经出现过一次 1128 ms 的撤回——那次报告
被静默吞掉。**锁内发、锁外延迟发都到不了时间线，且都靠猜。**

现在的报告是**插件时间线行**：`paseo.agents.ref(agentId).timeline.append(...)`。daemon 的
`appendTimelineItem` 直接 `recordTimeline` + `dispatchStream`，不经 `enqueueSessionEvent`，
所以 run lock 吞不掉它；它也不进 provider history（`PluginAgentSession.history`），因此下一次
conversation 撤回重建时间线时不会像旧 notice 那样被重新带出来、越积越多。实现在
`server/rewind-notice-append.ts`。

**报告写入时机**。`conversation` 和 `both` 发起撤回前先订阅该代理的时间线。
Paseo 0.21.2 宿主提交 `timeline_retirement` 后，当前客户端收到 `rewind`，兼容客户端收到
`replacement`。两种事件都能触发报告写入。`files` 收到回执后直接写入。
订阅或事件超时会触发有次数上限的 `timeline.refetch` 复核，报告被重建清除时复用原 `noticeId`
补发。每个代理只允许最新报告继续复核，已发出的写请求按代理串行完成，旧报告不会覆盖新警告。

**插件进程怎么拿到 `paseo` 句柄**：provider 连接的 `connect()` 拿不到它（只有 launch 配置、
协议版本与能力位），句柄只出现在 hook / RPC 回调的 `PluginHandlerContext` 里。所以
`index.server.ts` 从 `agent.created` / `agent.turn_started` / `agent.turn_ended` /
`agent.permission_*` / `agent.archived` 这些 **`on` hook** 以及 `jobs.snapshot` / `goal.snapshot` /
`team.snapshot` 三个订阅回调（`server/pill-feed.ts` 的 `capture(context)`）里捕获它
（**绝不注册 `before("agent.session.open")`**，那会让宿主在插件起停时 invalidate 所有 agent 会话）。
daemon 重启后、第一次 hook 之前就可能发生撤回，所以客户端 bundle 加载时会调一次
`rewind.notice.arm` RPC 把句柄送进服务端。没有句柄的报告会排队，捕获后使用同一套订阅和复核流程。
写入失败时记录日志，并尝试通过 provider notice 提示用户。

文案在 `shared/rewind-notice.ts` 的两种 locale 表里，服务端按 `server/locale.ts` 的 `UI.rewind`
选取；计数取桥回执 `files.restored` / `files.deleted` 的数组长度（不是猜的 `count` 字段）：

- `conversation`：已撤回到这条消息
- `both`：已撤回对话，并恢复 N 个文件（删除 M 个）；回执没有 files 时为
  「已撤回对话，这条消息之后没有改动文件」
- `files`：已恢复 N 个文件（删除 M 个）；没有文件可恢复时为
  「这条消息之后没有改动文件，无需恢复」
- 部分失败（`files.failed` / `skipped` / `unrecoverable` / `error` 非空）：只保留
  「文件回退未完成」这一条 warning 行，不再发成功行。计数读不出来时退回不带数字的句子，绝不编数字。

**行 id 是固定的**（`rewind-notice`）：Paseo 按 `pluginId/id` 折叠插件行，所以同一会话里后一次
报告会**替换**前一条，而不是堆行；conversation / `both` 的重建还会把它整个清掉。

**旧的 session.notice 撤回行**（过去 300 ms 方案留下的）在 provider history 里，会被每次重建
带出来。客户端 transformer 用同一张文案表识别它们并返回空数组删掉，只对本插件文案生效；
canary（「撤回已生效」）不在表里，不会被误伤。

**胶囊（顶部 toast）**：客户端插件订阅该 agent 的 live 时间线
（`client/rewind-notice-live.ts`），收到本插件行（kind `dsh-rewind-notice`，带唯一
`noticeId`）时记一笔，行组件挂载时消费一次——live 到达弹一次，回放/重拉/重开会话不经过订阅，
天然不弹。旧实现靠 `client/newest.ts` 的 bulk/fresh 规则 + 6 s 时间窗猜"是否实时"，conversation
撤回重建时间线后行时间戳刷新、提交成批，胶囊被判 bulk 而不弹（离线复现）；这套判定已从胶囊
路径移除（`newest.ts` 仍服务于工具行脉冲）。监视器的订阅集合：目录里本 provider 且最近活跃的
agent（有上限），加上任何挂载过报告行的 agent（后者保证同一会话后续撤回一定有胶囊）。只有
「会话里还没有任何本插件行、且该 agent 不在最近活跃集合」的第一次撤回可能没有胶囊——行本身
照常显示。

- **不再有 reload 旁路，也不再有停放会话池**：一次撤回是同步的（桥完成 + 落盘后回执），0.15 的
  close/reopen 由宿主在 `revert()` 内完成，插件侧不需要 `paseo agent reload`、不需要 50ms 延迟、
  不需要按 DSH 原生 session id 接管旧进程。共享子进程仍只有一个（`provider.ts` 的进程池，
  `DshConnection.#pooled`），但它服务的是**所有会话**，与撤回无关。

### 权限预设：非命令写入

`/permission` 命令会留下 `command/run`/`command/done`，时间线上多一条用户没输入过的行。
改为调用 DSH 的投影 API：

```js
this.ctx.get('permissionPresets').set(session, name);
```

只 append `permission/preset` + `sandbox/mode` + `approval/policy`，无命令事件。已知偏差：
命令路径会额外注入一条「审批策略已变更」提示，本路径没有；会话头的预设控件仍显示当前值。

## 行为约定与边界

- 能力位声明 `session.revert.both`、`session.revert.conversation`、`session.revert.files` 三种。
  `files` 只恢复工作区、不动对话；daemon 对该模式不重建时间线，插件也不发 canary。
- 撤回**不可撤销**：不实现 `/unrewind`（Paseo 菜单本身就这么写）。
- 撤回是**同步**的：`session.revert` 在桥里完成（对话表面替换 + 落盘）后回执，宿主随即重建
  时间线（0.15+ 原生 replay，见「刷新」一节）。没有 reload 窗口，因此**没有**「正在回退，请稍候」通知、没有 prompt 门禁、没有
  15s 安全超时——这些机制随 reload 旁路一起删除了。
  **提示有两条，含义不同**：回执前的「撤回已生效」canary 是自证机制——live 投递在 rewind run
  lock 内被 `stagedEvents` 丢弃；Paseo 0.15+ 的 replay 会清空旧 history，canary 随之消失
  （预期行为，见上一节），所以必须在 `request.completed` 之前发出，顺序不能换。历史宿主
  Paseo 0.14（插件已不支持）曾靠 provider history 的重放在重建后的时间线里带出它。回执后的
  completion 报告是**插件时间线行**
  （`timeline.append`，见「完成提示」一节），报告这次撤回了什么（scope 与文件计数），绕过
  run lock、在任何宿主上都能留下；它在 conversation / `both` 的**时间线重建之后**才落行。
  并发的第二次撤回由桥的 `revertInflight` 守卫拒绝（`request.failed`，不是静默）。
- **当前可见对话的第一条消息不支持撤回**：撤掉它等于清空整个对话，而 Paseo 客户端对"重建后
  空对话"的 live 刷新不可靠（旧行会留在屏幕上，再点旧行报 `No provider revert token`）。
  桥在动手前就拒绝并返回可读原因（「首条消息禁止撤回」），**不改日志、不打断运行中的回合、
  不触发刷新**；后续消息照常撤回。
  菜单仍会显示：Paseo 的撤回按钮按 provider 能力位渲染，不按行隐藏（token 缺失只在点击时报错），
  按行隐藏需要上游新增"该行可撤回"的契约。
- 子会话（DSH 原生 child）不支持撤回：只读投影，没有自己的进程。
- 文件回退失败时：`both` 的对话仍然已经撤回，`files` 本来就没有对话变更；回执按 `files.failed` /
  `files.skipped` / `files.unrecoverable` 分类，**撤回前备份保留**（journal 不清理，重试撤回会再次
  恢复）；恢复计划本身失败则带 `files.error`。失败提示行以**插件时间线行**出现在**当前**时间线里
  （files 不重建对话，回执后直接追加，见「完成提示」一节）。注意 rescue 目录里是**被替换前的当前内容**（已含智能体
  改动），不是撤回前状态，别拿它当预编辑恢复材料。
- **对话作用域（conversation）不走文件层**：不拿文件闸门、不要求 `agent.runMaintenance`；
  它仍会发 canary（对话被刷新了，需要自证），`both` 与 `files` 才做文件恢复，其中只有 `both`
  同时改对话。
- 时间线折叠后仍会保留压缩前的完整对话（撤回只影响它自己那段）。
- **记忆类插件可能仍召回被撤内容（模型"记得"）——已知缺口，不在本实现范围。**
  撤回覆盖的是 DSH 的对话 surface 与工作区文件，**不触碰任何插件自己的存储**；记忆类插件
  （profile 里如 `dsh-memory`）另有一个库。触发条件是**被撤内容已经落进那个库**：
  模型在被撤回合里自己调了 `memory_add`/`memory_update`（立即副作用），或后台蒸馏泵已经把
  该切片落袋（渐进 `extract.minMessages` 门槛 + `extract.idleSeconds`，单回合未必落袋）。
  证据形状：后续回合起手前多出一条 `user/message`，`source.kind = "plugin:memory"`，正文里就是
  被撤文本；它的 seq **在撤回标记之后**（标记是 `source.kind = "paseo-rewind"` + `surfaceOp.replace`），
  不在被撤区间内，所以重放折叠删不掉它，`paseo/history` 里照样出现——Paseo 时间线上表现为
  「上下文注入 · memory」行，是**用户可见的注入行**，不是模型幻觉。
  `harness/rewind-e2e.mjs` 因此在克隆 profile 里**按行 id 禁用记忆插件**再测撤回
  （`REWIND_E2E_DISABLE_ROWS`，默认 `dsh-memory`；只改克隆，`--allow-real-profile` 下不生效）；
  `--with-memory` 可保留插件、把这条缺口当可观察行为打印出来（不判红）。真要"撤回也遗忘"，
  需要记忆插件提供**按会话/按 seq 遗忘**的公开接口，属上游能力。
- 由于首条被拒绝，本实现不会再产生"空对话"；历史上已被旧版本撤空的会话，重开时就是一个
  没有消息的空对话（不再额外插入提示行）。
- **子代理编辑已归并到根会话（2026-10-19 起）**：父会话 `both` 撤回会回退子代理在目标消息
  之后用 `write`/`edit` 改过的文件（含孙级；锚 = **派发/续接该子代理回合**的根人类消息）。
  这与 `dsh-rewind`/Claude Code checkpoint 的「子代理编辑不恢复」不同，是本项目的有意扩展；
  上溯失败（父会话不 live、header 缺 `parentSession`、血缘成环）时退化为旧行为（不跟踪）。
  真机验收见 FIELD-NOTES 第 59/60/61/62 条。
- **子代理取消的边界**：撤回覆盖派发回合时，桥用 `subagents.interrupt` 中止该子代理；调用后
  最多等 3s（`waitForChildren`，超时记 stderr）再执行文件恢复，但 `interrupt` 仍是
  fire-and-return，子代理可能在这之后才观察到信号并再写几笔；锚未知（桥冷启动前已在跑的
  子代理）时不取消（保守）；续接子代理在新 `turn/start` 刷新锚。若撤回时子代理仍有未记录的
  写入发生在恢复之后，该文件会按旧锚留待更早的撤回点，可能再也撤不掉。
- **rescue 副本不在界面提示**：撤回恢复/删除一个文件前会把**当时（已含智能体改动）的内容**
  复制到 `~/.dsh/paseo-rewind/<sessionId>/rescue/`，回执与插件日志都带路径，但 UI 只在
  `files.failed` 时提示。文件名带时间戳、按次独立；它不是撤回前状态——撤回前状态在 journal
  的 objects 里（恢复失败时保留）。若你在撤回前手动改过该文件，"改动被覆盖"需要自己到
  rescue 目录找回。
- **注册的 slash 命令行不可撤回**：命令行没有对应的 DSH `user/message`，因此没有可回退锚点；
  Paseo 的撤回菜单按 provider 能力位渲染，无法按行隐藏，点击会得到"没有撤回令牌"的错误。
  按行隐藏/禁用需要上游契约。
- **文件对象回收**：journal 先按语义裁剪（删掉「最早可撤回人类消息」之前的锚点，未来撤回
  永远选不到它们），再以 1000 个锚点为硬上限——超限会**记 stderr 警告**并丢弃最旧的可达
  锚点，之后撤回更早消息时这部分文件不再恢复（已知限制，不是静默）。撤回后按 journal 的
  引用集清理未引用的 `objects/`；带 pending 的捕获与 5 分钟内的新对象不回收（防止与仍在跑
  的子代理竞态）。rescue 副本按次独立（不会互相覆盖）。
- **重建后的首轮工作时长不含 provider/DSH 冷启动**：live 首轮从用户提交起算（含进程启动），
  但 DSH 日志里的 `user/message` 是进程启动完成后才写入的；重放只能用日志时间，所以首轮
  时长会少掉启动段（例如 live 5s → 重建后 2s）。后续回合不受影响，也没有可靠的持久化
  提交时刻可以还原（Paseo 未把提交时间传给 provider）——已知数据缺口。

## 验证

改动撤回或 `dsh-bridge/` 时按下列顺序验证。先确认内嵌桥已同步，
从仓库根目录运行。逐项判据见 [HARNESS](HARNESS.md#撤回链离线)。
部分离线检查需要本机 DSH 包或宿主类。重放时将示例路径换成获准读取的实际会话日志。

```bash
# 纯函数、接线与真实日志重放
node harness/revert-check.mjs        # 令牌/区间/前置/回执/文件层/canary 顺序/共享进程接线
node harness/rewind-notice-check.cjs # 完成提示的客户端半：文案/计数回退、旧 notice 过滤、live 监视器与接线
node harness/rewind-notice-delivery-check.mjs # 完成报告能否确定到达时间线；降级窗口（--degraded / --degraded-late）；canary 机制半
node harness/surface-check.mjs       # 只折撤回缝、compaction 保留、尾随事件
node harness/file-snapshot-check.mjs # 写前备份/新建删除/多工具/救援/上限；读后失败与 journal 失败进回执、损坏对象不写回、isError 已落盘仍记录
node harness/snapshot-lifecycle-check.mjs # 跨重启续号和旧 journal 歧义拒绝
node harness/factory-ownership-order-check.mjs # beginOwner 顺序与 runMaintenance 接线
node harness/file-mutation-gate-check.mjs # freeze 排空在飞写入，超时恢复准入
node harness/rewind-transaction-check.mjs # files-only 不 append/flush/prune、重复幂等、files-only 后 both 的 pre-image 仍正确
node harness/rewind-merge-check.mjs  # 父子归并：子/孙编辑落根会话 journal、断链 fail-open、取消策略
node harness/revert-shape-probe.mjs  # 真实 DSH Session：旧写法必抛、新写法通过、marker 不进上下文
node harness/replay-fidelity-probe.mjs /path/to/session.v4.jsonl.zstd
```

真实模型回合消耗 token。先按 [插件验证顺序](HARNESS.md#插件验证顺序)核对 `DSH_HOME` 隔离，
确认克隆里禁用了可能召回被撤文本的记忆插件。需要观察带记忆的行为时单独记录例外。

```bash
# 端到端（真 dsh --profile paseo，3 个真实模型回合；会消耗少量 token）
node harness/rewind-e2e.mjs
# 断言：成功回执、文件删除、history 折叠成 1 条用户消息、无 command/run、
#       第三回合（只取最后一次 turn/start 之后的 assistant 文本，且答案必须非空）
#       仍知道 ALPHA、不再知道 BETA、没有任何 plugin:* 注入行携带被撤文本。
# 克隆里按行 id 禁用记忆类插件（默认 dsh-memory），首部打印实际禁用了哪些行；
# node harness/rewind-e2e.mjs --with-memory   # 保留记忆插件，缺口只作为观察打印，不判红
node harness/rewind-merge-e2e.mjs    # 父写 + 子代理写 → both 撤回 → 两个文件都删除、子会话无 journal
```

最后验证宿主的 `agent-manager.rewind()` 及持久化重放路径。需要运行中的受支持 daemon
及 #8368 的宿主行为。该检查会在真实 daemon 上创建会话并执行模型回合，一次性 `DSH_HOME`
无法隔离宿主。取得真实环境授权后才执行下面的命令，缺少授权则记录此项未验证。

```bash
node harness/rewind-native-check.mjs --allow-real-daemon
```

子会话生命周期另由 `harness/subagent-check.cjs` 覆盖，运行 `node harness/offline-checks.cjs`
会构建所需插件和假桥。宿主侧核对撤回前后 DSH session id 一致、无持续 loading。
真机验收（新会话，能力位只对新会话生效）：发两条消息 → 撤回第二条 → 消息行消失、无
`/rewind` 行/回合页脚、文件回到消息前、模型不知道被撤内容；重开会话后仍正确。
canary 的可见性按上一节验：**live 一律看不到**；**Paseo 0.15.0+** 的 replay 清空旧 history，
canary 看不到是预期（看消息行是否消失，不要拿提示当刷新判据）。
父会话派子代理改的文件同样随 `both` 撤回回退（归并到根会话，见 FIELD-NOTES 第 59/60/61/62 条）；
撤回覆盖派发回合时该子代理被中断，锚更早的子代理继续运行且重开后保持 running；
`interrupt` 的 fire-and-return 边界见上文「已知限制」。

## 回滚

- 宿主：**没有补丁可回滚**（`local-patches/` 已删除，本插件从 0.16 起只支持 0.16+ 宿主）。
  回滚插件代码时也不用管宿主 dist——它从未被改过。
- 代码：`git revert` 撤回相关提交（或切回 `main` 重载插件）。
- 运行时：`git checkout main` → 重新生成内嵌桥（`node paseo-plugin/scripts/generate-bridge-assets.mjs`）
  → `paseo plugin reload dsh-paseo`。
- 外部状态：`~/.dsh/paseo-rewind/`（journal/objects/rescue）可直接清理，丢失的只是文件回退能力；
  旧实现残留（`~/.dsh/rewind-ledger`、`~/.dsh/rewind-git`、`~/.dsh/rewind-snapshots`）已不再读取。
- profile 备份：`~/.dsh/backups/paseo-profile-before-rewind-*.tgz`、`profile-bridge-before-file-layer-*.tgz`。


## 0.16.0 正式版复核（2026-11-16）

依据 npm 发布的 `@getpaseo/server@0.16.0`，`plugin-provider.js` 的 `revert` /
`ensureReplay` / `replayBinding` 机制仍是持久化句柄、关闭旧 binding、重开重放。
`agent-manager.js:3508,3563` 的历史落行仍仅传 timestamp，未传 event.turnId；
因此 #8053/#8054 的已知限制继续保留，不能把“完成通知按当前回合取回复”的另一处修复当成它。

`timeline.refetch({wholeTurns:true})` 适合读取某个结束回合并按 turnId 筛选；撤回完成提示是
独立 plugin notice，不属于一个模型回合，仍按 noticeId 检查投递和重建后的存活，不套 wholeTurns。
本轮验收分离线宿主重建与真实 daemon/UI 两层，离线通过不替代真机验收；详见
[Paseo 0.16 适配矩阵](PASEO-016-ADAPTATION.md)。
