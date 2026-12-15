# 团队（Agent Team）在 Paseo 中怎么工作

DSH 给 Lead 会话一个团队：任务板，加上（旧版）队员名单或（新版）子代理目录里的具名子代理。
本插件把它画成 composer 上的「团队」pill 和一个只读面板，并把时间线里的 `team_task_*` 工具结果画成字段卡。
**全程只读**：桥没有团队写通道，面板不放按钮（假成功比没有按钮更糟）。

## 两代形状（都要支持）

| DSH | 包 | `agentTeam` wire 视图 | 队员来源 |
|---|---|---|---|
| ≤ 0.2.1 | `dsh-experimental-agent-team` | `{members, tasks, failure?}` | 投影自带名单（Lead + teammates） |
| 0.2.2-rc.2+ | `dsh-agent-team` | `{enabled, tasks, failure?}` | **不在投影里**：包自己的投影注释写明「Current subagents are supplied separately by the existing `subagentCatalog` projection」（`lib/types/projection.d.ts`，`teamProjectionDefinition`）。插件在 DSH `listDescendants` 的 `continuable` 后代基础上，按桥侧 `#archivedClassifier` 补充过滤已归档条目（`archived !== true`），名字优先取 `path`，缺 `path` 时兼容兜底回退 `name`、再回退 session id；`label` 只作 description |

`shared/team.ts` 用**两个 strict 分支的 union**（`teamProjectionSchema`）解析这两代：既是旧又是新的混合形状、
或第三种形状，都是带 Zod 原因的 `rpc_failed`，不会被「剥掉未知键」后当成成功。解析后归一化成
`{enabled, members, tasks, failure?}`（旧代 `enabled` 恒为 true，因为旧投影只在有团队时存在）。

成员语义依据（DSH 0.3.0-rc.2）：`dsh-client-ui-agent-team` 的 `TeamBoard.tsx` 只画任务板（未启用时 `teamActivities` 返回空数组 `[]`、不渲染任务项），
成员目录由 `subagentCatalog` 独立提供；DSH 侧 `dsh-agent-team` 的 `TeamTaskBoard.resolveAssignee`
（`lib/types/task-board.js`）经 `subagents.listDescendants(root.id)` 在整棵子代理树中过滤
`kind !== 'diagnostic' && mode === 'continuable'` 的后代，并在 `member.path` 存在时写入 `ownerName`。
因此多级嵌套的可继续后代（`path` 含 `/`）同样属于团队成员，不同分支下的同名成员凭完整 `path` 区分并与
`TeamTaskView.ownerName` 对齐，`one-shot` 与非 `continuable` 条目则被排除。归档过滤并非 `resolveAssignee` 内建，
而是本桥 `#archivedClassifier` 在 `paseo/subagents` 中标记 `archived: true`（含归档父级下的后代）并由插件服务端补充排除；
若无名祖先或旧桥/历史数据导致条目缺少 `path`，插件按 `name ?? sessionId` 作兼容兜底。

## 数据源

| 数据 | 来源 | 持久 |
|---|---|---|
| 任务板、failure、`enabled` | DSH 的 `agentTeam` session projection，经桥已有的 `paseo/projections {sessionId, keys:["agentTeam"]}` 冷读 | 是（只写在 Lead 会话日志里） |
| 旧代名单 / 新代成员 | 旧代：投影自带；新代：桥的 `paseo/subagents`（DSH 的 `subagents.listDescendants`，插件只读、不登记边、不重放孤儿帧）。**只在看板可画时才读**：`enabled === true` 且有任务；否则 `members: []`，不发这次调用——避免无看板会话承担周期性目录读取开销（现为带缓存的 `listDescendants` + 懒读祖先，见 FIELD-NOTES 109） | 是 |
| 成员是否在跑（`running`） | 插件服务端自己：队员 = 本进程托管的同 id 子会话，且已收到过它的 live 帧 | 否（运行时） |

- **订阅** `team.snapshot {agentId}`，事件就是完整快照 `{available, team, error?}`（`shared/team.ts` 的 `defineSubscription`）。
- **`running` 缺省 = 不知道**。本进程没托管到的队员（例如在别的进程里跑）不带这个键，面板写「成员」，
  既不说「运行中」也不说「空闲」。把持久的 `active` 当成运行中，就是 FIELD-NOTES 里的静默降级。
  新代成员没有 `phase`（那一代的 `TeamMemberPhase` 只用于历史名单事件），插件也不编一个 `active` 出来。
- 服务端用共享 Zod schema 校验 DSH 的形状；不是这两代之一 → `rpc_failed` 带解析原因，**不会**画成空看板。
- 新代的成员读取失败（`paseo/subagents` 报错或抛错）是瞬态 `rpc_failed`，**不会**画成「0 名成员」。
- 没有该 agent 的会话、没有存档日志（`null`）、`migration-required`（缓存提示不是精确值）→ `team: null`，
  与 goal 的「我们看了，没有」同义。

### 错误分级（沿用 goal）

| 情况 | 码 | 客户端 |
|---|---|---|
| 桥没有 `paseo/projections` | `bridge_too_old` | 终态：移除 pill，console 一行；裸 `upsert` 不重启，**重连快照会重建它**（运行时可能已被插件 reload 修好，2026-11-09） |
| `unknown or unavailable projection key: agentTeam`（profile 没挂 agent-team bundle，**或 rc.3 上 agent-team 服务加载失败**——rc.2+ 对旧 profile 的 `maxMembers` 等配置抛 `TEAM_INVALID_CONFIG`，投影因此不注册） | `team_unavailable` | 终态：移除 pill（=「这个 profile 没有团队功能」，不是「没有团队」）；重建规则同上（裸 `upsert` 不重启、**重连快照重建**） |
| `unknown or not-yet-created session` / 会话 agent 已释放 | `session_missing` | 瞬态：退避重试，保留上次看板 |
| 其它抛错、形状不符 | `rpc_failed` | 同上 |
| projection 的 `failure` | 不是错误码 | 面板首行红字（DSH 原文），pill 图标变红；是否隐藏仍按 pill 可见性规则 |

## pill

- **可见**：`enabled === true` **且** `tasks.length > 0`——有任务就显示，没任务一律不显示。rc.3 的 `enabled: false`
  （用户在这个会话里关掉了团队）**即使还有历史任务也不显示**：DSH 自己的任务板对 `enabled: false` 直接返回
  空数组 `[]`、不渲染任务项（`dsh-client-ui-agent-team` 的 `TeamBoard.tsx`），任务与开关在新代是两份独立持久状态，
  所以关掉团队不会删任务。旧代没有这个开关，归一化后恒为 true。2026-11-06 用户决策：起了队员但没建任务时不亮 pill（此时面板只会写「N 名成员 / 暂无共享任务」）；队员数不再参与判断，无看板（`null`）也不显示。**全部任务 `completed` 后只再显示一次，只有点开并关闭面板后才隐藏；不点开时发送新消息不会隐藏**（照 goal 的 seen 机制，UI-v7）：面板关闭（经 `seen-close-gate` 确认）算看过，全部完成后 agent 从 idle 变 running（用户发了下一条消息）**不算**看过；签名 `teamAllDoneKey`（tasks 按 id 排序的 `id:revision`）变化（新增任务 / revision 变化）会重新显示一次。`seen` **存在 agent 的插件元数据里**（键 `dsh.teamSeen`，值就是 `teamAllDoneKey`，见 `shared/pill-metadata.ts` 与 `client/seen-metadata.ts`，2026-11-08 起、2026-11-11 换到元数据）：每次**确认关闭**把该 agent 的签名写一次（`paseo.agents.ref(agentId).setMetadata`），读随 agent 目录快照到达——注册 pill 之前就已知，所以不需要「读完前不推送」；app / 插件 reload、daemon 重启后已看过的全完成看板仍隐藏，不会先闪一下；写失败一条 console 且本会话仍隐藏（只 console 一次、不阻塞 pill）。原来的宿主插件设置文档（`team-pill-seen`、64 条上限、`invalid` 文档 `reset` 修复、跨端写冲突合并）随 0.16 端口删除。**移除 pill（agent 离开 / 无权限 / 终态）只清内存态，已落盘的签名保留**（2026-11-09）：签名只命中用户关过的那块全完成看板，抹掉它只会让重连 / 重试 / 终态恢复后重显示一次；新任务或新 revision 是新签名、照常显示。注意 `task-N` 是 journal 内计数器，同一个签名集合理论上可被 rewind 或重建的看板重新铸出（这一风险在「不移除」的路径上同样存在，旧的 `forget` 只覆盖移除这一条支路）。
  - **「面板关闭」必须是确认过的关闭**（2026-11-06 真机 bug 修复）：宿主打开 popover 时会把内容**重挂载一次**——`AnchoredSurface` 的 `FloatingSurface` 带 `key={placed ? "placed" : "measuring"}`（Paseo 0.15.0 `packages/app/src/components/ui/menu/menu-overlay.tsx:350`，注释在 :265 明说「Remounting on placement…」），先离屏测量再换 key 正式定位。所以 `unmount` 本身不是「用户关了面板」。规则是 `createSeenCloseGate`（`client/seen-close-gate.ts`，与目标 pill 共用，窗口 `SEEN_CLOSE_CONFIRM_MS` = 250ms）：卸载后 250ms 内又挂载 → 取消，不记 seen；卸载后一直没回来 → 记 seen。修复前的实现把任何卸载都当关闭，用户一点开、宿主测量完重挂载，seen 立刻写入 → pill 当场消失、任务板面板根本没显示出来。
  - 顺带：`present()` 只在 `visible` / `label` / `title` / `icon` 真变化时才 `registration.update`（`client/agent-subscriptions` 里的 `publishIfChanged` 已对**相同答案**去重；这里补的是「看板变了、按钮状态没变」仍会推一次 `update` 的情况，白让宿主重建按钮与 popover 页面）。
- **文字与 title 恒为「团队」/「Team」**，不带计数（title 同时是读屏名、桌面 tooltip、手机 sheet 标题）。
- **压缩成纯图标时图标偏右（2026-11-05 测量）**：宿主插件 pill 是 `composerPillStyles.body`（边框 1、左右内边距 12、gap 8）
  加 `styles.button { flexShrink: 1, minWidth: 0 }`（Paseo 0.15.0 `plugins/buttons/view.tsx:670`），内容从左排、不居中，
  宿主自带的 pill 不收缩，所以一行放不下时只有插件 pill 被压窄。被压到宽 `w` 时图标盒仍在左边 13 处，图标中心
  = 左边 + 21，pill 中心 = 左边 + w/2，偏右 `21 − w/2`：w=42 才居中；浏览器实测（宿主真实 `PluginComposerPills`）
  w=39.5 偏右 1.27、w=32 偏右 5.0、w=26 偏右 8.0；用户 iOS 截图（402pt 宽，@3x）这一格约 40.3pt 偏右约 0.7pt、团队约 31.3pt 偏右约
  5.2pt，与公式一致（当时目标与后台合用一格，该格写「1 个后台」；合并已于 2026-11-05 撤销）。收缩量按 flex-basis 分摊，
  所以 label 越短的 pill 被压得越窄：截图里那一格写「1 个后台」、团队写「团队」，团队就更窄、更偏。后台文字改成「后台」后，
  目标「目标」、后台「后台」、团队「团队」三颗插件 pill 的 label 等长、被压到同样宽，偏移一致，但不为 0（撤销合并后一行多一颗
  插件 pill，每颗会更窄，偏移按上式随之变大，这一点未重新实测）。插件的图标组件
  只画在宿主那个 16px、`overflow: hidden` 的盒子里，外框恰等于 14、在盒内居中（偏差 0，`goal-popover-render-check`
  有 ≤0.5px 断言）；往左挪最多 1px 就会被盒子裁掉，所以**剩下的偏移插件侧修不掉**，要改宿主（例如插件 composer
  pill 给 `minWidth: 42`，或内容居中）。
- **图标**：常规画 `Users`（`CornerRingIcon`）：有队员 `running === true` → 灰色 `Users` 右下角叠运行环；`failure` 或有成员创建失败 → 红色 `Users`；否则灰色 `Users`。**全部任务 `completed` → 绿色 `CircleCheck`（`statusSuccess`，与目标 pill 完成态同一标记；2026-11-06 用户决策）**，优先级 `failed`（红）> `complete`（绿）> `running`（环）> `idle`（灰）；无任务不读成 complete（此时 pill 本来就隐藏）。
  图标只在状态变化时 `update`，运行环不会每次轮询重启（jobs pill 的做法）。
- **各 pill 独立显示**：Paseo 0.15.3 起 composer 的 pill 轨道是横向滚动条（宿主 `packages/app/src/composer/tracks.tsx` 的 `ComposerTrackBar` → 横向 `ScrollView`），三颗 pill 可以同屏左右滑动浏览，所以**没有跨 pill 的可见性协调**（2026-11-06 定的「目标+团队同时可见时后台 pill 隐藏」与 `client/pill-deference.ts` 已于 2026-11-08 一并删除）：目标、团队、后台各按自身规则决定 `visible`。老宿主（<0.15.3）轨道不滚动，第三颗 pill 可能被裁切，这是已知限制，不用隐藏规则规避。
- 数据由**服务端订阅**推送（2026-11-11，Paseo 0.16）：`shared/team.ts` 的 `team.snapshot`，服务端
  `server/pill-feed` 每 agent 一次读、只在变化时推、无订阅者即停；客户端 `client/agent-subscriptions`
  负责 per-agent 生命周期与发布去重。三颗 pill 的 `visible` 互不影响。

## 面板（设计 T2 方向 B）

自上而下：failure 红行（若有）→ 成员标题行 → 任务分组「进行中 n」「可开始 n」「等待依赖 n」→ 折叠的「已完成 n ›」。

- **成员标题行（T7，方向 2）**：不逐个画成员行（Paseo 原生「查看子智能体」已列出并可打开成员）。一行：鲸鱼 16px +「DeepSeek」（手机、桌面都只写这个）
  +「N 名成员」+ 状态 chip，依次为：红「创建失败 N」、宿主运行环「运行中 N」、灰点「已停止 N」、宿主完成勾「N/M 任务完成」。
  **只数队员，不数 Lead（主会话）**：「N 名成员」、运行中、已停止、创建失败都只看 `role === "teammate"`，是否有运行态也只看队员；
  0 个队员但有任务时不写「0 名成员」，只剩「DeepSeek」与任务完成 chip（若有）。计数为 0 不出 chip；没有队员带 `running` 时不出
  运行中/已停止 chip（未知不是运行也不是停止）；「任务完成」是看板完成数（成员没有完成态）。不可点。
  - **chip 与 composer pill 区分**：高 18px（pill 约 28）、圆角 4px（pill 全圆）、无边框、无悬停填充、无箭头；底色 surface2，失败用 danger 浅底。
  - **一行放不下**：四档同构副本隐藏排版、`onLayout` 量宽，取第一个放得下的：全称 → 短称（失败/运行/停止/完成）→ 去「已停止」
   （进行中标题已有「N 个负责人已停止」）→ 去「任务完成」（已完成分组仍有计数）。「创建失败」「运行中」永不删、永不退化成纯数字。
- **负责人标记（T5）**：负责人名字取 DSH 的 `ownerName ?? ownerId`（`TeamBoard.tsx` 同序；新代的历史任务只有
  `ownerId`），与成员匹配先按名字（= 代理路径）、再按 session id。任务行 facts 里负责人名字后面：`running === true` → 宿主运行环（12px）；`running === false`
  （服务端确定该成员已不在跑）→ 灰色小标签「已停止」；`running` 缺失、成员失败/准备中、不在名单、未分配 → 什么都不画。
  只标未完成任务（已完成任务的负责人空闲是正常结局）。详情页负责人字段同理。「进行中」分组标题行尾追加「· N 个负责人已停止」
  （仅 N>0，只数 `running === false`）。背景：成员按指令认领后结束会话，DSH 不会自动 release，任务停在 in_progress；
  状态与分组仍完全按 DSH，不改判、不猜「已完成」。
- **任务行**：宿主任务列表的图标（`CircleDot` 运行蓝 / `Circle` / `CircleCheck` 删除线）+ `CircleDashed`（等待依赖）；
  facts「task-N · 负责人或未分配 · 等 task-x · 写入范围」；写入范围重叠警告翻成中文（未知原样）；描述最多两行（换行压成空格）。
  分组只看 **DSH 的 `ready`**，插件不重算：pending 且 `ready:false` 一律「等待依赖」。
- **任务详情页**：点任务行进入，面板内原地换页（不是宿主二级页：0.15 的 popover 内容注册不了 `MenuSurface pages`），
  顶部是宿主 sheet 头同款返回行（18px `ChevronLeft`），下面 subject、字段（状态 / 负责人 / 依赖 / 写入范围 / 提醒 / 修订）和完整描述（保留换行、可选中）。
  返回回到列表；打开期间任务从看板消失 → 自动回列表。
- 「已完成」用 jobs 面板「已完成」同一种折叠行（行尾计数 + 转 90° 的 chevron），默认收起。
- 空看板：「暂无共享任务」；读不到 / 首次轮询前：一行说明。

## 时间线字段卡

`team_task_create` / `get` / `update` / `list` 的结果（DSH 的 `TeamTaskView`，`additionalProperties:false`）严格解析：

- 单任务卡：状态图标 + subject + `task-N`；字段 状态 / 负责人 / 依赖 / 写入范围 / 提醒 / 修订；说明两行 +「展开」。
  `update` 卡顶部「动作 认领 · task-2」（DSH 的 8 个 action 有中英词，新 action 原样显示）。
- 列表卡：「N 个任务 · 筛选 状态=已完成」，每个任务一项，`nextCursor` 时末尾「还有更多任务，模型可翻页查看」。
- **解析不了就保留原始 JSON**（多一个键、少一个键、`deleted`、非 JSON、列表里有一项坏的）。
- **失败行**：从不画卡；DSH 原文在中文环境按 `client/locale.ts` 的 `TEAM_REFUSALS_ZH`（整句匹配，`Error:` 前缀可有可无，
  来源是 agent-team 包的 `TeamError`/`TeamTaskGraphError` 句子与工具包的 cursor/limit 句子）翻成中文放在行头和展开首行，
  原文仍在展开的红字里；不认识的句子原样，不加泛化文案。范围是团队工具（`team_task_*`、`spawn_teammate`、`list_agents`、
  `wait_agent`、`send_message`、`interrupt_agent`），其它工具的错误不过这张表。
- 服务端 timeline 不动（仍是 `unknown` detail）；卡的形状在 `index.client.tsx` 的 item schema 里声明，否则会被 `.strip()` 吃掉。

## 检查

见 [HARNESS.md](./HARNESS.md)「团队（team）链」：`team-server-check`（假桥；**两代形状 + 未归档可继续后代/多级路径/同名不同分支与归档/one-shot 过滤 + 投影缺失 + 目录读失败**
的用例都在里面）、`team-pill-check`（纯规则，含 `enabled: false` 可见性）、`team-popover-render-check`（jsdom 渲染），
以及 `tool-call-check` / `locale-check` 的团队段（`locale-check` 的拒句漂移扫描会检查装的哪一代包）。

## 未验证

- 真机：真实 DSH 会话里 `paseo/projections {keys:["agentTeam"]}` 的端到端返回、队员在另一个 dsh 进程时的「成员」文案、
  iOS 原生 sheet 上的详情页与滚动。
- `running` 依赖子会话的 live 帧：重开会话后、队员还没再发帧之前，队员显示「成员」（不是空闲），这是有意的。
