# 实战缺陷记录

这份文件是开发过程中**真实发生过**的问题清单，按发现顺序排列。每一条都写清了
症状、根因和修法。

它比 [ADOPTION.md](./ADOPTION.md) 更啰嗦——ADOPTION 把教训按主题归纳，这里保留
时间顺序和当时的错误判断。**如果你正在接自己的运行时，这份清单可以当检查表用。**

条目按发现顺序编号，并按发现它的那轮工作分段（基础契约 → 协议错配 → 能力声明 →
专项审计 → 会话恢复 → … → 客户端渲染 → 协议边界与子代理生命周期）。编号里的
`b`/`c`（29b、39b…）是同一症状的后续补记，不另起一个数字。

> **历史编号有重号**：早期按主题回填时，22–25、46–47 出现重号（其中 23 出现三次，其余各两次），
> 54 缺失。新增条目仍按末尾递增；引用旧条目请用「编号 + 标题」，不要只凭数字定位。

---

## 第一轮：基础契约

### 1. 会话事件信封解包

**症状**：时间线上只有用户消息，助手回复、推理、工具调用全部丢失。

**根因**：线上事件结构是 `{type, seq, time, data}`，载荷在 `data` 里，我按平铺结构读了。

**修法**：所有处理器统一从 `event.data` 取载荷。

### 2. draft features 会话

**症状**：每次改配置都报 `unknown or not-yet-created session: <id>`。

**根因**：Paseo 会调 `createSession` **只为读 composer 特性，从不 prompt**。我的
`plan/*` 和 `config/set` 依赖"agent 已存在"。

**修法**：配置类操作改为记录**待生效意图**（`pendingPlanMode`、路由、思考档位），
agent 创建时再应用。

### 3. sessionId 冲突

**症状**：Paseo 刷新/重连后用同一 id 重开会话，agent 直接报废。

**根因**：DSH 会持久化会话，同 id 再创建时回 `already exists`。

**修法**：捕获该错误后转为 `ctx.agents.resume`，历史与可用性都保住。

### 4. 无效思考档位

**症状**：切到模型不支持的档位会让**整个回合失败**。

**根因**：运行时对不支持的档位是硬拒绝，不是忽略。

**修法**：按 catalog 校验后再下发；不支持的档位忽略并记日志。

---

## 第二轮：协议错配（因为自造形状）

这一轮最贵。第一轮修复时我自创了不少协议形状，反而把 Paseo 自带的能力弄坏了。
最终全部改为**照抄 Paseo 自己的 Codex / Claude 适配器**。

### 5. 选项答非所问

**症状**：提问时选 A，结果给了个 B。

**根因**：Paseo 的共享提问 UI 通过 `updatedInput.answers[question.header]` 回答案
（字符串，多选用逗号连接）。我只读 `selectedActionId`，取不到就回退到第一个选项。

**修法**：按 `header` 取值，给缺失 `header` 的问题补答案键，`selectedActionId` 仅作兜底。

### 6. 每个问题都要提交一次

**症状**：3 个问题要点 3 次提交；期望是步进式、一次提交。

**根因**：我把每个问题拆成了独立卡片。Paseo 的设计是**一张卡片装多个问题**：
`input.questions` 数组配步进式选择器。

**修法**：整批问题合成一张卡片、一次提交。

### 7. 看不到计划就被要求批准

**症状**：直接弹出同意/拒绝，看不到计划内容。

**根因**：我自作聪明把计划从时间线里删了，只留审批卡。

**修法**：Paseo 的 Codex 适配器是**两个东西一起发**——时间线上一条
`detail: { type: "plan", text }` 的可读计划卡片，加一张审批卡片。照做。

### 8. 计划卡片形状自造

**症状**：计划卡片文案怪异，出现重复选项。

**根因**：计划该放 `input.plan`，我放了 `description`；按钮自己造了一套。

**修法**：按钮用 `Dismiss(deny, danger, dismiss)` + `Implement(allow, primary, implement)`，
与 Codex 的 `buildPlanPermissionActions()` 完全一致。提问卡**不要**带 `actions`。

### 9. 思考档位被弹回 off

**症状**：选好档位，一批准计划就变回 off。

**根因**：我给「不支持推理的模型」造了一个全局兜底 `off/low/high/max`，于是不支持
推理的模型也显示选择器；选中后校验又判定不支持而丢弃，Paseo 便把选择器弹回 off。

**修法**：`configState()` 只报**当前模型自己声明**的档位，没有就整个不显示；
provider 级默认值改成**所有模型都支持的交集**而不是并集。

### 10. 不支持插话 steer

**症状**：界面上根本没有插话入口。

**根因**：`prompt.steer` 是 Paseo 的能力位，我压根没声明。

**修法**：声明它并通过 `negotiateProviderCapabilities` 协商；`delivery: "steer"` 走
`agent.steer()`（注入当前回合），而不是 `followup()`（排在下一个回合）。

> 同一类错误后来又犯了两次：漏声明 `prompt.image` 让图片根本发不出去（见第 16 条），
> 漏声明 `prompt.command` 让 `/` 菜单一个命令、一个技能都不显示。**能力位是开关，
> 不是"锦上添花"**——漏了它功能整个消失，且不报任何错。声明完还要真的把数据补上：
> 命令目录走 `session.commands` 事件，缺了它菜单照样是空的。

### 11. 终止后对话就废了

**症状**：终止一次之后，再发消息就"续不上"了。

**根因**：`interrupt()` 直接 `kill()` 掉了子进程——**杀进程 = 会话报废**。我当时还在
注释里自我辩解"桥接没有取消方法，结束进程是诚实的选择"。

**修法**：新增 bridge 的 `session/cancel` → `agent.cancel({ kind: "user" })`，
只取消当前回合，会话与历史保留。

> **教训**：注释里开始给自己找理由（"诚实的选项"、"暂时只能这样"）就是信号。
> 这类地方几乎总是可以在上游找到正确的接口。

---

## 第三轮：能力声明与模型配置

### 12. 模型明明能推理，DSH 说不行

**症状**：某条中转路由上的模型没有任何思考档位可选；显式传 `reasoningEffort` 直接报
`does not support reasoning effort "high"`。

**根因**：**DSH 内置目录里这条路由没有推理元数据**，不是模型能力缺失。实测该网关：

- 基线响应就带 `reasoning_content`，`usage` 里有 `reasoning_tokens`（本来就在推理）
- 接受 `reasoning_effort`，且各档会真实改变推理 token 预算
- 但拒绝 `reasoning_effort: "off"`（`unknown variant`）

**修法**：在 profile 里声明 `reasoningEfforts`。

### 13. 声明推理后每个回合 422

**症状**：加上 `reasoningEfforts` 后，每个回合都失败：
`422 messages[0].role: unknown variant 'developer'`。

**根因**：一旦声明了推理能力，pi-ai 会改用 OpenAI 推理模型的 `developer` 角色承载
系统提示，而 DeepSeek 网关只认 `system`。

**修法**：同时设 `compat.supportsDeveloperRole: false`。**这两处必须成对出现**。

### 14. 没有 max 档位

**症状**：加上了档位声明，但只有 low/medium/high，没有 max。

**根因**：DSH 对 `xhigh`/`max` 的处理和五个基础档位不同——**缺键即视为不支持**，
而不是取默认值。

**修法**：显式列出 `max: max`。这一条现在由 `npx paseo-dsh probe`（仓库里是
`tools/probe-provider.mjs`，同一实现）自动覆盖。

---

## 第四轮：专项审计发现的静默降级

这一轮针对"未完成实现"做了一次专项检查。标记类注释（TODO/FIXME）一个都没有，
但**结构性的漏**藏得很深——靠关键字找不到，必须做交叉核对。

### 15. `session.usage` 从未发出

**症状**：用量读数永远是空的。

**根因**：DSH 把 token 记账挂在 `assistant/message` 事件上（它没有独立的用量记录），
我从没转发过 `session.usage`。

**修法**：在会话事件处理里映射并转发。字段对应关系：
`inputTokens` → `inputTokens`，`cacheReadTokens` → `cachedInputTokens`，
`outputTokens` → `outputTokens`。

### 16. 非文本内容块被静默丢弃（图片：三层，修了三次才通）

**症状**：发图片时，图片凭空消失，模型还煞有介事地回答了一个纯文本问题。

**根因（第一层）**：bridge 和 `DshProcess` **都已经支持** content blocks（含 attachment
store），只有最上层把它们映射成空字符串并传了 `undefined`——典型的"管线铺好但没接线"。

**修法（第一层）**：原样透传；遇到没有对应类型的块**抛错**而不是跳过。

**但这一层修完图片仍然不通**——因为它其实断了三层，每层都不报错：

| 层 | 症状 | 根因 | 修法 |
|----|------|------|------|
| Paseo 插件 | 带图 prompt 被直接拒绝：`Provider does not support prompt.image` | `CAPABILITIES` 里漏了 `prompt.image`，`negotiateProviderCapabilities` 把它过滤掉了 | 在 `CAPABILITIES` 里声明 `prompt.image` |
| DSH 请求投影 | 图片到了 DSH，但模型收到的是 `[image omitted because this model accepts text only; ...]` 占位文本 | 路由没声明图片模态，默认按 `[text]` 投影，图片被换成文字 | profile 里 `defaultInput: [text, image]` 或模型条目 `input: [text, image]` |
| bridge 附件入库 | 报错 `Declared image type does not match its bytes.` | Paseo 按**文件名后缀**判定 `mimeType`；一张 JPEG 存成 `.png` 就会以 `image/png` 声明 JPEG 字节，DSH 校验声明与字节后拒绝 | bridge 按**魔数嗅探**真实类型，不信任声明的 `mimeType` |

**教训**：一条"数据丢失"路径往往横跨多个组件，**每个组件都认为自己的上游/下游会处理**。
第一层修好时模型能"看到"附件已存在的证据（占位文本），但真正的像素仍被下一层丢掉。
判断图片是否真的通了，不能看"有没有报错"，要看模型描述的内容是否只有图片里才有。
`harness/plugin-check.cjs` 现在会断言 `prompt.image` 被声明，正是为了钉住第二层。

### 17. `sessions` 处理器硬编码返回 `[]`

**症状**：无（因为 `session.list` 能力没声明，Paseo 不会问）。

**根因**：桩代码。真被调到就是在撒谎——明明有会话却报空列表。

**修法**：删除该死代码；未知输入类型统一走下面第 18 条的失败分支。

### 18. 未知请求被报成"成功"

**症状**：无（同上，静默）。

**根因**：`send()` 的 `switch` `default` 分支发的是 `request.completed`。任何没实现的
输入类型都会被当成正常完成。

**修法**：改发 `request.failed` 并点名类型。

> **教训**：`default:` 分支里"当作成功处理"是静默降级的经典形态。
> 它和第 11 条的 `kill()` 属于同一类错误——**看起来能用，实际在骗人**。

---

## 第五轮：重载后会话不可恢复

### 19. 插件重载 / daemon 重启后，正在跑的会话挂掉且无法恢复

**症状**：改了插件或重启 daemon 之后，原本在跑的 agent 报
`[System Error] Provider connection closed`；继续对话则报
`Invalid plugin provider persistence handle`，再也接不上。

根因有**两层**，缺一层都修不好：

| 层 | 症状 | 根因 | 修法 |
|----|------|------|------|
| Paseo ↔ 插件 | 重开时报 `Invalid plugin provider persistence handle` | 插件从没在 `session.opened` 里给 `persistence`，Paseo 的 `describePersistence()` 返回 null，退化成 `{provider, sessionId:<裸id>}`；重开时它自己的 `decodePersistenceId` 要求 `sessionId` 以 `plugin:` 开头，于是解码失败 | 声明 `session.persistence` 能力，并在 `session.opened` 里带 `persistence: {version, data}` |
| 插件内部（bridge） | 即便拿到合法 handle，resume 也会抛 `cannot get property "sessions" without inject` | resume 分支里用了 `this.ctx.sessions`——cordis 里**没 inject 的服务必须用 `ctx.get()` 访问**，直接取属性会抛 | 改成 `this.ctx.get('sessions')` / `this.ctx.get('sessionProjections')` |

**判定标准**：DSH 会持久化会话（jsonl），所以只要能重开、且 `sessionId` 一致，
`ctx.agents.resume` 就能把历史接回来。可以这样自测：起一个 dsh→让它记住一个词→杀掉
进程→再起一个→用同一个 `sessionId` 问它那个词。答得出，说明恢复链路是通的。

> **教训**：`Provider connection closed` 只是"重载杀进程"的表象，真正让人接不上的是
> **能力位没声明 + 一个 inject 违规**。两个都不会在正常使用中报错，只有"重载一个活着的
> 会话"这条路径才会把两者同时暴露出来——所以**重载测试要单独做**，别指望日常冒烟能覆盖。



---

## 第六轮：上下文占用读数

### 20. 上下文占用（context window）永远是空的

**症状**：Paseo 的用量读数只有 token 数字，没有上下文窗口与占用百分比；按本次需求，
provider 显示名同步简化为 `DeepSeek Harness`，保留 Provider ID。

**根因有两层**：

| 层 | 根因 |
|----|------|
| 数据从未转发 | `session.usage` 只在 `assistant/message` 上取 `data.usage` 的 input/cache/output，从未带 `contextWindowMaxTokens` / `contextWindowUsedTokens`；而 Paseo 的占用读数**只认这两项**。DSH 自己有一整套回放式计量（`ctx.tokenMeter` 与 `sessionProjections.contextPressure`），但桥从没把它暴露出来。 |
| 语义容易搞错 | DSH 的 `TokenUsage.inputTokens` 是**未缓存**输入，缓存读写在独立桶里（`uncachedInputTokens` 与 `cacheReadTokens` 互斥）。累计计费用量不等于当前上下文；既不能只算未缓存输入，也不能把缓存桶重复相加。 |

**修法**：

- 桥新增 `paseo/usage`：读 `sessionProjections.snapshot(session, ['contextPressure'])` 的
  **客户端视图**——同路由时以 `projectedTokens ?? pressureTokens` 作为已用量，
  与 DSH 自己的上下文计**同源**。容量由 `llm.resolveModelInfo()` 按**当前路由**解析；
  选中路由与日志不同时，用 DSH `tokenMeter.measure()` 重新计量。缺数据即**省略**，
  不把旧路由容量当兜底、不硬编码窗口大小。
- 插件分别替换 token 统计和上下文统计，再合成完整 `lastUsage` 快照发送。Paseo 每次
  **整体替换** `lastUsage`，只发一半会抹掉另一半；新快照的未知字段必须清除旧值。
- 刷新点：会话打开/恢复（含 history skip，恢复后无需新回合即可显示）、步骤和工具完成、回合结束、
  `compaction/end`（压缩后占用应立即下降）、`configure`（切模型）。用递增 generation
  丢弃过期的异步响应，会话关闭后不再发事件。相邻步骤事件合并触发，不逐 token 扫历史。

**判定标准**：一次真实回合结束后，`session.usage` 应同时带 `inputTokens` 等数字与
`contextWindowUsedTokens` / `contextWindowMaxTokens`。`harness/plugin-check.cjs` 检查真实回合与
无新回合恢复；`harness/context-usage-check.cjs` 检查合并、旧响应、缺数据和关闭时序。
超窗或错误状态允许原始占用超过容量，不能为了比例正常而截断真实值。

---

## 第七轮：原生子代理可见性

### 21. DSH 原生子代理在 Paseo 里完全看不见

**症状**：DSH 能起子代理，父会话里也能看到 `subagent` 工具卡，但 Paseo 的子代理列表
是空的——没有独立子会话、没有子状态、没有子工具过程。

**根因有两层**：

| 层 | 根因 | 修法 |
|----|------|------|
| 能力位 | `CAPABILITIES` 缺 `session.subsession`，Paseo 会丢弃所有 provider 发起的子 `session.opened`（`runtime.js` 在父会话未协商该能力时直接判定连接失败） | 声明 `session.subsession`，并在子会话用 `restoration: "parent"` 打开 |
| 会话归属 | 插件按“一进程一会话”处理：`DshProcess` 的 `session.status` 丢掉 `sessionId`，`DshSession` 把所有事件一律以根会话 id 发出 | 桥透传原生 `sessionId` 并按 `session.header.origin === 'subagent'` 立即登记子会话；插件按 `sessionId` 路由到子视图，子状态/用量/时间线不再落到父级 |

**修法要点**：
- 桥新增 `session.child-opened`（来自子会话自己的 header：`origin:'subagent'` +
  `parentSession`，权威且即时；父日志的 `subagent/catalog` 作为兜底），并新增只读的
  `paseo/subagents`（`subagents.listDescendants`，排除 fork 继承事实，不加载/恢复子 agent）。
- 插件把子会话映射成 Paseo 原生 provider 子会话：`restoration:"parent"`、
  `parentSessionId` 指向父的 Paseo 会话 id（根）或子 id（嵌套）、能力位为空（只读视图）。
- 一个根进程仍是唯一所有者，子视图不拥有新进程；恢复（`history:"replay"`）时按
  `paseo/subagents` 的前序重建树并回放各自历史，不创建真实子 agent。

**第二轮修复（独立审查阻断项）**：
- **嵌套必须继续声明能力**：只读子会话也必须声明 `session.subsession`，否则它下面的孙级会
  触发 Paseo `runtime.js` 的父能力检查，**整条连接失败**。子能力只保留这一位，不含
  prompt/configure（仍是只读）。
- **协商门控**：把协商结果传给 `DshSession`；宿主没给 `session.subsession` 时不发任何子事件，
  父会话保持健康，而不是断连。
- **终态来自 `turn/end`**：子会话的 `turn/end` reason 决定终态——`completed`→completed，
  `aborted`→canceled，其余（error/max-tokens/blocked/interrupted）→failed；`agent/status idle`
  只在没有 `turn/end` 时兜底为 completed。恢复时按子日志最后一个 `turn/end` 还原终态，避免
  已完成/失败的孩子永远停在 running。
- **恢复覆盖 skip 与 replay**：每次 `session.open` 都重建子树；子历史按 `handle.inheritedEventCount`
  只回放**own-suffix**，fork 继承的父对话/兄弟工具过程不会被当成孩子的新消息。
- **父子身份隔离**：子 provider id 采用 root-scoped 形式（`<rootPaseoId>:sub:<nativeChildId>`），
  两个根观察同一 native 子会话不再冲突；权限卡 id 也带会话前缀，父子同 `toolCallId` 不串。
- **父未就绪先缓冲**：root `session.ready` 之前、或嵌套子先于其父到达时，子 opened/事件/状态
  进入有界缓冲，root ready 后按序释放；不丢弃最早输出，也不提前于父 opened 发送。
- **label 补齐**：桥先登记子会话身份但不立即 open，等子自己的 `subagent/descriptor`（或父
  catalog）拿到 label 后再首次 `session.child-opened`（宿主只在首次 attachChild 抓 title）；
  缓冲有上限，溢出则无标题打开，绝不丢输出。
- **列举失败要诚实**：`paseo/subagents` 在服务缺失时返回 `available:false`、读取失败时带
  `error`、不可读分支进 `diagnostics`，绝不返回 `available:true` 的空数组假装成功。

**第三轮修复（root 已 ready 后的孙级乱序）**：
- root 已 ready 时，孙级 `session.child-opened` 可能先于父 child-opened 到达：此时该子只进
  `#pendingOpened`，其后续 event/status 会被误判成 ghost 丢弃；父随后 opened 也不再触发
  flush，孙级卡住且最早输出丢失。修法是：event/status 遇到“已知但父未到”的子时也进有界缓冲
  （`#isPendingChild`），每次新父成功注册后都 flush，而不只在首次 `markRootReady`；
  flush 只释放已能解析父边的子树与事件，仍未解析父的 held 事件保留（不清空），并用
  `#flushing` 防重入、`#bufferOpened` 去重防重复 opened。完全未知的 ghost 仍只记诊断、不落父。
- 回归：`harness/fake-dsh-bridge.mjs` 新增 `nested` 模式（root ready 后，great→grand→parent
  逐层先于其父通知，且孙级最早消息/状态先到）；`harness/subagent-check.cjs` 断言父先 opened、
  孙/曾孙按序 opened、最早输出各保留且只一次、宿主父能力门控通过、ghost 仍被丢弃。

**宿主限制（Paseo 0.11.2 起，至 0.14.0-beta.1 仍成立；已由本机补丁兜底）**：
`agent/plugin-provider.js` 的 `acceptChildEvent` 只消费子会话的 `timeline.item`、终态
`session.turn`、`session.runtime_failed`/`session.closed`；**忽略** `session.turn started`、
`session.usage`、`session.permission`。因此：
- 子卡首次打开即 `running`（`attachChild()` 里唯一的 `status: "running"`），可续接子代理
  **二次运行**的 `started` 不会把卡片状态恢复成运行中（终态仍会更新）。这不是插件能修的，
  需要 Paseo 核心补丁——见下面「本机补丁 childRunning」。
- 给子会话发 `session.permission` 并不能让 Paseo 出现审批 UI。桥的 `owns()` 仍只覆盖根会话，
  子会话的问题**不转发**给 Paseo（避免挂起或误归属父会话），保持 DSH 自身的子代理审批语义。
- 插件仍以正确的子 `sessionId` 发出 started/usage/permission 事件（不丢弃、不冒充父级），
  只是当前宿主会忽略它们。

**本机补丁 childRunning（2026-10-28）**：`~/.paseo/local-patches/apply-rewind-history-truncation.mjs`
的第三个 target 改掉宿主那两行——`:1262` 去掉 `&& event.state !== "started"`、`:1266` 的
status 改成 `event.state === "started" ? "running" : event.state`。子卡 status 在
`agent/provider-subagents/store.js` 是 sticky 字段（`event.status ?? previous?.status ?? "running"`），
一次 upsert 即恢复，title/description/toolCallId/cwd 全部保留，不需要动 usage/permission。
DSH 团队成员（`spawn_teammate`）与普通子代理走**同一条** `child-opened` 通道（`dsh-subagent`
写死 `origin: "subagent"`，桥只认这个字段），所以这个补丁一并修好团队成员。

三条本机实现上的坑，都实测踩过：
- **marker 不能与 rewind 共用前缀**：`countOccurrences` 是子串扫描，同一文件里若新 marker 以
  `LOCAL PATCH (paseo-dsh)` 开头，会把 rewind 的 marker 数从 2 顶到 3+，当场判 half-patched
  并拒绝。故用独立的 `PATCH(paseo-dsh): child running`。
- **备份名不能落在 rewind 的候选集里**：rewind 的 `latestBackup()` 按 `plugin-provider.js.orig-`
  筛；字母序里 `…orig-childrunning-…` 排在 `…orig-<时间戳>-…` 之后，会被当成最新 rewind 基线
  选中（而它带着 rewind 补丁），revert 会以 `backup-is-patched` 拒绝，等于 rewind 再也回滚不了。
  故改名 `plugin-provider.js.childrunning-orig-*`，让两个命名空间从构造上不相交。
- **`--revert` 顺序必须与 apply 相反**：每个 target 的备份都是整文件快照，rewind 先回滚会连带
  清掉 childRunning 补丁，使它误报 `revert-noop`（终态仍干净，但报告误导）。故 revert 时
  childRunning 先跑。

**已知残余风险**：子会话发 `started` 后进程崩溃且不发终态，子卡会停在假 `running`。但这并不比之前更糟——首次 `attachChild` 本来就给 `running`，父 agent 关闭时 `agent-manager.js`
`cancelRunningProviderSubagents()` 会兜底改 `canceled`。另有一个**正向副作用**：
`runtimeHasNoPendingWork()` 里 `!providerSubagents.list(agent.id).some(child => child.status === "running")`
现在能正确看到二次运行的子代理，父 agent 的回收时机变得更准确（此前会误判为无工作）。

### 23. 撤回一次之后，第二次撤回报 "No provider revert token for message …"

**症状**：同一个会话里撤回第二次（或第一次撤回之后再撤回别的消息），报
`No provider revert token for message user:msg_…`，撤回失败。会话重启后又能撤一次，然后同样复发。

**根因：本机 rewind 补丁自己的回归**，不是上游问题。补丁的 `truncateHistoryFrom()` 为了清掉
「被丢弃分支的翻译缓存」，把 `revertTokens` **整表清空**。但 `revertTokens` 不是纯翻译缓存：
它是 `revert()` 下一次要读的**查找表**（`plugin-provider.js` 的 `revert()` 第一行就是
`this.revertTokens.get(messageId)`）。而 `streamHistory()` 只是 `for (const event of this.history) yield event`，
**从不重跑翻译**，所以清空的表永远不会被重新填充——第一次撤回把表清空，之后每次撤回都查不到 token。

对照实验（`PluginAgentSession` 真类 + 假 bridge，4 条带 token 的 timeline 项）：

| 版本 | 第 1 次 revert | 之后 tokens | 第 2 次 revert |
|---|---|---|---|
| 0.14.0 基线（无补丁） | ok | 4 | ok |
| 旧补丁（`revertTokens.clear()`） | ok | **0** | **ERR No provider revert token** |
| 修好后（只 delete 被丢弃分支的 id） | ok | 2 | ok |

**修法**：截断前先收集被丢弃分支的 provider item id（`item.id` 与 `item.messageId`），
只对这批 id 做 `revertTokens.delete(id)`；`timelineSnapshots` 仍可整表清空（它确实是纯翻译缓存）。

**连带的第二个缺陷：幂等判据只看 marker 数，导致修好的补丁体永远上不去。** `applyRewindPatch()`
原本 `markers === 2` 就报 `already-patched` 并 return——而注入的方法体是**这个脚本的一部分**，
改好方法体后，存量安装的 marker 数仍然是 2，于是永远跳过，修好的 `delete` 版永远写不进磁盘。
修法是新增 `rewindPatchStaleness()`：marker 数对时再比对**方法体的代码行**（丢注释、丢空行、
逐行 trim，所以重排缩进或改注释不误报），不一致就视为 stale，从最新的无 marker 备份重建后重打。
`--check` 也接了这条判据，否则它会对着旧补丁体报 `patched (2/2 markers)`——正是这个模式要防的假绿。

两条实现上的坑（都是先踩后改）：
- **不能用缩进定位方法体的闭合括号**：`truncateHistoryFrom` 自身的方法体里，`for` 循环的 `}`
  和方法的 `}` 是同一缩进（4 空格），按缩进扫描会提前结束，把每个**正确**的补丁都判成 stale。
  改成大括号配对计数（`matchClosingBrace`，跳过字符串/模板字面量/注释）。
- **不能用 `lastIndexOf("/**")` 回找方法起始**：方法体内部有自己的注释，会截断比对范围。

**判定标准**：`harness/subagent-check.cjs` 用脚本化假 `dsh` 断言能力位、父子归属、
多子混排、未知子不误归属、子只读拒绝、恢复去重、**Paseo 父能力门控**、**无 subsession 保持
父健康**、**父未就绪缓冲**、**同 toolId 权限隔离**、**turn/end 终态**、**skip/replay 重建**、
**fork own-suffix**、**两个根同 native 不冲突**——全程不启动真实子代理。

---

## 第八轮：运行中插话打断前台子代理

### 22. 运行中发消息会打断正在等待前台子代理的回合

**症状**：在 Paseo 里给一个**正在运行、正等待前台子代理**的 DSH 父会话发消息，父回合会被
取消，前台子代理随之被 abort。同样的操作在 DSH 自身里不会打断——消息以插话（steer）方式
进入当前回合。

**根因**：插件把插话的回执**谎报**成了新回合。Paseo App 默认 `sendBehavior: "steer"`，运行中
发消息走 daemon 的 `steerOrReplaceActiveTurn`：它要求插件回 `result.type === "steer"` 且
`turnId === expectedTurnId` 才算 accepted，而 `expectedTurnId` 是开启该回合时**首次
`session.prompt_result`** 报的 turnId（`agent-manager.js` 的
`startPendingForegroundTurn → openActiveTurn`；provider 自己随后的 `session.turn started`
在前台回合上会被 `onStreamTurnStarted` 抑制）。本仓库 `#emitPromptAccepted` 无论 `delivery`
是什么都回 `{type:"turn"}`，于是每次 steer 都被判 `unavailable`，daemon 随即
`replaceAdmittedForegroundTurn` → `cancelAgentRunBefore` → 插件 `interrupt()` → 桥
`session/cancel` → DSH `agent.cancel({kind:'user'})`：当前回合被取消，绑在该回合 abort signal
上的前台子代理被中止。附带后果是同一段文本先被 `agent.steer()` 注入一次、又被替换回合作为
prompt 重发一次。

**修法**：
- `delivery === "steer"` 且确有运行中的回合（`#turnId !== null`）时，回
  `{type:"steer", turnId: this.#turnId}`；其它情况维持 `{type:"turn"}`（无运行回合时不谎报
  steer）。steer 路径不触发任何 cancel/interrupt。命令路径（`{type:"completed"}`）不变。
- 顺带消掉一个 turnId 竞态：`prompt()` 在**开启新回合**时（`delivery !== "steer"` 且
  `#turnId === null`）先预发 `#turnId = \`turn:${clientMessageId}\``，让**首次 prompt_result**
  与随后 `session.turn started` 的 turnId 按构造相等——daemon 绑的是前者，steer 必须重复它。
  真实 DSH 下 running 状态本就先于 prompt 回复到达，预发是**防御性**的、不依赖该跨进程时序，
  同时兼作回归锚点。prompt 启动失败时把预发的 id 复位为 null，避免留下幽灵回合 id。

**判定标准**：`harness/steer-check.cjs`（17 项）用脚本化假 `dsh` 断言：运行中 steer 被准入且
`turnId` 与 `session.turn started` 一致、steer 不产生任何 `session/cancel`、消息只投递一次
（无重复 user_message、无重复回合）、无运行回合时 steer 如实回 `turn`、父 steer 不影响子会话
终态、失败后 id 复位且下一次回合仍一致、命令仍回 `completed`。假桥新增 `steer`（真实时序：
running status 先于 prompt 回复）与 `late`（合成的防御性反序，非真实 DSH 时序）两个模式，以及
`failonce`（首个 prompt 被拒）。真实 daemon 的 before/after 验证（重载插件后给等待前台子代理
的会话发消息，观察子代理是否继续跑完）由主会话在部署后进行，本仓库不做。

**已知窄边界（未修，均比原行为更窄）**：

| 项 | 说明 |
|----|------|
| 失败复位可能丢掉已开回合的 id | `prompt()` 失败时只在**本次调用预发过 id**（`issuedTurn`）的情况下把 `#turnId` 复位为 null。只有桥在 `followup()` 之前就抛错（尚未进入 running）时，复位才是安全的；若失败发生在 DSH 已同步进入 running、插件已发出 `session.turn started` 之后，复位会丢掉这个仍然存活回合的 id，之后 idle 不再发 `session.turn completed`。daemon 侧仍能靠 `turn_failed` 收敛，只是语义变脏。属本轮新增逻辑的窄边界，未改行为，如实记录。 |
| 无回合 steer 回 `turn` 会在宿主侧留一个悬空 id | 无运行回合时 steer 回 `{type:"turn", turnId}`，`@getpaseo/server` 的 `plugin-provider.js` `accept()` 会把 `turn` 结果的 turnId 加进 `activeTurnIds`，而该回合不存在、永远没有终态事件把它移除，仅在该连接 `connectionClosed` 时可能多报一次 `session.runtime_failed`。这是宿主行为；原实现**所有** steer 都回 `turn`，所以本轮是收窄而非新增。 |

---

## 第九轮：Paseo 注入的工具全部缺席

### 23. Paseo 注入的 MCP 工具一个都没到 DSH

**症状**：无。会话照常开、照常答，只是模型手里没有 `mcp__paseo__*` 工具——不能
`create_workspace`、不能 `send_agent_prompt`、不能 `respond_to_permission`。同一个 Paseo 里的
opencode 会话有这些工具，插件接入的 DSH 会话没有。

**根因**：Paseo 对**插件 provider** 的能力写死了 `supportsNativePaseoTools: false`
（`@getpaseo/server` `agent/plugin-provider.js`），所以它拿不到 opencode 那种原生工具通道
（opencode / opencode-v2 / omp 走 Paseo 自己塞进 opencode 的 `bridge-plugin.bundle.mjs` 加本地
HTTP bridge；此时 Paseo 用 `resolveProviderLaunchConfig → stripInternalPaseoMcpServer` 把内部
`paseo` MCP server 从 launch config 里剥掉，避免重复注册）。插件 provider 唯一被给的通道就是
`session.open` 的 `config.mcpServers`，其中含 Paseo 注入的
`{ type: "http", url: "<daemon>/mcp/agents?callerAgentId=<agentId>" }`。

而本仓库插件从 `provider.ts#open` 到 `session.ts` 再到 `dsh-process.ts` **完全没有读这个字段**，
也没有读 `config.toolPolicy`。Paseo 以为递到了，DSH 以为上游没配，全程零报错——与第 15/16/17/18
条同一类静默降级。

**修法**：

- `provider.ts#open` 把 `config.mcpServers` 传给 `DshSession`；`session.ts` 原样透传给
  `DshProcess`；`dsh-process.ts` 在 spawn 前翻译成一份 **per-session `--patch` overlay**，
  命令行加 `--patch <file>`。DSH 只在启动时接受 MCP server（`dsh-mcp-client` 是 profile 条目），
  而注入的 URL 带 `callerAgentId`，所以 overlay 不能放进共享 profile。
- 映射：`stdio` → `stdio`（`command`/`args`/`env`）；`http` → `streamable-http`
  （`url`/`headers`）；`sse` **响亮失败并点名 server**（`dsh-mcp-client` 只有 stdio 与 Streamable
  HTTP，降级试连会报一个语义不准的错）；`alwaysLoad` 忽略（加载提示，不是能力）。
- 每条都带 `failOnStartupError: true`：连不上时 DSH 打印 `warning: 1 entry did not activate`
  加具体错误（子进程 stderr 已被插件转发），进程照常启动——响亮，但不把会话搞挂。
- patch 文件含 MCP auth token，写进 `mkdtempSync` 的 0700 目录、文件 0600，进程
  `exit` / `error` / `kill` 时整目录删除。

**判定标准**：`harness/mcp-injection-check.cjs`（当时 8 项，后来随审查不断加用例——**不写死
数量，跑一次看它自己报的数**）用脚本化假 `dsh` 断言：`http` server 变成
`--patch` 且映射为 `streamable-http`（url/headers 原样）、`failOnStartupError` 为真、`stdio`
server 保留 command/args/env、无 `mcpServers` 时**不**加 `--patch`、`sse` 回 `request.failed`
并点名 server 且不 spawn 进程、patch 文件随进程一起消失。假桥新增 `DSH_FAKE_ARGV`（记录自身
argv 与 patch 内容），因为没有任何 bridge 帧能反映启动参数。

**未做**：`config.toolPolicy.preapproved` 不转发。它要求运行时预授权指定的 MCP 工具，而 DSH
没有这个概念（由它自己的 permission preset 决定）；硬造一个等价物等于自造协议形状。

---

## 第十轮：权限档位的显示名

### 24. 权限档位只能显示原始 key，配了显示名也不生效

**症状**：Paseo 的 Permissions 面板列出 `read-only` / `workspace-write` /
`danger-full-access`。DSH 的 `dsh-permission-presets` 本来就支持给每个档位配
`name` / `description` 当显示名，但配了也不显示。

**根因**：桥把显示名截断了。`dsh-bridge/lib/server.js` 的 `paseo/permission` 返回
`presets: [...service.names]`——`names` 只有表键；DSH 的
`PermissionPresetService.catalog()` 才带 `PresetOption { value, name, description }`。
插件于是只能拿 key 当 label（`session.ts` 的 `label: name, value: name`），而面板标题
和选项标签其实都是它自己传的字符串——它有能力呈现，只是手里没有显示名。

**修法**：

- 桥改用 `service.catalog().options`，每个档位返回 `{ value, name, description? }`；
- 插件用 `name` 当 label、`value` 当值——`value` 仍是 `/permission` 接受的表键，所以
  改标签不影响行为，部署自定义的档位也自动生效；
- 显示名由部署在自己的 profile 里声明，插件不硬编码任何语言。
- 面板标题 `Permissions` 保持英文：它没有任何 DSH 配置能覆盖，写死中文会把这层语言
  偏好塞进一个给所有人用的插件。

**判定标准**：`harness/plugin-check.cjs` 新增一项，断言 permission 的每个 option 同时
带非空 `label` 与 `value`。桥若退回只返回 key，`preset.name` 会是 `undefined`，这一项
立刻红。profile 配好显示名后，该项输出
`只读=read-only, 工作区可写=workspace-write, 完全访问=danger-full-access`。

**已知取舍**：DSH 的 per-preset `description` 桥会带出来，但 Paseo 的
`ProviderSetting` select 选项没有 description 槽（只有 `{label, value}`），所以描述暂时
到不了界面；桥保留它是为了将来有位置显示时不必再改协议。

---

## 第十一轮：整步快照导致"半天不出、突然一大批"

### 25. 助手文本不流式：模型一步结束才整段出现

**症状**：界面长时间没有任何内容，然后一个模型步的全部输出（推理 + 正文 + 工具行）
一次性出现。真实会话日志统计：`step/start` 到 `assistant/message` 的静默间隔中位数
9.1s、p90 20.2s，占回合墙钟的 68%。

**根因有两层**：

| 层 | 根因 |
|----|------|
| 数据源粒度 | DSH 的**持久**事件 `assistant/message` 只在 step settle 时 append 一次，携带整步内容；逐 chunk 的过程在进程内以 `agent/assistant-stream` 瞬时帧发出，从不进会话日志。 |
| 桥没有订阅瞬时帧 | 桥只订阅 `session/event` 和 `agent/status`，所以中间过程在 DSH 进程里就被丢掉了。插件只能拿到整步快照，无法自行"变出"流式。 |

而 Paseo 侧**本来就支持增量**：`@getpaseo/server` 的 `plugin-provider.js`
`mapTimelineItem` 对同 id 的 `assistant_message`/`reasoning` 做前缀差分，Paseo 自己的
Antigravity provider 就是这么发的（`id` 与 `messageId` 同值、文本单调增长）。桥没订阅
瞬时帧，等于声明了流式却没有数据源——正是本仓库最忌讳的"能力声明与数据源不一致"。

**修法**：

- 桥订阅 `agent/assistant-stream`（`{global: true}`：它是 agent 作用域事件），用
  `@deepseek-ai/dsh-llm` 导出的 `BlockAssembler` 把 chunk 折成 text/reasoning，按
  **100ms** 节流，用 `session.event` 信封发一个桥自有类型 `paseo/assistant-delta`
  （`{turn, step, text, reasoning}`，都是全量快照）。复用 `session.event` 是为了让插件
  已有的根/子会话路由和 held-child 缓冲原样生效。
- 插件 `timeline.ts` 把该类型折成稳定 id 的 `timeline.item`（`assistant:${turn}:${step}` /
  `reasoning:${turn}:${step}`），并且 **`messageId` 必须等于该 id**。Paseo 的合并要求
  相邻行的 `turnId` 相同、`messageId` 一致；此前持久项用的是 DSH 的 `message.id`，与增量
  项的 id 不同，会让最终消息另起一行、文本重复。
- 节流必须放桥侧：每个 token 一个 JSON-RPC 帧会把 stdio 打爆。终态持久事件覆盖尾差
  （通常差值为空，Paseo 直接丢弃，不会重复）。
- **Paseo 只合并"相邻"的同类行**，所以流式最容易被两个细节切成碎片，两个都要防：
  1. 一帧里 reasoning 和 text 同时增长时，插件会交替发两种 item，同类行不再相邻。
     桥因此**只发送本次变化的那一半**（未变的半边省略），让每一半的行保持连续。
  2. durable `assistant/message` 在最后一个 chunk 之后才 append；若节流把尾巴压住了，
     durable 会带来一个 Paseo 没见过的差值，落在正文行之后又把回答切开。桥在转发
     durable 之前先**强制刷出**实时快照，使 durable 的差值恒为空。
  这两点都是"日志看着对、界面被切成多条消息"的静默错误，只有按 Paseo 的合并规则投影
  才能断言（`plugin-check.cjs` 新增了该项）。

**判定标准**：

- `harness/stream-probe.mjs`（真实 `dsh --profile paseo`）：一步内应出现多个
  `paseo/assistant-delta`，文本前缀单调增长，durable 消息被最后一个快照覆盖，首个
  delta 远早于 settle，且按 Paseo 规则投影后每种类型只有一行。
- `harness/assistant-stream-check.cjs`（假桥，离线）：断言同一 `turn:step` 的
  `assistant_message` 出现多次、前缀增长、`id === messageId`、持久项不另起一行。
- `harness/plugin-check.cjs`（真实回合）：`live streaming does not fragment an assistant
  step across rows`——每个 `messageId` 投影后恰好一行。

**已知限制**：Paseo 的时间线是 append-only，没有"撤回"。一次在**已经流出一部分文本后**
才失败重试的 attempt，其已发出的前缀会留在界面上（桥在每次 `start` 重置组装器，不会把
两次 attempt 混成一份，但无法收回已经发出去的帧）。仅影响流式途中失败重试的罕见路径。

---

---

## 第十二轮：客户端渲染（思考行与工具行）

Paseo 的 provider 协议只负责把时间线项送到 App，**长什么样由 App 决定**。插件能改的只有
两处：`addTimelineTransformer` + `addTimelineRenderer` 替换单个内置项。这一轮给插件加了
客户端入口（`index.client.tsx` + `client/`），只替换推理行和工具行，不动 Paseo 本体。

### 26. 推理行要像 dsh web：单行滚动 + 点击展开，且不能抖动

**症状**：第一版按 `phase === "streaming"` 决定展开/收起，结果思考过程中行会反复开合，
思考完才停下。

**根因**：宿主的 `phase` 不是"还在流式"的可靠信号。宿主对 thought 的判定是
`"thought"===kind && "loading"===status`（宿主 bundle 里
`I = ("assistant_message"===kind && "streaming"===c) || ("thought"===kind && "loading"===status) || ... ? "streaming" : "complete"`），
而 chunk 一落定 status 就在 loading/ready 之间翻，于是 `phase` 抖。

**修法**：不看 `phase`，看 `useRevealedText` **返回文本有没有变长**。变长就 latch 成
"流式中"；只有在"文本不再变长 **且** 宿主报 complete"时才落定。折叠态是标签和滚动行
**同一行**（`思考中… <当前行>`），点击才展开全文，右侧不加箭头。

### 27. 工具行要保留 Paseo 自己的图标和单行形状，展开才给格式

**症状**：第一版把工具行整个换成自定义的圆点 + 纯文本，图标没了；展开的 diff 是一整片
没有颜色；短输出还默认展开，跟推理行的单行风格不一致。

**根因**：替换 timeline item 就是**整项替换**，Paseo 原生的工具图标、单行摘要、展开里的
代码高亮全都会丢。要"看起来还是原来的"，就得自己复刻。

**修法**：
- 图标照抄宿主的映射（`resolveToolCallIconName`）：`shell → SquareTerminal`、
  `read → Eye`、`edit/write → Pencil`、`search/fetch → Search`、`sub_agent → Bot`、
  `plan → Brain`、`plain_text` 用它自己的 `icon` 键、其余 `Wrench`，再用插件 SDK 的
  `Icon`（Lucide 名）画出来。映射表在 `client/tool-call-data.ts`，有 harness 断言。
- 折叠态跟推理行一样是**单行**（`numberOfLines={1}`），点击才展开。
- 展开态跟推理行的展开一致：**纯文本、无外框**，等宽 + diff 行着色。
- diff 的每一行都要带 `+`/`-` 前缀。DSH 的 `edit` 只给 `old_string`/`new_string`，
  早期实现只给整体加一次前缀，多行替换只有第一行有色，看着像没着色。

### 28. `read_image` 的图片：从"看不见"到"看得见"再到"转圈后失败"

**第一段（看不见）**：DSH 的 `read_image` 返回的是**附件引用**
（`{path, image:{attachmentId, mediaType, ...}}`），不是内联图片数据；而 Paseo 的工具详情
联合类型里没有图片变体（`shell/read/edit/write/search/fetch/worktree_setup/sub_agent/
plain_text/plan/unknown`）。插件渲染器只能拿到文本，`timeline.ts` 的 `textOf` 也只抽
text 块。所以工具行里直接画图需要 Paseo 侧新增图片型 tool detail，或允许插件时间线行
携带附件——本仓库不改全局包。

**第二段（看得见，但只做了一半）**：`3c3941f` 之后，桥给每个图片块**追加** `hostPath`
（`dsh-bridge/lib/image-host-path.js`），插件为它多发一条文本是
`![name](file:///绝对路径)` 的 `assistant_message`——这是 Paseo 唯一会去取字节的形状。
当时的验收是"解码后文件存在"，**断言打在路径存在，没打在宿主能把它读成图片**。

**第三段（转圈后失败）**：宿主按**扩展名**判图片，从不嗅探 magic bytes
（`IMAGE_MIME_TYPES` 的键是 `.png/.jpg/.jpeg/.gif/.webp/.svg`，其余二进制落到
`kind:"binary"`）。而 DSH 的附件存储是内容寻址、**只写摘要、没有扩展名**：
`<DSH_HOME>/attachments/v1/objects/<xx>/<sha256>`。于是 JPEG 被判成 `binary`，前端
`if ("image" !== kind) throw` → 界面**先 loading 再报"图片预览不可用"**（字节真的传了
189KB 才被拒）。所以原文那句"只能通过文件预览查看"变成了**更糟**的状态：看着像渲染
bug，其实是命名 bug。

**修法**：`hostImagePath(hostPath, mediaType)`——官方路径**带扩展名就原样用**（零复制；
将来 DSH 自己命名后这个 shim 自动退场）；只有没有扩展名时才把字节复制到
`<tmp>/paseo-dsh-attachments/<sha256><ext>` 并指向副本。扩展名**只从 `mediaType` 推**：
DSH 入库时会重编码，`name` 可能是 `tool-rows.png` 而实际是 `image/jpeg`，按 name 会写错。
副本名**确定性**，因为插件重放靠它去重（随机名会在每次重开时多出一行）。复制失败一律
回退到官方路径——最坏情况不比没有这个 shim 更差。

**验证方式（这次的教训）**：不要断言"文件存在"，要断言**宿主能把它读成图片**。同一份
字节、只差一个后缀，判定就翻转——这条用 `/tmp` 下同名不同后缀的两个副本即可当场复现。
`harness/image-host-path-check.mjs`（31 条：物化副本且字节一致、mediaType 压过 name、
官方带后缀不复制、源文件消失/未知 mediaType 回退）与 `harness/image-check.cjs`（插件侧
8 条）覆盖。

### 29. 替换内置行会丢掉"运行中"的流光，要自己补

**症状**：把思考行和工具行换成插件渲染后，运行中的流光动画没了，界面变得"死"。

**根因**：Paseo 的流光在宿主 App 里（web 端是 `background-clip:text` 的渐变 keyframes，
原生端是 Reanimated + SVG 渐变遮罩），而插件 SDK 只导出 `Icon/Modal/useToast/
useRevealedText/ScrollView/FlatList/copyText/TextInput`，**没有暴露任何 shimmer/spinner**。

**修法（当前）**：`client/text-shimmer.tsx` —— **web 用 DSH 的 CSS 扫光，原生用等价几何重建**，
详见第 32 条。下面这段透明度脉冲是**历史**，已被扫光取代（`client/shimmer.ts` 已删除）：

> 曾经用普通 React state 驱动整行 opacity（模块级 `setInterval` 按余弦推给订阅者）。它在
> 两端都能跑，但观感只是"忽明忽暗"，用户明确要 DSH 那种**扫光**。

**关键：触发的条件是"位置"而不是"状态"**（见第 29c 条）。思考行仍是"文本还在变长"，
工具行是 `useRowPulse()`——**在客户端**算出来的"我是不是最新那一行、且刚提交过"。
服务端标不出来（见 29c 里那条失败的尝试）。扫光与脉冲共用这个判据（`shouldPulse()`）。

**早期试过的扫光**（叠一条高光从左到右平移）被否掉了：没有真正的渐变时它就是一块硬边色块
划过，用户评价**还不如脉冲**。**这个结论后来被第 32 条推翻**——问题不在"扫光"，在于当时只是
平移一个纯色块，既没有 mask 也没有反向位移。

### 29b. 脉冲实现踩过的四个坑

**一、`Animated.loop` 在 RN Web 上只跑一段就停**

实测：web 上 `Animated.loop(Animated.sequence([...]))` 跑完一段就停，运行行的内联
`style.opacity` 会冻结在 0.37 / 0.63 / 0.88 之类的中间值。排除项：无头 Chromium 里
`requestAnimationFrame` 是**正常 60fps**（`frames: 60 / 1000ms`），不是 rAF 节流；单段
`Animated.timing` 会动，停住的是循环；`useNativeDriver: true/false` 都不影响；手动用完成
回调链式 `Animated.timing` 也一样。

**二、`Animated.Value.setValue()` 在原生上不推更新**

改成 `setInterval` + `setValue` 后 web 上正常循环了（实测运行行 0.379 → 0.499 → 0.948），
但用户在 App（原生）上仍然看不到闪。`setValue` 在 web 会更新 DOM 的内联 style，却没有把
更新推到原生 view。**结论：两端都可靠的做法是用 state 重渲染，不要依赖 `Animated`。**

**三、共享值必须"只发给正在运行的行"**

为了让重挂载不重置，值曾经是模块级共享。但 `useShimmer(active)` 如果**无条件返回共享值**，
所有历史行都会绑到同一个值上，于是**整屏的命令行和思考行一起闪**。用户原话："整个所有的
命令工具和思考都在闪"。修法是空闲行恒为 1，只有 active 行订阅。实测两条 active 行在动
（0.373 / 0.48），5 条历史行恒为 1。

**四、僵尸 running 行会一直闪**

被中断的工具调用（比如正在 `paseo plugin reload` 时插件把自己重启了）永远等不到
`tool/result`，在时间线里就一直是 `running`，于是永远脉冲。这不是脉冲的 bug，是"工具没有
终态"的固有现象；要根治得让插件在会话恢复时把未完成的工具标记为 canceled。

### 29c. 短命令不会闪：脉冲要看"位置"，不能看"状态"

**症状**：长命令会闪，短命令（`echo`、`ls` 这种）永远不闪。用户的原话是"直接把最后一条去
闪烁就行了，而不是说一定要看它的什么状态不状态的"。

**根因**：`dsh-agent-loop` 在执行**开始**时就 append `tool/call`，执行完 append
`tool/result`。短命令这两条几乎在同一个 tick 里到达客户端，渲染器根本观察不到
`status === "running"`，按状态触发的脉冲自然一次都不跑。

**为什么不能直接"取最后一条"**：插件时间线渲染器的 props 只有
`theme / host / layout / agentId / item / timestamp`——**看不到自己在列表里的位置**，也没有
isLast/index。位置只能在客户端自己算（见下），服务端标了也传不过来。

**修法（最终采用，纯客户端）**：`client/newest.ts` 的 `useRowPulse(agentId, timestamp)` 回答
"我是不是最新那一行、且刚提交过"，`shouldPulse()` 把工具状态和它合起来。脉冲条件是：

```
newest && (status === "running" || fresh)
```

**`running` 也必须挂在 `newest` 下面**：被中断的工具调用（插件在工具执行中途重启，永远等不到
`tool/result`）在 daemon 的存储里会一直是 `running`，而它再也不会是最新行——不加这道门它就会
闪到会话结束。服务端会在下一个 `turn/end` 和每次回放时把它们收成 `canceled`，但**已经存进
daemon 的 item 不会被追溯改写**（实测：重载后旧僵尸行仍在闪），所以客户端也要能自保。

**五个坑，每一个都对应一次真实故障**（子代理审核后又修了一轮）：

- **`timestamp` 不是 item 自己的时间。** Paseo 的投影在合并同一个 tool_call 时把行的时间戳
  换成**最后一次快照**的时间，而插件服务端根本不发 timestamp，daemon 用记录时刻补
  （`agent-timeline-store.js` 的 `?? new Date()`）。所以**回放出来的历史行也带着"现在"的
  时间戳**，跟实时活动一模一样——任何基于时间的判据都分不出历史和实时。于是改用
  **提交批次**区分：400ms 内提交 ≥5 行就是历史加载，整批不闪（`BULK_*`）。人手动敲两条命令
  不会触发。
- **`fresh` 必须用客户端自己的时钟。** 早先写成 `Date.now() - timestamp`：item 的 timestamp
  来自 daemon 的钟，`Date.now()` 来自手机的钟，**手机快几秒，刚到的新行就被判成旧的**，
  短命令又完全不闪。现在窗口从"本客户端**提交**这一行的时刻"起算。
- **渲染 ≠ 提交。** React 可能丢弃一次渲染（并发/offscreen 预渲染），所以"第一次看到"记在
  **effect 里**（提交之后）。写在渲染期的话，被丢弃的那次渲染会把窗口用掉，等它真正提交时
  已经过期 → 又是不闪。取最大值那部分写在渲染期是安全的（幂等）。
- **首批渲染谁都不能自称最新。** 最大值初值为空时若返回 `newest: true`，回放时每一行首渲染
  都会自称最新 → **整屏一起闪**（用户吐槽过的症状）。没有先验值时一律返回 false；并且本批次
  的最大值要**等这一批渲染结束**（微任务）再合并，否则同一批里后面的行会看到前面行刚写的值。
- **"不再是最后一行"能自愈**：正在闪的行每 50ms 重渲染一次，顺便重新求值，一旦有更新的行
  提交过就立刻停。不需要服务端推任何东西。

**配套的服务端修复**：`TimelineBuilder` 现在记住仍 `running` 的工具，`turn/end`（**任何
reason，包括 `aborted`**）时把它们收成 `canceled`。被中断的工具永远等不到 `tool/result`，
而客户端对 `running` 行不加窗口，不收尾就是**永久脉冲**（live 和每次回放都闪）。同一处还修了
"重复 `tool/call` 把已完成的行重置回 running 并清空输出"。

**验证**：`harness/newest-check.cjs` 29/29（位置、批次、窗口、交接、回放、时钟、真实脉冲判据）；
`harness/timeline-check.cjs` 19/19（工具生命周期、重复调用、中断收尾、回放）；
`harness/tool-call-check.cjs` 37/37；`harness/plugin-check.cjs` 27/27；`npx tsc --noEmit` 干净。

**试过但不可行的方案（重要教训）**：先试的是服务端方案——`TimelineBuilder.#put()` 给最新行打
`metadata.current`，新行出现时清掉旧行的标记，`turn/end` 清空。协议层是对的
（`harness/plugin-check.cjs` 的断言全部通过），但**客户端不会把"只有 `metadata` 变化"的 item
重新折进去**：历史回放时每一行都被短暂标过 `current`，之后就一直保持 `C`，实测 web UI 上十几
行同时是 `C` 且全部卡在 0.35。**"位置"这个信息传不过来，只能在客户端算。**

**已知缺口（未修）**：插件客户端没有 locale 来源，`tool-call-data.ts` 的工具名（`命令`/`读取`/
`编辑`…）和思考行的 `思考中…`/`已思考` 都是硬编码中文，英文系统下也显示中文。服务端的
`locale.ts` 只覆盖菜单文案。要修得给客户端一条 locale 通道（RPC 或在渲染数据里带上）。

diff 行按 GitHub 的做法：浅绿/浅红底（低 alpha，深色主题也不刺眼）、`+`/`-` 标记单独
上色、代码正文用 **muted 前景色**（用 `foreground` 会"太白"）。**不要**给每行加左侧亮色
条——那会在行首形成一块更亮的区域，用户明确不喜欢。

思考行还有一个点，**一度做反了**：折叠态曾经显示**最后一行**（当时的理由是"用户正在读的结尾"）。
用户指出应**以 DSH 为准**，而 DSH 的 `ReasoningRow` 是：

```js
const summaryText = running ? latestCompletedParagraphFirstLine(text) : firstLine(text);
```

即**结束后显示第一行**，运行中显示"最后一个首行已被换行终结的段落"的首行（按段落推进，
不是逐 token 抖动）；标签恒为 `思考`（`message.think`），**不会**变成 `已思考`——DSH 的
`已思考` 属于它"整轮过程"折叠摘要，是另一个元素。现按 DSH 原样移植到 `client/thinking-text.ts`，
断言见 `harness/thinking-check.cjs`。

### 30. 展开态：往下铺满、不裁剪、不卡顿

**症状一**：工具行的命令超宽时折叠态有省略号，点开后跟那条被截断的命令对不上；而且展开的
命令挤在图标和标签旁边换行，宽度不够。

**根因**：摘要和图标/标签同处一个 row，`numberOfLines={1}` 又写死，展开后要么仍是一行
省略号，要么在剩余宽度里窄窄地折行。

**修法**：折叠态头部保持单行摘要；**展开时头部不再显示摘要**，把完整命令 + 输出/diff 作为
**独立块放在行下方**（`marginLeft` 对齐、占满整行宽度）。这样既不重复已经显示过的内容，
也不会有省略号，跟思考行的展开方式一致。另外，**没有输出的命令也要可展开**
（`canExpand = hasBody || summary !== ""`）——`cat > file` 这类命令 stdout 为空，早期实现
直接不给展开，命令就永远截断。

**症状二**：思考内容很长时，点开再关闭，界面会空白一小会儿才恢复；用户还要求**展开时不能
省略前面的内容**，且**展开块里不要内层滚动**（内层滚动会吞掉点击，导致关不掉）。

**根因**：展开态把 `revealed`（逐帧 pacing 的文本）塞进一个 `Text`；推理可能有几万字，
每一帧都在重渲染这一大块，挂载/卸载时卡住 JS 线程。而只渲染尾部又违背"前面不能省略"。

**修法**：
- 展开态渲染**原始 `text`**，不是 `revealed`：`text` 只在 delta 到达时变，不会逐帧重渲染。
- **不要**加内层 `ScrollView`（试过：它吞掉点击，展开后关不掉）。
- **整个块（含展开的正文）都包在同一个 `Pressable` 里**，点哪里都能收起；展开的 `Text`
  去掉 `selectable`，否则长按选择会和点击打架。
- 展开时停掉流光（`useShimmer(growing && !open)`）。

**补充**：
- 思考行前面用**思考图标**（Lucide `Brain`，跟 Paseo 原生 thinking 行一致），不是竖线。
- 流光的半周期从 650ms 放慢到 1100ms——650ms 看起来像"闪烁"，用户要求慢一点。
- 工具行的标签文字从 `foreground` 改成 `foregroundMuted`（用户反馈"太白"）。
- `toolCallData` 多一个 `code` 标志：`read/write/edit/search` 的正文是源码，展开时套一层
  柔和代码底（`rgba(127,127,127,0.10)`，无边框）；`shell/fetch/sub_agent/...` 的正文不是
  源码，保持普通文本。

**判定标准**：
- `npx tsc --noEmit` 干净（`tsconfig.json` 已加 `jsx`，并 `include **/*.tsx`）。
- `harness/tool-call-check.cjs`（纯逻辑，离线）：图标映射、单行摘要、diff 每行前缀、
  截断、状态回退。运行方式见文件头。
- 宿主编译器 `compilePlugin({client, server})` 能产出 client bundle。
- 真实 Paseo web UI 截图：思考行单行、工具行原生图标 + 单行、展开无外框且 diff 有
  红/绿底 + 色条、运行中行有脉冲。

**注意**：`paseo plugin reload` 会重启插件进程，连带杀掉它派生的 `dsh` 子进程——也就是
正在改代码的那个 agent。改完客户端代码要重载时，先把要做的验证/文档做完，或用一个
一次性 heartbeat 在重载后把自己唤醒。

### 31. 工具行的标题用 DSH 的 `description`，不是原始命令

**症状**：DSH 原版界面里命令行显示的是 `运行命令 · List DSH checkout root` 这种**人写的描述**，
Paseo 这边却是 `命令 pwd; ls -d ~/.dsh 2>/dev/null && ...` 一长串原始命令。

**根因**：`dsh-tool-bash` 的入参里**必带 `description`**（`validateBashArgs` 里
`args.description.trim().length === 0` 直接抛错），DSH 的 UI 拿它当标题；插件这边把
`input.description` 丢掉了，客户端只能拿 `detail.command` 当摘要。

**坑：协议里没有它的位置。** Paseo 的 `shell` detail 只有 `command / cwd / output / exitCode`，
而仓库硬性约束是"不要自造协议形状"。所以描述走 **item 的 `metadata`**——那是 provider 自己的
袋子（`ProviderToolCallItem.metadata?: Record<string, JsonValue>`），daemon 的
`mapTimelineItem` 对 tool_call 返回 `withoutIdentity`，`metadata` 会原样带到客户端。

**实现**：`server/timeline.ts` 的 `toolMetadata(input)` 在 `tool/call` 和 `tool/result` 两条
路径上挂 `{ description }`；`client/tool-call-data.ts` 读 `item.metadata.description`，产出

- `summary` = 描述（没有描述时退回命令/路径/查询）；
- `headline` = 工具自己的主体（命令），**仅在两者不同时非空**，展开时显示在输出上方，避免
  重复折叠态已经给过的信息。

DSH 原版那行还有 `● <执行者>` 和"复制"按钮，我们没有跟进——那是它的宿主 chrome，
不是这行信息本身。

**验证**：`harness/timeline-check.cjs`（描述确实挂在 metadata 上、结果行仍带着、没描述就不加）、
`harness/tool-call-check.cjs`（描述 → `summary`，命令 → `headline`，空描述忽略）。

### 32. 扫光：web 复用 DSH 的 CSS，原生用等价几何重建

**要求**：用户要的是 **DSH web 那种扫光**（`运行命令 · List DSH checkout root` 上有一道亮光
扫过），而且**必须在 App（iOS）上跑**，不是网页版。

**DSH 的实现**（`@deepseek-ai/dsh-client-ui-primitives` 的 `TextShimmer.module.css`，原样抄下来）：

```
.sweep      { mask-image: linear-gradient(105deg, transparent 0%, black 40% 60%, transparent 100%);
              transform: translateX(-100%); animation: dsh-row-shimmer-sweep ... }
.highlight  { transform: translateX(100%);  animation: dsh-row-shimmer-highlight ... }
@keyframes dsh-row-shimmer-sweep     { 0%{translateX(-100%)} 66.6667%,100%{translateX(100%)} }
@keyframes dsh-row-shimmer-highlight { 0%{translateX(100%)}  66.6667%,100%{translateX(-100%)} }
/* 1.5s / delay .3s / steps(48,end) / infinite；配色 color-mix(neutral-00 45%, transparent) */
```

关键不是"渐变背景"，而是**两层反向位移**：`.sweep` 往右、`.highlight` 往左，两者相加为 0，
所以**副本字形一动不动，动的只有 mask**。早期那版"平移一个纯色块"之所以难看，就是缺了这两点。

**web**：`client/shimmer-css.ts` 把上面那段 CSS **原样**注入（类名换成 `[data-testid]` 选择器，
RN 会内联设置的地方补 `!important`），`client/text-shimmer.tsx` 按 DSH 的 DOM 结构渲染。
唯一的改动是 DSH 用 `::after { content: attr(data-shimmer-text) }` 把装饰副本挡在无障碍树外，
我们直接渲染它并标 `aria-hidden`。

**原生（App）**：RN 既没有 `mask-image` 也没有渐变，所以 `client/sweep-native.tsx` **重建同样的
几何**：把 mask 切成 `SWEEP_BANDS = 8` 条等宽带，每条的 alpha 取 DSH 那条渐变曲线在带中点的
采样（`client/sweep-geometry.ts` 的 `sweepProfile`）；每条带是一个 `overflow: hidden` 的裁剪
窗口，整排一起 `translateX`（= DSH 的 `.sweep`），窗口里的副本**反向平移同样的距离**
（= DSH 的 `.highlight`），于是副本仍然不动。一个 `Animated.Value` 同时驱动两者，
`useNativeDriver` 跑 UI 线程，扫动期间不产生任何 React 重渲染。

**实测**（在 web 上用 `localStorage.setItem("dsh-sweep","native")` 强制走原生那条路径，
直接读 DOM，因为两条实现不共享任何原语）：

```
bands 8, bandW 97.5 (= 780/8), 8 条带 left 依次相差 97.5（无缝平铺）
alpha [0.156, 0.469, 0.781, 1, 1, 0.781, 0.469, 0.156]   ← 正是 sweepProfile((i+0.5)/8)
counterX 全部 = -sweepX                                    ← 副本字形完全不动
transform 序列 780 → -468 → -131 → 207 → 572 → 780 → 780   ← 1.5s 一个周期，末段保持
```

**验证**：`harness/sweep-check.cjs` 25/25（mask 曲线的四个停点、阶梯对称性与平铺、1.5s/0.3s/
2-3 行程、`steps(48)` 量化）。**iOS 上无法本地运行**（这台机器是 Linux，没有模拟器），
原生那条路径只能靠上面的结构断言 + 用户在真机上看；两条路径的几何常量是同一份，
所以 web 上量到的数字就是原生用的数字。

### 33. 展开态的三个代表性问题

**一、展开后中文标题会消失**

第 31 条把折叠态的摘要换成了模型写的 `description`（常常是中文）。但更早那条"展开后不要重复
已经显示过的内容"的规则还写着 `!expanded &&`，于是**一展开，整行就没有名字了**——用户原话
"有些时候会有命令展开的时候不要隐藏中文标题"。

修法：摘要**始终渲染**，只是折叠时 `numberOfLines={1}`、展开时放宽到 4 行（换行而不是截断，
没有 description 的长命令因此也能读全）。展开块里的 `headline` 是**命令本身**，头部是**描述**，
两者不同，所以不违反"不重复"。

**二、只有 read/write/search 有代码格式**

`code` 标志只在这几类工具上为 true，于是 shell 的输出是裸文本，视觉上和编辑行的 diff 完全
不是一个体系。修法：**所有展开内容都进同一个 `styles.codeBlock`**（浅灰底 + 圆角，没有硬边框
——那个是被用户否掉的），里面先一行 headline（工具主体）再是 body（输出/diff）。原来按
`code`/`diff` 分支的三套渲染合并成两套（diff 逐行着色 / 其余代码文本）。

**三、MCP 工具行"展不开"**

MCP 调用的详情是 `{type:"unknown", input, output}`（`toolDetail` 的 default 分支）。而
`toolCallData` 的 default 分支只把 `input` 塞进了 `primary`，**`output` 从来没进 `body`**：
折叠态显示入参、展开后还是只显示入参，看起来就是"点了没反应"。

修法：`type === "unknown"` 时

- `body` = 美化缩进后的 `output`（对象用 `JSON.stringify(v, null, 2)`，一行 JSON 在代码块里
  没法读）；
- `headline` = 美化后的 `input`；
- `summary` = **紧凑单行**的 `input` —— 折叠态只有一行，美化后的首行只会是 `{`，等于没有标题；
- `code = true`；
- 空入参（`{}`）不再当标题，那一行只显示工具名。

**实测**（真实 Paseo web UI，点击后读 DOM）：MCP 行展开前 `h:30`、文本
`mcp__paseo__list_workspaces|{}`，展开后 `h:787`、文本里出现 `workspaces_count=4` 与缩进过的
`workspaces` 数组；命令行展开后文本是 `命令|展开 MCP 行并前后对比|cd /tmp && cat > ...`
（**中文描述还在**，后接命令与输出），且行内命中一个背景为 `rgba(127, 127, 127, 0.1)` 的代码表面。

**验证**：`harness/tool-call-check.cjs` 83/83。除了 unknown 分支（紧凑标题 / 精确的美化 body /
美化 headline / 字符串结果原样 / 空入参不出现在标题 / running 时无 body），还补了三条本轮
审核揪出来的用例：**带 description 的 MCP 调用 headline 仍必须美化**（否则退回几千字符的一行）、
**`/命令` 的 `text` 必须进 body**（否则输出永远不显示）、**不可序列化入参报占位串而不是静默消失**。

**审核后的补充修正**（同一轮内）：

- `hasDetail` 上提到 `ToolCallData`：展开块只在**真有内容**时画代码表面。之前 `canExpand` 只看
  summary，于是 `todo_write`/`ask_user_question`/`/命令` 这类"只有标题"的行点开会得到一条
  约 10px 高的空灰条——这是本轮直接引入的回归。同时它成了可离线断言的数据层不变量。
- 展开态**去掉 4 行上限**（改回不限行）：没有 description 的长命令只存在于 `summary`，
  4 行上限会让它永远读不全，和本节上面那句承诺不符。
- `stringifyValue` 对 `JSON.stringify` 返回 `undefined`（函数/Symbol）与抛错（BigInt/循环引用）
  都返回 `<unserializable>`，不再返回 `""` 让 payload 静默消失，也不再让 `truncate(undefined)` 抛错。
- `emptyInput` 收窄为"非数组的空对象"。
- 块内 headline 加 `selectable`（那是最值得复制的一行）；删掉已成死代码的 `styles.bodyText`；
  修正 `code` 字段的注释（现在所有展开都走代码表面，渲染层不再读它）。

### 34. DSH 原生工具被当成 MCP 渲染；展开时标题被挤成一列

**一、原生工具和 MCP 工具长得一模一样**

服务端 `toolDetail` 只显式处理 13 个名字（`bash`/`pwsh`/`read`/`write`/`edit`/`grep`/`glob`/
`web_search`/`web_fetch`/`todo_write`/`ask_user_question`/`exit_plan_mode`/`subagent`），其余全部
落到 `default` → `{type:"unknown"}`。于是 **DSH 自己的工具**（`get_goal`/`update_goal`/
`schedule_*`/`job_*`/`terminal_*`/`session_*`/`cordis_*`…）和**真正的 MCP 调用**走同一条渲染
路径：通用扳手 + 原始工具名 + 原始 JSON，用户根本分不出哪个是哪个。

DSH 的客户端里有一张权威表（`dsh-client-ui-tool` 的 `tool.title.*` 映射，共 51 个工具），按它
给原生工具补了中文名与图标（goal 家族 → `Target`，schedule → `CalendarClock`，job → `Timer`，
terminal → `SquareTerminal`，session → `History`，cordis → `Plug`…）。名字映射**只在 detail 是
`unknown` 时生效**，typed detail（shell/read/edit…）本来就有更准的图标；MCP 调用不在这张表里，
所以仍然是原始名字 + 扳手 —— 这正是我们要的区分。

**二、展开时标题被挤成一条窄列**

头部是 flex row：`[图标][标签][摘要]`。标签很长（`mcp__paseo__create_heartbeat`）而摘要又是
一长串 JSON 时，摘要只分到很窄的宽度，于是**一个字符一行地竖着排下来**，看起来像坏了
（用户："点开会并行显示"）。

**第一版修法是错的**：把展开时的文本容器从 row 换成 column（标签一行、摘要另起一行）。这样确实
不再竖排，但**有 description 的行也被拆成两行**——中文标题离开了它命名的那个标签，用户立刻
指出来："中文的标题也被换到第二行了"。

**真正的根因是展开时取消了 `numberOfLines` 上限**：宽度窄 + 不限行 = 竖排。所以：

- 头部**永远一行**（`numberOfLines={1}` 恒定），撤回 column，标题回到标签旁边；
- 展开时只在**摘要不是标题**（没有 description）且**块里已经有同样内容**时把它省掉，避免
  紧凑 JSON 与块里的美化 JSON 重复。判据是数据字段 `titled`，可离线断言；
- 为了让"省掉摘要"不丢信息，**块一律以工具主体开头**：shell 的 `detailHeadline` 设成命令
  （以前只有 `unknown` 有），于是多行命令在块里读得全；有 description 时块也仍然以命令开头
  （headline 优先取 `detailHeadline`，不再被 description 顶掉——顺带修掉了审核第 2 条）。

**验证**：`harness/tool-call-check.cjs` 89/89（新增 18 条：原生工具的标签/图标、typed detail 不被
名字映射覆盖、`titled` 的两种取值、"块已承载时标题是主体"、shell 的块一律以命令开头；
MCP 部分见第 36 条）。

### 35. 思考行的折叠预览：以 DSH 为准

用户："这个'已思考'的显示好像是用的结尾的，你看一下 DSH 本身思考结束以后显示的是什么，以 dsh 为准。"

DSH 的 `ReasoningRow`（`dsh-client-ui-chat`）里就一行：

```js
const summaryText = running ? latestCompletedParagraphFirstLine(text) : firstLine(text);
const summary = summaryText.replaceAll("**", "");
```

- **结束后**：`firstLine(text)` —— **第一行**。我们以前显示最后一行，做反了。
- **运行中**：`latestCompletedParagraphFirstLine(text)` —— 取**最后一个"首行已被换行终结"的段落**
  的首行，所以预览按段落推进，不会每个 token 抖一次。注意它取的是最后一个满足条件的段落，
  不一定是最末段落（末段首行还没换行就不算）。
- **标签恒为 `思考`**（`message.think`）。DSH 里那个 `已思考`（`message.turnProcess.thoughtForAWhile`）
  属于"整轮过程"折叠摘要，跟这一行不是同一个元素，所以这里不再在结束时改成 `已思考`。
- 两个函数**逐字移植**到 `client/thinking-text.ts`（纯函数），`**` 也照 DSH 剥掉。

**验证**：`harness/thinking-check.cjs` 17/17 —— 首行取值、空串/无换行/以换行开头、段落的四种
边界（未终结的末段不算、空行与缩进空行分段、`\r\n`）、`**` 剥离，以及一条直接钉住回归的断言
"结束后返回第一行、且绝不返回尾行"。

### 36. Paseo 自己的 MCP 工具也配中文名

第 34 条给 DSH 原生工具补了名字/图标，但 MCP 那半边还是原始线名：一行读作
`mcp__paseo__delete_heartbeat {"id":"…"}` —— 用户能看到的只有线名，而线名恰恰是它身上
唯一没法用的信息。用户："这些能不能改成显示成中文的？"

**Paseo 的 MCP 工具自带英文 `title`**，在它自己的注册表里（`server/agent/tools/paseo-tools.js`
与 `server/browser-tools/tools.js`，共 **58 个**：40 个主工具 + 18 个 browser 工具），例如
`registerTool("delete_heartbeat", { title: "Delete heartbeat", … })`。按这张表逐个译成中文，
并配图标（heartbeat → `HeartPulse`，workspace → `FolderOpen`，schedule → `CalendarClock`，
browser → `Globe`…）。

**兜底**：认不出的名字仍然显示线名（`mcp__paseo__not_a_tool` 就还是它自己，别的 server 的
`mcp__github__create_issue` 也一样）—— 上游新增工具时会以线名出现，而不是消失。

**验证**：`harness/tool-call-check.cjs` 89/89，其中 MCP 部分断言了 `delete_heartbeat` →
`删除心跳` + `HeartPulse`、browser 工具、以及两条兜底（未知 Paseo 工具、别的 server）。

### 37. 子会话标题：为什么会出现「加载中…」

用户在 App 的 **Subagent 面板**里看到同一个 subagent 出现两条：一条 `加载中…`、一条真标题，
而且"打开加载中的是可以正常显示的"。

**机制**（Paseo 侧）：面板由 daemon 的 `ProviderSubagentStore` 喂（`agent.provider_subagents.list`），
条目按 `(parentAgentId, event.id)` 记账，`title` 是 **sticky** 的（`agent-manager.js` /
`provider-subagents/store.js`）。**标题为空时 App 就渲染成 `加载中…`**（这个字符串在 App 自己
的包里，Paseo 的 daemon dist 里搜不到）。

**机制**（我们侧）：子会话的标题只能随**那一条** `session.opened` 发出——`DshChildSession` 的
`configState()` 是直接抛错的（"subagent sessions have no configuration"），子会话**没有**配置
通道，所以**发出去时没有标题，就永远不会有**。

**两个确凿的洞**（都在代码里）：

1. `dsh-bridge/lib/server.js` 的 `CHILD_BUFFER_CAP = 500`：一个子会话在被压住 500 帧后仍拿不到
   label，就**无标题打开**。500 帧在一个回合内是很容易到的（子会话的每种事件都算一帧）。
2. 更致命的是**晚到的 label 会被丢掉**：桥的 `openChild()` 有 `if (child.opened) return`，
   插件的 `#openChildNow()` 对已存在的子会话直接 early return，两处都只在"尚未打开"时采纳
   label。于是**一旦无标题打开，就永久是 `加载中…`**。

**修法**：插件的 `#onChildOpened()` 现在把**没有 label 的通知先压住**（复用已有的
`#pendingOpened` / `#bufferChildEvent` / `#flushPendingChildren` 机制），并在这个子会话自己的
`subagent/descriptor` 事件（持久 label 就在那里）到达时补上 label 再打开——所以那条
`session.opened` 带的是真标题。兜底仍在：某个子会话压了 `CHILD_LABEL_WAIT_EVENTS = 40` 个事件
还没等到 label，就按老办法无标题打开，绝不丢输出。

**第二个来源：重放路径**（同一症状的另一半）。`replaySubagents()` 用的是持久 catalog 的
`row.label`，而 **one-shot 子会话在 catalog 里根本没有 label** —— DSH 只对 `continuable` 强制要求
label（`catalogFact()` 的校验：`mode === "continuable" && typeof label !== "string"` 即非法）。
所以每次重开session，重放都会把 one-shot 子会话**无标题**打开一遍。修法：**先读该子会话自己的
历史**，从它的 `subagent/descriptor` 里取 label，再打开（顺序调换，代价只是本来就要发的
`paseo/history`）。

**还有一个不是我们能修的**：每次 `paseo plugin reload` 之后，插件内存清零，重开 session 时会把
每个子会话**重新播报**一遍 `session.opened`，而 App 的 Subagent 面板**不会**把上一次的条目去掉，
于是列表随着重载次数线性增长（用户观察到 4 → 14）。面板里有「归档已完成的 subagent」可以清。
要根治得让 daemon 按 provider session id 去重，那不在本仓库范围内。

**验证**：`harness/subagent-check.cjs` **41/41**。假桥新增 `label-late` 模式（先发无 label 的
`session.child-opened`，再由 `subagent/descriptor` 补 label），断言三条：**标题等于 `Late L`**、
**只打开一次**、**压住的输出仍然到齐**；replay 场景里 child-B 也改成真实的 one-shot 形状
（catalog 无 label、label 只在它自己的 descriptor 里），断言重放后标题仍是 `Nested B`。
原有的 37 条（父子次序、held 子树、replay、error、steer）全部保持通过。实机侧另有 `harness/subagent-live.mjs`（4/4，一次 `child-opened`、
label 正确、子会话有自己的时间线）。

### 38. 归档：能力没声明 = 用户的操作被静默吞掉

现象链：在 App 里归档一个会话/子代理 → 界面报「归档成功」→ 重启 Paseo 后它**还在**；在 DSH
里看也**没有**归档。三个独立缺陷叠在一起：

1. **能力没声明**。`PROVIDER_CAPABILITIES` 里有 `session.archive`/`session.unarchive`，但插件的
   `CAPABILITIES` 没声明它们 → Paseo 把归档当**本地标记**处理 → 请求根本不会发给我们。这是
   本仓库反复出现的那一类错误：**声明的能力决定 UI 长什么样，也决定对方的意图能不能到达我们**。
2. **子会话不可寻址**。Paseo 的归档请求按 **persistence 句柄**寻址（它的 opencode 适配器
   `setNativeSessionArchived(handle, archivedAt)` 同样按 provider 原生句柄归档），而子会话是
   `restoration:"parent"`、**不带句柄** → 「归档子代理」永远到不了我们这里。
3. **重放复活**。`replaySubagents()` 每次 `session.open` 都把每个持久子会话重新播报一遍
   `session.opened`；Paseo 会丢掉 provider 不再报告的条目，而我们照报不误 → 归档被撤销。

**语义参照**：DSH 的归档是一等概念（`ctx.workspaceRegistry.archiveSession(sessionId,
{stopActivity})` / `unarchiveSession(sessionId)` / `archivedSessionIds`，活跃会话必须
`stopActivity`，否则 `WorkspaceActiveSessionError`）；Paseo 的语义是**照抄 provider**，不自己
维护状态。所以正确做法是把 Paseo 的归档**落到 DSH 的原生归档**，而不是发明一个本地标志。

**修法**：

- 能力清单加 `session.archive` / `session.unarchive`；桥新增 `paseo/archive` /
  `paseo/unarchive`，经 `ctx.get('workspaceRegistry')` 转调 DSH；失败返回 `available:false`
  + 原因，**绝不把没做的事报成成功**。
- 子会话 `open()` 带上 `persistence: {version:1, data:{sessionId:<nativeId>}}`。**但要说清：Paseo
  0.11.2 的 daemon 只对 `restoration:"core"` 的会话保留这个句柄**（`plugin-provider.js`：
  `this.persistence = this.restoration === "core" ? (event.persistence ?? null) : null`），子会话是
  `restoration:"parent"`，句柄在宿主侧被直接丢弃 —— 所以「子会话可被归档」在**当前宿主版本上并不会
  真正发生**，这一条是为将来版本预留的。子会话的归档目前只能由根会话的归档连带覆盖。
- 子会话在 DSH 里跑在**根的进程**里、自己没有进程，而 DSH 的 registry 是**进程全局**的 →
  `archiveDshSession(dshSessionId, archived)` 由任意一个打开的根代为转发。
- `paseo/subagents` 附带每个子会话的 DSH 归档状态（读 `archivedSessionIds`），
  `replaySubagents()` 跳过已归档的 → 归档重启后依然成立。

**导入列表**：Paseo 的 `ProviderSessionSummary`（persistence/cwd/title/description/updatedAt）
**没有** archived 字段，所以"告诉 Paseo 某个会话已归档"这条路不存在。唯一的杠杆是**不把它列进
导入列表**——这也正是 DSH 自己的默认视图（"隐藏已归档"）。桥的 `listSessions` 因此按
`archivedSessionIds` 过滤；读不到 registry 时**不过滤**，而不是静默给出空列表。

**验证**：`harness/subagent-check.cjs` **42/42**（假桥的 replay 列表加了一条 `archived: true`
的子会话，断言"已归档的子会话不被重放播报"）；`tsc --noEmit` 干净；其余离线套件
89/29/19/25/17 全绿；内嵌桥按硬性约束重新生成。

### 39. 归档（续）：第 38 条只验证了假桥，真机上两个洞都没堵上

第 38 条交付后用户在真机复测：在 App 里归档 → 界面**报成功** → 打开还在；再次点「取消归档」
则直接失败。daemon 日志把两个洞都摊开了：

```
Archiving agent 8b6d26de-...
Failed to archive native session (best-effort)          # 归档：Paseo 吞掉了失败
...
cannot unarchive 6d0a20ce-...: no DSH session is open   # 取消归档：我们自己的报错
```

1. **`paseo` profile 根本没有 workspace registry**。`@deepseek-ai/dsh-workspace`（提供
   `ctx.get('workspaceRegistry')`）只在 `dsh-web-app` bundle 里挂载；`dsh-base` 与桥的
   bundle 都没有。于是 `applyArchived()` 每次都返回 `this DSH runtime composes no workspace
   registry`，`listSessions` 的归档过滤和 `replaySubagents` 的归档跳过也全都读不到状态。
   第 38 条的"归档链路生效"只被**假桥**证明过——假桥凭空应答 `available:true`，把真实运行
   时缺服务这件事整个掩盖了。教训升级：**假桥不是协议层**，凡是"某能力是否真的存在"必须
   在真 `dsh --profile paseo` 上跑一次。
2. **归档一个没有打开的会话被硬拒**。provider 的 `#setArchived()` 只在 `#sessions`（已打开的
   Paseo 会话）里找一个进程代为转发；而 Paseo 归档一个会话时会**先把这个会话的 DSH 进程
   关掉**，所以"归档会话自身"这次操作必然走到"没有进程可借"，抛出 `no DSH session is open`。
   取消归档同理。
3. **成功路径不发回执**。`session.archive`/`session.unarchive` 成功时既不 `request.completed`
   也不 `request.failed`；Paseo 的 `runtime.archive()` 等的是 `complete()` 的回复，所以真修好
   服务之后，点击会一直悬着。之前从未走到过成功路径，这个洞才没暴露。

**修法**：

- 桥的 bundle patch 插入 `@deepseek-ai/dsh-workspace`（与 web bundle 同一行）。DSH 的归档集
  于是成为真正的持久状态，导入过滤与子会话重放跳过也真正生效。
- 没有已打开会话时，用**一次性 probe 进程**执行（与 catalog/sessions 探测同一套
  `probeProcess`）。DSH 的归档集在 `$DSH_HOME/storages` 的全局域，`unarchiveSession` 不做
  存在性检查，`archiveSession` 查的是全局 session persistence，所以 probe 在哪个 cwd 都能
  代劳；被 registry 拒绝（未知会话、活跃会话、缺服务）依旧抛错，绝不报假成功。
- 成功路径补 `request.completed`。

**验证**：真机 `dsh --profile paseo`（补丁已写进 profile，**不带** `--patch`）跑归档往返：
`archive -> {available:true}`，此时导入列表不含该会话；`unarchive -> {available:true}`，列表
恢复。从无关 cwd（`/tmp`）起进程同样成立。`harness/subagent-check.cjs` **48/48**（新增 6 条：
句柄可寻址、有会话时归档/取消归档都有回执、无会话时经 probe 仍能往返、未知 id 必须响亮失败）；
`mcp-injection-check`（当时 8/8，现在用例更多）、`steer-check`（当时 17/17）、
`assistant-stream-check` 7/7；`tsc --noEmit` 干净；内嵌桥已重生成。

#### 39b. 同一个症状的第三个洞：桥只在 `initialize` 上等 profile 装载

上面三条修完、插件重载之后，用户复测**仍然**报 `this DSH runtime composes no workspace
registry`。真机二分复现：只要先发 `initialize` 再发 `paseo/archive` 就成功，把
`paseo/archive` 作为**第一帧**发就 100% 失败。

根因在桥的入口 `transport.onRequest`：它原本只对 `initialize` 做
`await ctx.get('loader')?.await()`，其它方法直接进 `server.handleRequest`。而插件的
catalog/sessions/archive 探测是 `initializeRoute: false` 起的——**刻意不发 `initialize`**
（发了会创建 agent），于是 `paseo/archive` 在 `@deepseek-ai/dsh-workspace` 挂载完成之前
就被处理，`ctx.get('workspaceRegistry')` 自然是 `undefined`。

这也解释了为什么第 38/39 条的其它探测"看起来正常"：`paseo/sessions` 读不到 registry 时
按设计**不过滤**（静默降级成"没归档"），`paseo/catalog` 根本不碰 registry，所以只有归档
这条把竞态暴露成硬失败。

**修法**：`transport.onRequest` 对**每个**方法都先 `await ctx.get('loader')?.await()`
（幂等），任何请求都不再从"半装好的 runtime"里取服务。

**验证**：新增 `harness/archive-registry-check.mjs`——真 `dsh --profile <p>`、**第一帧**
就是 `paseo/archive`（不存在的 id，应当被 registry 拒绝并报出该 id，而不是报
`composes no workspace registry`），再发一次 `paseo/unarchive`（不存在的 id 是幂等 no-op，
返回 `available:true` 且不写任何状态）。修复前 0/2，修复后 2/2。

#### 39c. 归档判定要照抄 DSH 的血缘规则，不能只看集合成员

`archivedSessionIds` 里只记**被点名的** id，但 DSH 判定"这个会话是否处于归档之下"用的是
session controller 的 `underArchivedSession`：沿 `origin:"subagent"` + `parentSession` 的血缘
往上走，**任一祖先被归档就算**（fork 不继承；环路只访问一次）。也就是说归档一个根会话，
它整棵子代理树在 gate 看来都已归档，而集合里只有根那一个 id。

桥原先在两处都做**精确匹配** `archived.has(id)`，和这个语义不一致：

- `paseo/subagents` 的 `archived` 标记 → 归档根之后，子会话仍被当作未归档，重放会把它们
  重新播报（正是"归档后又复活"的一半原因）；
- `listSessions` 的导入过滤 → 归档根之后，它的子会话仍出现在 Paseo 的导入列表里。

**修法**：把规则抽成不依赖 DSH 包的纯模块 `dsh-bridge/lib/archived-lineage.js`
（`underArchivedSession(headers, archivedIds, sessionId)`，逐字移植），桥再补两个私有 helper
——`#archivedSessionIds()`（registry 读不到时给空集，保持"不过滤"的旧语义）与
`#sessionHeaders()`（先读 `sessionPersistence.list()`，再叠上 live `sessions.list()`，因为
子会话的祖先通常已经不 live，只有落盘 header 才走得上去）。`listSessions` 和
`paseo/subagents` 都改用它。

**同时留个记录**：Paseo 客户端目前**不会**对 provider 子代理发归档请求。它的
`createArchiveFinishedSubagents` 把行分成两类——`kind:"paseo"`（真 agent，走
`archiveAgent` → provider 原生归档）和 `kind:"provider"`（provider 子会话，走
`useProviderSubagentStore.hideFromTrack(...)`，**只写客户端内存 Set，没有持久化、也不发请求**）。
opencode 的 Task 子代理和 DSH 的原生子代理都属于后者（0.11.2 与 0.11.4 代码相同）。所以插件
这一侧是"能力已备、入口未接"：Paseo 一旦补上 dismiss/archive 请求（或把 `hiddenFromTrack`
持久化），`session.archive`/`unarchive` + persistence 句柄就能直接生效。

**验证**：新增 `harness/archived-lineage-check.mjs` **12/12**（自身/父/祖父归档、无关 id、
fork 不继承、环路终止、未知 header、Set/数组、空集）；真机 `dsh --profile paseo` 上对
`6d0a20ce` 做往返——归档根前两个子会话 `archived=false`，归档根后变 `archived=true`，
取消归档后回到 `false`，且 `workspace.json` 不留副作用；`subagent-check.cjs` **48/48**、
`archive-registry-check.mjs` 2/2、`tsc --noEmit` 干净；内嵌桥（6 个文件）已重生成。

---

## 第十三轮：协议边界与子代理生命周期

### 40. 写在 `detail` 上的额外字段会被协议静默剥掉 —— 只有 item 级 `metadata` 能过插件边界

**症状**：结构化行全部退回纯文本 —— read 没有行号、edit 没有真 hunk diff、grep 没有分组、
web 卡没有引用列表。真机上如此，而**本地离线断言全绿**。

**根因**：插件子进程的出口会给每个事件跑一次 `ProviderEventSchema.parse(...)`，而
`toolCallDetailSchema` 的**每个成员都是 `.strip()`**（`@getpaseo/plugin` 的
`dist/server/provider.js:485` 起，包括最后的 `unknown` 成员）。`.strip()` 的语义是"schema
没点名的键直接删掉，不报错" —— 所以挂在 `detail` 上的 `meta` 在过边界时无声消失。item 级
`metadata` 是 `jsonObjectSchema.optional()`，原样过去。

**复现**（一行 node 命令，用仓库 `paseo-plugin/node_modules` 里那份包）：

```bash
cd paseo-plugin
node -e 'const {ProviderEventSchema}=require("@getpaseo/plugin/server/provider");
  const item={id:"i",type:"tool_call",callId:"c",name:"read",status:"completed",error:null,
    detail:{type:"read",filePath:"/a",content:"x",meta:{probe:1}},
    metadata:{locale:"zh-CN",presentationMeta:{lines:[{number:1,text:"a"}]}}};
  const p=ProviderEventSchema.parse({type:"timeline.item",sessionId:"s",item});
  console.log("detail keys", JSON.stringify(Object.keys(p.item.detail)));
  console.log("metadata", JSON.stringify(p.item.metadata));'
# detail keys ["type","filePath","content"]                                         ← meta 没了
# metadata {"locale":"zh-CN","presentationMeta":{"lines":[{"number":1,"text":"a"}]}} ← 原样保留
```

**后果**：我们曾把 DSH 的 `data.meta` 挂在 `detail.meta`，于是行号 / 真 hunk diff / grep
分组 / web sources **在真机上全部到不了客户端**；而离线断言是绿的，因为断言直接调用
`toolCallData(...)` 并把 detail 传进去，**根本没经过 `ProviderEventSchema.parse`**。这正是
它危险的地方：断言打在了错误的层上 —— 测试通过只证明"函数能读到我给的字段"，不证明
"这个字段能活着走到函数面前"。

**正确做法**：

- 数据走 **item 级 `metadata.presentationMeta`**（与既有的 `metadata.description`、
  `metadata.locale` 合并），detail 只放协议点名的字段。
- **断言要打在协议层**：真跑一遍 `ProviderEventSchema.parse`，断言字段在 parse **之后**
  仍在；同时**反向断言** detail 上的额外字段确实被剥掉（否则将来有人"顺手放回 detail"
  会一路绿到真机）。

**验证**：`harness/timeline-check.cjs` 的 "the meta survives the plugin's own event schema"
一段就是这套双向断言 —— 正向断言 `presentationMeta.lines[0].text` / `lang` / `locale` 过
parse 仍在，反向断言 `!("meta" in parsed.item.detail)`，并额外构造一个把 meta 挂回 detail
的 item，断言它确实被剥掉。

**一句话教训**：**离线断言过了不等于过得了协议边界。** 两个独立代理给出相反结论时
（一个说"字段在"、一个说"字段没了"），不用继续争论，跑一次复现命令就能定案。

### 41. 被中断的子代理永远显示「运行中」（修复中）

**症状**：被中断的子代理在 Paseo 里那一行永远 running、一直脉冲；重载插件也没用。

**根因**：子会话日志的**末事件是 `step/start`、没有 `turn/end`**（实证：某个被中断的子代理）。
`replaySubagents()` 重放这个日志后，只有 `turn/end` 能恢复终态，于是那一行永远 running。
Paseo 对子会话 attach 时的默认状态就是 running，而它的宿主只消费**终态**的 `session.turn`；
DSH 又不会为"这个进程已经死了"落任何事实，所以**光看日志形状分不出"还活着"和"被中断了"**
—— 一个活着的 agent 在两步之间写下的尾巴同样是 `step/start`。唯一能区分的是 live 通道。

**修法（进行中）**：重放时用 live 证据门控（桥在本进程播报过这个 child、或
`#observedLive` 为真）；拿不到 live 证据、own suffix 里又没有终态的，收成 `canceled`
（Paseo 自己的适配器给"被打断的回合"的就是这个状态），而不是留在 running。

**状态**：**修复中**。`session.ts` 的 `replay()` 已按上述决定改，连同 `timeline.ts`、
假桥、`subagent-check.cjs`、`timeline-check.cjs` 的用例，都在同一批**未提交**的工作区改动里；
本文写作时尚未提交，真机行为以提交后的版本为准。

### 42. `cancel_agent` 返回 `success:false`（已结案：时序，不是缺陷）

**症状**：在一个正在跑数数的 agent 上调 `cancel_agent`，返回失败（`success:false`），
而那个 agent **照样跑完**。

**结论**：**时序** —— 取消落到时那一回合已经收尾了。`{success:false}` 在 Paseo 侧只有一条
来源：`agent-manager.js` 的 `hasInFlightRun(agentId)` 为假 → `lifecycle-command.js`
提前返回 `{cancelled:false, cancellation:{status:"not_running"}}` → MCP 翻成
`{success:false}`。该分支只有 `logger.trace`，默认 info 级别**不留任何日志**，所以现场什么
都不打印。

另有一条路能产出"被拒绝"的形状，但**不是**这个：provider 回 `request.failed` 时，
`interruptSession` 会打 **ERROR** `Failed to interrupt session`，等 rescue 超时后抛
`AgentRunCancellationError` → MCP 返回 **tool error**，不会是 `{success:false}`。本机四份
daemon 日志里 `Failed to interrupt session` 计数为 **0**。

三次真机实验（一次性靶子，全部已归档）：

| 靶子 | 场景 | 返回 | DSH 会话日志的 `turn/end` | 实际 |
|---|---|---|---|---|
| A | 数到 500，在它收尾瞬间取消 | `{"success":false}` | `reason {"kind":"completed"}`（**自己跑完**） | 不是被忽略，是已经结束 |
| B | 根代理 `sleep 30` 中取消 | `{"success":true}` | `{"kind":"aborted","reason":{"kind":"user"}}` | 只跑了 step1 |
| C | 子代理 `sleep 30` 中取消 | `{"success":true}` | `aborted/user` | 只跑了 step1 |

**教训**：Paseo 的 `cancel_agent` 对"回合已经结束"和"拒绝取消"返回**同一个**
`{success:false}`。要分清两者，唯一可靠的证据是 DSH 会话日志里那一回合的 `turn/end`
reason —— 先看它，再决定往哪查。另外：**我们本来就实现了 `session.interrupt`**
（`provider.ts` 的 `case "session.interrupt"`），不是漏实现。

### 43. 被取消的根回合被上报成 `completed`（已修）

**症状**：点"停止"之后，界面显示这一回合**正常完成**，而不是被取消。

**根因**：根回合的终态只在 `session.ts` 的 `#onStatus` 里以**硬编码的 `"completed"`** 发出；
`aborted → canceled` 的映射（`childTurnState`）只用在子会话上。而 Paseo 自己的 opencode /
claude / codex 三个适配器在中断时**全部**上报 `turn_canceled`，协议侧
（`plugin-provider.js` 把 `session.turn state:"canceled"` 翻成 `turn_canceled`）消费的也正是
这个值。于是"用户按了停止"在界面上变成"一切正常"。

**修法**：记住 DSH `turn/end` 的 reason（新字段 `#turnEndState`），`aborted → canceled`，
**其余 reason 一律保持原行为**（控制爆炸半径：以 `error` / `max-tokens` / `blocked` /
`interrupted` 结束的回合仍报 `completed`，那是另一件事，这次没动）。

**验证**：`harness/steer-check.cjs` 新增 `cancel` 模式的假桥驱动，断言回执是
`request.completed` 且带 requestId、真的发了 `session/cancel`、取消后该回合不再有任何输出、
终态是 `canceled` 且 turnId 一致、同会话还能跑下一回合、**全程无 `shutdown` 帧**（＝不是杀
进程）。负向验证两条：把 `provider.ts` 改成"只回执不停"→ 20/24 失败；把 `session.ts` 退回恒
`completed` → 恰好命中那一条断言，23/24 失败。真机 `dsh --profile paseo` 端到端探针：回执
`request.completed`、终态 `canceled`、只有 step1 的 `sleep 45` 被起过。

**仍未修（见下节）**：DSH 原生子代理**无法取消** —— `DshChildSession.interrupt()` 抛
`subagent sessions are read-only`，桥的 `session/cancel` 也只认 Paseo 根会话。DSH 本身支持
（`dsh-subagent` 的 archive-admission 就是 `child.cancel({kind:"parent"})`），修它必须改
`dsh-bridge/`（要重生成内嵌桥）。目前从 Paseo 侧也够不着：provider 子代理不是 agent，
UI 只有 `provider_subagents.list/.timeline.get/.update`，没有停止入口。

### 44. 一次压缩在界面上变成两/三行 —— 宿主按 loading 行原地合并（已修）

**症状**：在 App 里手动发一次 `/compact`，时间线上出现**不止一行**压缩标记。查会话日志：
`compaction/start` 只有**一条**（带 `sourceCommandId`），DSH 确实只压缩了一次。

**第一次修（`f241ac3`）方向错了。** 当时的判断是"provider 行是只追加的、`loading` 在插件
通道上做不到"，于是把三条事件压成**一条 completed**。这确实去掉了重复，但也把
Paseo+opencode 那种「正在压缩…」的体验一并去掉了。

**真正的宿主行为（反编译证据，不是推断）。** 从宿主 web bundle
（`@getpaseo/server/dist/server/web-ui/_expo/static/js/web/index-*.js`）里挖出的压缩归并
函数：

```js
function ne(e, t, n, s) {
  if ("completed" === t.status) {
    const n = e.findIndex(e => "compaction" === e.kind && "loading" === e.status);
    const i = n >= 0 ? e[n] : void 0;
    if (n >= 0 && i && "compaction" === i.kind) {
      const o = Object.assign({}, i, s ? { timelineCursor: s } : {},
        { status: "completed", trigger: t.trigger ?? i.trigger, preTokens: t.preTokens ?? i.preTokens });
      return [...e.slice(0, n), o, ...e.slice(n + 1)];   // ← 原地改在 loading 那一行上
    }
    if (n >= 0) return e;
  }
  // 找不到 loading 行 → 追加一条新行
  const i = Object.assign({ kind: "compaction", id: u(e, "compaction", t.status, n) }, ...,
    { timestamp: n, status: t.status, trigger: t.trigger, preTokens: t.preTokens });
  return [...e, i];
}
```

**关键结论**：
- 收到 `completed` 时，宿主**全表查找第一条 `kind === "compaction" && status === "loading"`**
  的行并**原地合并** —— **不是按 id，也不是按相邻**；
- **只有找不到 loading 行时才追加新行**。

所以 `loading` + **一条** `completed` = **一行**，并且会从「正在压缩上下文」翻成
「上下文已手动压缩」。而当时发了两条 `completed`（summary 一条、end 一条）→ 第一条合并进
loading，第二条找不到 loading 行 → **追加** → 用户看到的两行（活动流里三条还含原始事件）。

**修法**：`compaction/start` 发 `loading`；`compaction/summary` 发**一条** `completed` 并记下
id；`compaction/end` 对该 id 已发过 summary 就丢弃（同时 `delete()`，保证同一份日志重放两遍
一致），没发过就补发（覆盖失败收尾与日志停在 summary 之前两种情形）。**绝不为同一个
`compactionId` 发第二条 `completed`。** 另外，被压缩接管的那条 `/compact` 命令行整条不发
（压缩标记就是它的行），关联用 DSH 自己的
`compaction.sourceCommandId === command.commandId`（真实样本两者都是 `cmd-e0bf8ecc-1`）；
`kind:"error"` 时照旧发 failed 行，因为 marker 承载不了失败。日志停在 `compaction/start`
（进程被杀）时，重放收尾把仍 loading 的行收成 completed 并打 warning
（`TimelineBuilder.settleLoadingCompactions`），否则那一行会永远 pulse。

**验证**：`harness/timeline-check.cjs` 的压缩段断言 —— 完整括号恰好 2 条（loading +
completed，同 id）、`completed` 条数恒为 1、只有 start+end / start+summary 也是 2 条、重放两遍
仍各 2 条、`/compact` 命令行 0 条、failed `/compact` 1 条 failed 行、settle 幂等。

---

### 45. `/compact · /compact` —— 行头的两半印了同一句话（已修）

**症状**（用户在 App 里截图报的）：发一次 `/compact`，行头读作 `/compact · /compact`，同一个
字符串出现两遍。

**根因**：行头是 `label · summary` 两半拼的。

- `label = toolLabel(item.name)`，而命令行 item 的 `name` 就是 `/${name}`；
- `summary = truncate(description === "" ? primary : description)`，命令行没有 `description`，
  于是 `summary = primary`；
- 而 `#commandDone` 把 `detail.label` 也设成了同一行 `/${name}` —— `primary` 与 `label` 同值。

同一类共三处，判据都是"两半说同一句话"：`todo_write`（`detail.label` = `UI.toolLabels.
updateTasks` = 工具名标签「更新任务清单」）和 `ask_user_question`（「提问」）走的是同一条路。

**修法**（三处）：

1. **服务端**：`#commandDone` 的 `detail.label` 改放**参数**（`command/run` 的 `data.args`，
   `trim()` 后）。行头的第一半已经是命令本身，参数才是屏幕上还没有的信息：`/compact` 没有
   参数 → 第二半为空；`/goal <目标>` → 显示目标。
2. **客户端** `plain_text` 分支去掉 `|| text` 回退：空 `label` 是一个**值**，不是"没有
   label"；旧回退把输出提升成 summary，同时让展开体丢掉那段输出。`label` 归 label、`text`
   归 body。
3. **客户端**在数据层做通用去重：`summary === label` 时置空。**放在 `tool-call-data.ts`
   而不是 `.tsx`** —— 本仓库的约定是纯函数才断言，React 组件刻意不断言。

**验证**：`harness/tool-call-check.cjs`（289 条全过）新增 —— 无参数命令行 `summary` 与
`headline` 均为空且输出仍在 `body`、带参数命令行 `summary` 就是那段参数、`todo_write` /
`ask_user_question` 的 `summary` 为空（用 `toolLabel()` 取值，不硬编码语言）。
`harness/timeline-check.cjs` 断言 `command/done` 的 `label` 是参数（空参数 → 空串、非字符串
`args` 退化成空串、`command/run` 缺失时仍用兜底标题且 label 为空），以及被压缩接管的
`/compact` 整条不发。

### 46. 展开的正文"太白"：非 diff 块一律用 muted 前景色（已改）

**症状**（用户报）：点开工具行，只有带 `+`/`-` 内联格式的 diff 块有颜色层次，**其余展开块
（命令 banner、命令输出、读取的代码、搜索命中、兜底代码面）通篇是全对比前景色**，在深色主题
下"太白"，和旁边的思考行、行头标题（都是 muted）不是一路。

**根因**：Phase 1 把每个数值收进 `client/tokens.ts` 时，正文色照抄了 DSH —— DSH 的
`.line` / `.readBody` / `.match` 确实是全对比前景色。但那是 DSH 自己的排版语境；本仓库的
思考行（`inline-thinking.tsx`）和行头标签用的是 `foregroundMuted`（第 30 条里"标签太白"
那次就是这个结论），两套并存就出现了"同一屏里有的字灰、有的字白"。

**修法**：只改 token 表，组件一行不动 —— 六个正文样式从 `colors.foreground` 换成
`colors.foregroundMuted`：

| 样式 | 覆盖的块 |
|---|---|
| `commandTextStyle` | 命令 banner 的命令行 |
| `outputTextStyle` | 命令输出 |
| `codeTextStyle` | 读取/搜索/兜底代码面（`headline` 与 `body` 共用） |
| `searchLineTextStyle` | 搜索命中的那一行 |
| `searchFilePathTextStyle` | 搜索分组的文件路径（保留 600 字重） |
| `readLineTextStyle` | 读取卡里的代码 |

**边界**：diff 块**不动** —— `+`/`-` 行仍按 `diffTextColor` 上语义色（成功/危险），上下文
行本来就是 muted；这是用户唯一明确要保留的"内联格式"。web 块也没动：URL 与来源标题是
`accent` 链接色，正文本来就是 muted。

**验证**：`harness/style-check.cjs` 240/240（四条旧断言从 `foreground` 改成
`foregroundMuted`，新增 `codeTextStyle` 与 `readLineTextStyle` 两条，diff 的语义色断言原样
保留）；`npx tsc --noEmit` 干净；`harness/tool-call-check.cjs` 289/289（tokens 参与编译）。
这是**有意偏离 DSH**，与第 30 条"标签用 muted"同源，已记进
`docs/RENDER-PLAN.md` 的「刻意的偏离」。

---

### 47. 侧边「变更」面板卡死 —— 生成文件的单行长度变成下游的平方级成本（已修）

**症状**（用户报）：在 Paseo 里点侧边的「变更」面板会**卡死**，别的项目不会，"只要有几行代码
变动"就触发。我把工作区改动全部撤销后面板立刻恢复（显示"没有可显示的变更"）——这个对照
本身就把范围缩小到了"改动的内容"，而不是"仓库或环境"。

**根因**：不在仓库大小，也不在改动行数，而在**最长的那一对改动行**。仓库其实很小（受控 95 个
文件 / 2.0 MB，`git status` 4 毫秒，`node_modules` 被正确忽略）。问题是
`paseo-plugin/server/bridge-assets.ts` —— 桥的 base64 内嵌副本 —— 生成时**一个文件一行**，
第 16 行是 **77,318 字符**；全仓库第二长的行只有 2,988 字符（差 26 倍）。

diff 只能按行告诉你"这一行被删了、那一行被加了"，要说清**这一行里哪几个字变了**，就得再做一遍
字符级对齐；而"两个序列的最佳对齐"要一张 `(m+1)×(n+1)` 的表：

```
77,318² = 5.98e9 格 ≈ 22.3 GB（仅 DP 表，按 4 字节/格）
```

base64 还有雪崩性质：源文件中间改一个字节，它后面所有字符全变。于是"改一行代码"= "整条 7.7 万
字符的行重写"。三次相关提交的 diff 形状一模一样：**13～16 行 diff，其中一行 75,895～77,319
字符**。行数很少，长度是灾难 —— 这就是"几行变动就卡死"。

**修法**：让生成文件不再有长行。

1. `paseo-plugin/scripts/generate-bridge-assets.mjs` 把 base64 按 **76 字符**分块、拼成多行
   字符串字面量（PEM 体那种写法）。最长行 77,318 → **84 字符**，行内对齐的表格从 59.8 亿格
   降到 7,056 格（约 85 万倍）。代价是这个文件的 diff 从 1 行变成约 1,600 行 —— 但每行都短，
   处理量是线性的。
2. 新增 `.gitattributes`，对该文件标 `-diff`：向 git 要 diff 的查看器会直接得到
   "binary files differ"。实测过渡期最重的场景（删掉旧的 77K 行）diff 只有 3 行、最长 101 字符。

**教训**：仓库大小、文件数、改动行数都不是"diff 会不会卡"的指标，**最长的那一对改动行才是**。
生成文件尤其容易踩 —— `bridge-assets.ts` 一度"只有 22 行"，看着极其无害。base64 不换行不只是
审美问题：任何做行内对比、行内高亮、语法分析的下游工具都会被它拖死（PEM 固定 64 字符一行，
历史原因之一就是这个）。

**验证**：`harness/bridge-assets-check.mjs` 新增一条"没有一行长到让 diff 变成平方级"的断言
（现 2/2），并把"漂移归因"的解析改成能读分块拼接；真值校验走**插件自己的运行时**（`require`
编译产物再 base64 解码），而不是另写一遍解析 —— 7 个桥文件与 `dsh-bridge/` **逐字节一致**；
`npx tsc --noEmit` 干净；16 个离线/插件层脚本全绿；用户实机确认面板"秒开"。

---

## 第十四轮：撤回——表面替换的正确写法、v4 日志格式与刷新旁路

这一轮把「撤回（rewind）」从方案 A（复用 `dsh-rewind-plugin`）改成自研，并在真实
`dsh --profile paseo` 上跑通端到端。**离线断言全绿、真实 append 必挂**在这里发生了两次，
值得逐条记下。

### 46. `assistant/message` + replace 是死路：DSH 的 replace 校验与消息类型契约互斥

**症状**：撤回请求成功返回 `kind:"success"`，但会话日志里没有任何替换事件，模型上下文也
没有变化；真实桥进程里错误被 `request.failed` 吞成一句失败。

**根因**：DSH rc.2 的 `session.append(...)` 对 replace 调用
`assertSourceEventReferences(event, shadowedSeqs)`，要求 `sourceEventSeqs` **覆盖每一个被
遮蔽的 surface 节点**；而 `assistant/message` 被契约禁止携带 `sourceEventSeqs`
（"embeds its source stream"）。两者互斥，只要区间非空必抛。

**修法**：占位事件换成可携带 `sourceEventSeqs` 的类型（`user`/`system`/`developer`），
并显式传 `sourceEventSeqs: [...shadowed]`。区间两端必须是**当前 `surface.nodes` 的 seq**，
不能用日志 seq；`endSeq` 取可见面尾部。

**教训**：`session.append` 在写前校验，失败不会改日志，所以"回执成功"不代表事件真的写进去了。
断言必须打在**真实 DSH Session/log**上（`harness/revert-shape-probe.mjs`、`harness/rewind-e2e.mjs`），
mock 只能证明纯函数。

### 47. v4 日志格式：`system/message` 必须处于打开的 turn/step 内

第一版修法用空 `system/message` 当占位（`deriveEventMessage` 返回 null，不进模型上下文）。
真实跑起来后：

- 撤回回执成功，但 `paseo/history` 读回 **0 条事件**；
- 会话日志尾部确实多了一行 `system/message`，但整份日志被判定 **corrupt**
  （`session "…": stored log is corrupt: SessionFormatError: system/message does not match an
  open turn and step`）；
- 后果不是"少一行"，而是**重开会话时历史全部丢失**。

**根因**：会话日志 v4 编解码器（`@deepseek-ai/dsh-session-format-v3-to-v4`）的状态机要求
`system/message`、`developer/message`、`assistant/message` 必须匹配当前打开的 turn/step；
撤回发生在 agent 空闲（`turn/end` 之后），没有打开的 turn，这条事件无法被合法编码。
`user/message` 没有这个约束。

**修法**：标记改用 `user/message` + **非 `user` 的 source kind**（本仓库用
`source.kind = "paseo-rewind"`）。非 user 源同时满足：不是撤回锚点、Paseo 重放跳过不显示、
记忆插件不采集。模型上下文会多一条 `(empty message)` 用户消息（与 `dsh-rewind-plugin`
同款取舍），实测无副作用。

**第二个坑**：标记 append 之后还要 `await ctx.get('sessions').flush(session)`。宿主的
时间线重建/重开会话紧跟在回执之后读日志，缓冲未落盘的标记会让重放仍带着被撤行
（"回执成功但界面没变"）。调试时 `history` 读回空、日志尾却没有标记，就是这个原因。

### 48. 重放折叠不能折 compaction：surface 是模型可见面，不是人类转写

第一版 `history()` 把所有 replace 都折叠。在真实会话上量化：8494 条事件 → 2447 条、
205 条用户消息 → 60 条。DSH 源码注释明确说模型可见面故意遮蔽被替换区间，
append-origin 事件才是人类转写的素材。

**修法**：只折叠本桥的撤回缝（按持久化的 `source.kind` 识别），遮蔽
`[startSeq, seamSeq-1]`（含尾随 `step/end`/`turn/end`）；compaction 的 replace 不折。
用真实会话日志副本做「重放保真」断言（`harness/replay-fidelity-probe.mjs`）。

### 49. 插件 provider 的 append-only history（上游 #4667）只能靠 Reload 旁路

Paseo 的 `plugin-provider` 把翻译后的事件推进一个只追加数组，`revert()` 只转发、不动它；
撤回后宿主强制从该数组重建时间线，于是旧行复活。上游 issue #4667（open，p2），
修复 PR #4668 关闭未合并；0.11.4/0.12 beta 均未修，插件协议也没有"删行"事件。

可行方案：撤回成功后**先回 `request.completed`**，再延迟 ~500ms spawn
`paseo agent reload <agentId>`（等价用户点 Reload agent：关会话再带 persistence 重开，
桥重放折叠后的 history）。**不能 await**：daemon 撤回持有 pending run，reload 会取消在飞
回合，两者互相等待。agent id 用 daemon 注入的 `config.env.PASEO_AGENT_ID`。
再加「停放会话」（空闲 dsh 进程 TTL 30s、同 cwd/route 才复用）把冷启动 1.5–2.7s 省掉。

### 50. 用户消息行的令牌不要"先显示后补"

旧实现先发一条无 `revertToken` 的用户行，拿到 DSH `messageId` 后再用同一个 id 补发。
Paseo 的按钮是**按 agent 能力位**显示的，不按行过滤：两次发射之间的窗口里点击撤回，
宿主报 `No provider revert token for message …`。改成拿到 `messageId` 后只发一次。

### 51. 停放进程的三条底线

1. 只停放**空闲**会话（有回合在跑就 shutdown）；
2. 只用**相同 cwd + route** 复用（否则初始化过的旧 route 会被静默沿用）；
3. 停放期间把处理器换成静默集（游离帧不能发给已关闭的会话）；进程退出要从池中移除，
   TTL/上限兜底，provider 整体关闭时清池。

**验证**（本轮新增，改撤回/桥后必跑）：`harness/revert-check.mjs`、
`harness/surface-check.mjs`、`harness/file-snapshot-check.mjs`、
`harness/revert-shape-probe.mjs`（真实 DSH Session）、
`harness/replay-fidelity-probe.mjs <log>`（真实日志）、
`harness/rewind-e2e.mjs`（真 profile 3 回合端到端：回执/文件/history 折叠/无 command 行/
暗号测试）。**停放池这条路后来被整条删掉**：reload 旁路移除后 `hold`/`release` 只是空壳，
`harness/parked-sessions-check.cjs` 先删，`paseo-plugin/server/parked-sessions.ts` 本体随后也删
（提交 bf093a7，`RELEASE_TIMEOUT_MS` 移入 `provider.ts`）；共享子进程的引用计数改由
`multi-session-check.mjs` 的 `poolClaimCount` 断言覆盖。下面第 51 条与第 65 条里的停放细节是
**历史记录**，代码里已不存在。
真机验收要用**新会话**（能力位只对新会话生效）。

---

### 52. 时间线重建后「工作时长」归零 / 少一段：重放必须带原始时间

**症状**：撤回触发 reload 重建时间线后，之前所有消息的「Worked for」都变成 0；修好时间戳后，
首轮又从 5s 变成 2s。

**根因**：Paseo 客户端用 `deriveStreamTurnTiming` 按时间线行的时间戳算时长（回合最后一行 −
用户消息行）。provider 的 `timeline.item` 不带 `timestamp` 时，daemon 按**事件到达时间**盖章：
重建时所有历史行都盖成同一时刻 → 全部 0 秒。修法是重放时把 DSH 存储事件的 `time` 转成 ISO
返回（主/子会话、user/builder/settle 行全覆盖）。

首轮少 3 秒是另一层：live 的首次提交时刻早于 DSH 进程启动，而 DSH 日志里的 `user/message`
是启动完成后才写的，重放没有提交时刻可用。这是数据缺口，不是算法 bug；Paseo 没把提交时间
传给 provider，无法可靠还原。

### 53. 「撤到空」在 live 客户端刷不干净 → 第一条消息直接拒绝撤回

**症状**：把会话撤到只剩系统提示后，App 仍显示旧消息；再点旧消息报
`No provider revert token for message user:history:N`，重启 App 才看到刷新后的状态。

**根因**：空重建的新 epoch 里没有事件（或只有一条通知），而 Paseo 客户端只在收到
「epoch 不匹配 + seq 1」的时间线行时才重置 live 时间线（bundle 里
`drop_epoch && seq===1 → resetLiveTimeline`）；撤回成功后客户端紧跟着的 refetch 又与
reload 竞争，事件可能在基线未就绪时被丢弃。

**走过的弯路**：先尝试在空重放时发一条 info 通知「会话已回退到起点」作为新 epoch 第一行。
daemon 层探针 PASS，但真机 App 仍可能因上述竞态不应用，且它只是把"刷新失败"包装成
"有提示"，不解决不确定的 live 刷新。

**最终决策**：撤回**当前可见对话的第一条消息**（含 compaction 后成为第一条的情况）在桥侧
直接拒绝，返回短提示「首条消息禁止撤回」——不写日志、不打断运行中回合、不触发 reload。
第一条之后的撤回完全不变。通知行补丁随之移除（空重建不再可达；历史遗留空会话重开就是
空对话）。Paseo 的撤回菜单按 provider 能力位渲染、不能按行隐藏（token 缺失只在点击时报错），
所以体验是"能点、点了被明确拒绝"；按行隐藏需要上游契约。

---
### 55. 撤回点击后没有反馈：用一条会随重建消失的临时通知

**现象**：点撤回后到旧行消失之间约 1 秒没有任何 UI 反馈（App 自带的按钮 pending 只覆盖
RPC 往返，覆盖不到 reload）。

**做法**：provider 在 `session.revert` **成功返回后、请求 reload 前**发一条 info 通知
「正在回退，请稍候」。它进的是旧时间线 epoch，重建后随旧行一起消失，所以只是临时状态，
不会留在历史里；首条被拒绝（桥侧直接抛错）不会走到这里，因此不会误报。
限制：若自动 reload 失败，这条通知会留下（旁边同时出现「时间线未自动刷新」提示）；
通知行不可更新，只能依赖 epoch 重建清理。

---
### 56. 审计收尾：reload 前的通知会被新 epoch 吞掉、history 失败不能伪装成空

**P1-1/P1-2 跨刷新通知**：撤回成功到 daemon 重建时间线之间约 1 秒。插件在 reload **之前**发出的
`session.notice`（文件恢复失败、自动刷新失败）属于旧 provider 会话；`reloadAgentSession` 会
丢弃已提交时间线并从新会话的 replay 重建，旧 epoch 的 notice 行随之消失——用户只看到文件
“没回来”或界面没刷新，却没有任何提示。修法：provider 维护
`providerSessionId → dshSessionId` 与按 dshSessionId 的延迟通知队列；新会话 `session.ready`
之后、daemon 采集 history 之前 flush，通知就成为新时间线的一行。文件失败通知改为显式延迟；
刷新失败按“旧会话还在就立即发，否则入队”。

**P1-3 history 读取失败**：`history()` 的 open 失败（非 NotFound）曾返回
`{available:true, events:[]}`，重开会话就是空白对话，只有 bridge stderr 有原因。改为
`unavailableHistory(error)`；插件侧同时发一条「会话历史读取失败」时间线警告。

**P1-4 撤回窗口的 prompt**：`session.revert` 成功后到 reload 关闭会话之间，prompt 会与
reload 竞争（被 cancel、丢失或追加到冻结区间之后）。provider 在撤回开始置
`#reverting`，该窗口内 prompt 直接以 `session.prompt_result failed` 拒绝并提示
「正在回退，请稍候」；reload 成功关闭会话、拒绝撤回、刷新失败、或 15s 兜底时释放。

---
### 57. 审计 P2/P3 收尾：文件层生命周期、agent 定位与死代码

- **rescue 覆盖**：同一路径第二次撤回时，rescue 文件名只按 counter 生成会被覆盖；改为
  `时间戳-counter-编码路径`，两次撤回各留一份。
- **objects 无回收**：prune/trim 只改 journal，内容对象永久残留。新增 `collectGarbage`：
  按当前 journal 的 backup 引用集删未引用对象；撤回的 prune/trim 后调用。
- **journal 并发**：并行编辑工具的 `appendFile` 与 prune/trim 重写可能交错，坏行会被读取端
  静默跳过。所有 journal 读改写进私有写队列 `#enqueue`（串行）。
- **chmod 失败语义**：内容已恢复但 chmod 失败时不再把路径报成 failed，只 warn。
- **agent 定位**：自动 reload 的兜底扫描从“原文包含 sessionId 即返回第一个”改为解析
  persistence/runtimeInfo 的 plugin handle、精确匹配 DSH session id；多个记录命中则放弃并记日志。
- **停放接管**：take 返回后进程可能在重接 handler 前退出 → 回退冷启动；接管后按目标 mode
  重置 plan（失败只记日志，不失败 open）。mcp-injection 的补丁生命周期断言也按停放语义更新：
  idle session.close 会停车，provider teardown 才删 patch（10/10）。
- **用户可见错误**：撤回令牌无效/消息不在可见面/范围不支持/撤回进行中改中文提示。
- **死代码/注释**：删未用导入、`pendingSkips`、`str_replace_editor`、`DshRevertResult` 的
  error 分支；修正孤儿 JSDoc、"500ms"、`dsh-rewind`、emit 等过时注释。

#### 57b. rescue 文件名再改：编码全路径会 ENAMETOOLONG（2026-10-20 全量审查补记）

**症状**：路径很深的文件在 `both` 撤回时恢复失败，文件保持已改、回执把该路径整体报
`failed`；rescue 目录里没有它的备份（而 rescue 正是手工重试的唯一材料）。

**根因**：上面第 57 条把 rescue 名改成 `时间戳-counter-编码全路径`。URI 编码后的绝对路径
在约 240 字符以上就超过 Linux/macOS 的 `NAME_MAX`（255 字节），`copyFile` 抛
`ENAMETOOLONG`，整个恢复随之失败。

**修法**（`dsh-bridge/lib/file-snapshots.js:538-566`）：名字改为
`<Date.now()>-<counter>-<sha256(路径) 前 16 位 hex>-<净化并截断到 64 字符的 basename>`。
长度有界、每路径可区分（sha256 前缀）、basename 仍可辨认；`counter` 继续保证同一路径的两次
撤回各留一份。只改 rescue 文件的**命名**：journal/objects 格式未动，旧版本写下的 journal
仍能原样恢复。

**验证**：`node harness/file-snapshot-check.mjs` 49/0，其中含“rescue 内容是恢复前内容”
（:103-106）与“两次撤回的 rescue 互不覆盖”（:312 起）两条用例；240+ 字符长路径本身未单独
构造实跑（本条为代码审查修正）。

#### 57c. 「DSH 没有 str_replace_editor」这个前提不成立（2026-10-20 全量审查补记）

第 57 条把 `str_replace_editor` 当死代码删掉，依据是“DSH 没有这个工具”。**前提是错的**：
`@deepseek-ai/dsh-tool-str-replace-editor@0.2.1-rc.2` 是一等公民包（base/web bundle 不默认
挂载，部署显式挂上就有；`dsh-workspace-changes` 也依赖它）。模型看到的工具名是
`str_replace_editor`，写命令 `create`/`str_replace`/`insert`，文件参数是 `path`（不是
`file_path`）。

**后果**：只撤 `write`/`edit` 时，一个只用该工具改过文件的会话做 `both` 撤回会**报成功却
不恢复文件**——正是本仓库最贵的那类“静默降级”。

**修法**（`dsh-bridge/lib/file-snapshots.js:57-78, 116-142`）：`TRACKED_TOOLS`（write/edit）
之外单独识别该工具；`mutationPathOf` 从 `path` 取路径且只认三个写命令，`view`/未知命令返回
`undefined`（不算写——把一次读记成“宣告该文件最新状态的编辑”，撤回会去重写一个根本没被改过
的文件）。`isTrackedTool` 只做名字级过滤，参数级判断在 `mutationPathOf`。

**验证/缺口**：`node harness/file-snapshot-check.mjs` 49/0，但只断言了 write/edit/read/bash
四例，**未覆盖 `str_replace_editor` 的三个写命令与 `view`/未知命令分支**（建议补 5 条：
tracked、三个写命令各取到 path、view → undefined、未知命令 → undefined、缺 path →
undefined）。本条为代码审查修正，离线检查待补。

---

### 58. 升到 DSH 0.2.1-rc 后每个回合都失败

**症状**：升级 DSH（`0.2.0-rc.2` → `0.2.1-rc.2`）后，所有回合直接失败；时间线上只有一条
空的 `[error]`，用量/重放都跟着空。界面看不出原因。

**根因**：`0.2.1` 收紧了 system-prompt 的模板变量——**只注册 `provider` 和 `model`**，
`{{cwd}}` 不再存在。而 bridge 的 `system-prompt.personaSuffix` 和 `preset-standard` 的人设里
都写了 `Your working directory is {{cwd}}.`，于是每个回合在提示词装配阶段就抛：
```
unknown prompt variable "{{cwd}}" in section "deployment:persona-suffix"; registered variables: provider, model
```

**修法**：删掉人设里的 `{{cwd}}`（`dsh-bridge/cordis.patch.yml` 与 profile 的 `preset-standard`）。
模型的工作目录由运行时上下文/工具侧提供，不靠这个变量。删掉后对 `0.2.0` 也无害（只是少一句
cwd 提示）。

**同一版本还有第二个坑**：`0.2.1` 的模型目录是**异步物化**的。Paseo 的 catalog 探测**故意不
`initialize`**（避免钉住路由），于是启动瞬间读到的 `models` 恒为 0 —— 表现是 **provider 可用、
但模型选择器里一个模型都没有**。修法：catalog 里先用 profile 默认路由做一次
`resolveCallConfig` warm-up，再对空结果做**有界重试**（~3s），等适配器注册完。

> **教训**：**升级上游运行时属于"重载之外的第二条隐藏路径"**。它不会改你的代码，却会因为
> 提示词变量、插件 schema、服务名、异步就绪时机这类"软契约"让功能静默失效。升版后必须重跑
> `plugin-check`，而不是只看 `doctor`（`doctor` 只查安装完整性，查不出回合层失败和空目录）。

### 59. 子代理编辑的文件不随父会话撤回 → 归并到根会话

**症状**：主会话 `both` 撤回成功（daemon 日志 `agent.rewind.start` / `agent.rewind.complete`
均为 `mode:"both"`；DSH 日志写入 `source.kind=paseo-rewind` 标记并遮蔽目标区间），但主会话
派子代理用 `write` 改的文件仍在工作区；回执 `files` 为空，父会话 journal 里没有该路径，
`~/.dsh/paseo-rewind/` 下也没有子会话目录。

**根因**（2026-10-19 真机取证）：`captureFileBeforeTool` 对 `header.origin==='subagent'`
（或 `delegationDepth>0`）直接 return；journal 按 sessionId 分目录，撤回只读父会话自己的
journal。子会话的编辑只在子会话日志里，父撤回寻址不到。实测证据：子会话 `9ef84cb2…` 的
DSH 日志里有一条 `write`，`file_path=<工作区根>/subagent-rewind-probe.txt`
（mtime 13:02:21.97）；13:02:39 撤回 `mode:"both"` 后文件仍在（内容 `SUBAGENT-EDITED-IN-WORKSPACE`），
父 journal 只有更早的两条无关记录。

**修法**：
- 新增纯模块 `dsh-bridge/lib/snapshot-owners.js`：`isDelegatedSession` + `rootSessionFor`
  （沿 `header.parentSession` 用 live `ctx.sessions` 上溯到非子会话；缺 `parentSession` /
  父不 live / 血缘成环 → 返回 undefined，fail-open）。
- `captureFileBeforeTool` 改为**先解析根会话**：锚 = 根会话当时最新人类消息 seq，快照写
  **根会话**的 journal/objects；新增 `sessionId:callId → owner` 内存映射，供 `commitFileTool` /
  `dropFileTool` 找回同一个 pending 键。路径按**工作目录服务**的当前目录解析（与
  `write`/`edit` 一致；`header.cwd` 只是会话最初的项目目录，不是执行时的目录）。
- 孙级逐层上溯；bash/外部进程/用户改动的边界不变。

**验收**：
- 新增 `harness/rewind-merge-check.mjs`（当时 31/31，第 60 条修后 37/37）：解析（子/孙/仅
  `delegationDepth` 都到根；缺链/死链/环 fail-open）、归属（子/孙编辑落根 journal、
  子会话无目录、相对路径按工作目录服务的当前目录）、失败/未跟踪不记录、双树隔离、
  `planRestore`/`restore` 覆盖子代理编辑。
- 既有离线回归：`file-snapshot-check` 41、`revert-check` 98、`surface-check` 18、
  `revert-shape-probe` 10，全部 PASS。
- 程序化真机探针（新 `dsh --profile paseo`，`paseo/revert both`）13/13：父会话
  `parent-control.txt` 与子代理 `subagent-test.txt` 均进根 journal（anchorSeq=25），
  子会话 `1294f547…` 无 journal；回执 `files.deleted` 同时列出两者，两文件均被删除。
- `rewind-e2e`（3 回合真机）12/12 PASS，既有文件回退与上下文撤回未回归。

**边界**：与 `dsh-rewind` / Claude Code checkpoint 的「子代理编辑不恢复」相反，是本项目的
有意扩展；上溯失败时退化为旧行为（不跟踪）。子会话自身仍不可撤回（只读投影）。

> **教训**：**"不可撤回"要先分清是语义边界还是实现缺口**。原先写进"已知限制"的理由
> （子会话没有父锚点、seq 不可比）只说明"不能直接复用子会话锚"，不说明"不能归并"——
> 按执行时的**根锚**把编辑记进**根 journal** 即可，代价只是一次 `sessions.get` 上溯。

### 60. 归并实现的审计修正：callId 键维度、工作目录解析、后台子代理锚边界

**背景**：第 59 条提交（`4fea24b`）后做了一次独立全链审查（只读子代理，报告在仓库外）。
结论「有条件通过」：无 blocker，3 个 major + 1 个接线测试空洞。

**M1 `callId → owner` 键丢了会话维度**：
- 证据：`exec.callId = block.id` 由 provider 铸造（`dsh-agent-loop/lib/index.js:512`），DSH 只
  约束会话内的 call→result 关联（`dsh-session/lib/index.js:1217`），没有进程级唯一分配器；
  审查扫本机 474 份日志，14860 个 callId 里 32 个跨 4 个会话重复（`session/fork` 复制日志，
  `dsh-session:2008`）。原 `FileSnapshots.pending` 的键已经是 `sessionId:callId`。
- 后果：两个会话/兄弟子代理拿到同一 callId 时，一方的 commit 会按另一方 owner 提交 →
  A 工作区的路径写进 B 的 journal（B 撤回时改到 A 的文件），A 的 pending 永久泄漏，且不报错。
- 修：抽出 `snapshotOwnerKey(session, callId) = "sessionId:callId"`；capture/commit/drop
  都用执行会话重算键；`exec.callId` 缺失直接返回。

**M3 相对路径按 `header.cwd` 解析（可能删错文件）**：
- 证据：`write`/`edit` 按 `ctx.workingDirectory.ensure(agent)` 的当前目录解析
  （`dsh-tool-fs/lib/index.js` session-cwd）；子会话 `header.cwd` 复制自父会话
  （`dsh-subagent/lib/index.js:350`），实际工作目录是 `create.cwd`（`:1524`，
  `workingDirectory.set(child, create.cwd)` 在 `:1804`）。
- 后果（真反例）：父会话在 /repo、子代理 `cwd:"sub"`、`write {"file_path":"note.txt"}` 实际写
  /repo/sub/note.txt；快照却 stat /repo/note.txt 并记成"新建"（backup=null），撤回时若
  /repo/note.txt 已被别人创建就会被删除（rescue 有副本，但 UI 不提示）。`cd` 后的根会话
  自己也有同样问题。
- 修：`workingDirectoryOf(session)` 优先
  `ctx.get('workingDirectory')?.get(session)`，服务缺失/异常才回退 `header.cwd`；
  测试用 `workingDir` 字段显式建模该服务，并断言 `header.cwd ≠ workingDir` 时按后者解析。

**M2 后台子代理的锚是"执行时"而不是"派发回合"（未改代码，文档化）**：
- 子代理工具立即返回（`dsh-tool-subagent`），父回合结束后它仍可能继续写文件；锚取
  "执行时根会话最新人类消息"，不是派发它的那条消息。
- 反例 A：H1 派子代理 → 父回合结束 → 用户发 H2 → 子代理在 H2 期间写文件 → 撤回 H2 会
  回退这些文件，尽管派发它们的是 H1（对话里 H1 的派发仍在）。
- 反例 B：撤回 H2 时子代理仍在跑（`settleAgentForRevert` 只取消根 agent）→ 撤回后根会话
  最新人类消息回落到 H1，子代理随后写的文件锚到 H1；两消息会话里 H1 是首条（首条禁止
  撤回），这些改动**再也撤不掉**。
- 处理：写进 `docs/REWIND.md` 已知限制，把"父 both 撤回会回退子代理文件"改成有条件表述；
  "派发回合取锚"（用子会话投递消息的 time，在根表面按 time<=该时刻定位）留作后续设计。

**M4 测试与探针补齐**：
- `harness/rewind-merge-check.mjs` 31 → 37 条：新增 fork 形状（`parentSession` 但非委派必须
  停在自身）、owner key 跨会话不同、工作目录解析、同路径父子先后写（earliest-touch 恢复）。
- 新增 `harness/rewind-merge-e2e.mjs`：真机可复跑探针（父写 + 子代理写 → both 撤回 →
  两个文件都删除、子会话无 journal）。
- `harness/replay-fidelity-probe.mjs` 的期望改为从原始 `surfaceOps` 独立推导（不再是
  fold-vs-fold），带缝日志与干净日志各 4/4。

**仍存在的边界**：M2 语义在提交时未改（第 61 条已落地：锚绑派发回合 + 撤回范围取消）；
rescue 覆盖手动改动无 UI 提示；fail-open 只有固定日志行、无原因码；server 接线（事件顺序）
仍无离线覆盖，靠真机探针兜底。

> **教训**：审查「键」和「路径」这类基础设施维度时，要直接查上游契约（callId 唯一性、
> 路径解析入口），不要因为默认 provider 行为"看起来没问题"就放过——它们决定的是
> 错归/错删这类**无声故障**。另外，测试如果自己复刻了被测实现的关键判断，就只证明了
> 复刻是对的；真机探针要入库、可复跑，才算验收证据。

### 61. 撤回后的会话重开把活着的子代理误标 canceled；派发回合锚与撤回取消

**症状**：撤回一条「派遣子代理之后」的消息后，仍在运行的后台子代理在 Paseo 里变成
已取消/停止；实际它还在后台跑完。

**真机复现**（2026-10-19，真实 Paseo daemon 路径：`paseo run` 建 agent → 派后台子代理跑
60 秒、每秒写 progress.log → 发后续消息 → 用 DaemonClient 发 `agent.rewind.request` 撤回
后续消息）：
- daemon 日志：`parked:park … (size 1)` → `parked:take …` → `agent reload … exited 0`
  （同一 dsh 进程被停放复用，**没被杀**）；
- 插件日志：`subagent 499cbf5d…: stored history ends with no turn terminal (the last turn was
  never closed); closing it as canceled`；
- 子会话日志之后仍写入 `seq 31 turn/end {reason: completed}`，progress.log 60 行写满，
  父会话收到 DONE；
- daemon 的 provider 子代理行 `status: "canceled"`。

**根因链**：
1. 撤回刷新 = 关 provider 会话 + 带 persistence 重开（`reloadAgentSession(rehydrateFromDisk)`）。
   **重开前** daemon `cancelRunningProviderSubagents()` 把子代理行标 canceled；清行的
   `deleteParent` 反而在**重开之后**的 `resumeSession` 路径里（本机 0.11.2
   `@getpaseo/server` `agent-manager.js:867-885`）——所以旧行先被标 canceled，接着靠插件
   `replaySubagents()` 重新播报重建。重放判错就会直接表现为「子代理消失/停止」，而不是
   一个可自愈的短暂状态。
2. 插件 `session.close({park:true})` 只在根回合空闲时停放 → 进入停放池（进程存活）。
3. 重开后插件 `replaySubagents()` 用 `announcedLive = #children.has(id)` 判活：新 provider
   会话没有桥的再次播报（桥里该 child `opened=true`，不会对第二个会话重发
   `session.child-opened`）→ 历史停在 turn 中途 → 按被杀处理，收尾 canceled。**子代理实际
   仍在跑**，只是 UI 与后续事件归属错了。

**修法**：
- 插件 `DshSession` 记录 `#adoptedParkedProcess`（`open()` 取到停放进程时置 true）；
  `replaySubagents()` 的 `announcedLive` 改为 `#children.has(id) || #adoptedParkedProcess`——
  接管的同一进程里「历史停在 turn 中途」是活证据；冷启动仍按被杀处理。
- 桥新增 `dsh-bridge/lib/child-anchors.js`：子会话每次 `turn/start` 记录
  「根会话当时最新人类消息 seq」（派发/续接回合）。文件快照优先用该锚，修掉第 60 条 M2 的
  跨轮归属问题。
- `revert()` 在 append+flush 之后、文件 restore 之前调用 `cancelWithdrawnDelegations()`：
  锚 `>= targetSeq` 的子代理通过 DSH `subagents.interrupt(childId, {kind:'ancestor', agent:根agent})`
  中止；锚更早的保留继续运行。`interrupt` fire-and-return；锚未知不取消（保守）。

**验收**：`rewind-merge-check` 45/45（新增 ChildAnchors 8 条）；`subagent-check` 64/64
（新增 adopted 重开不 canceled、冷启动仍 canceled、子代理仍播报 3 条）；`file-snapshot` 41、
`revert` 98、`surface` 18、`revert-shape` 10、`plugin-check` 32、`parked` 27；`tsc --noEmit`
干净；内嵌桥 16 文件已重生成。

**边界**：`interrupt` fire-and-return（子代理可能再写几笔）；未知锚不取消；续接子代理在新
`turn/start` 刷新锚；取消保留 Activation/pending inbox，可被再次唤醒。

> **教训**：**「进程没死」不等于「UI 认为它活着」**。provider 会话的 close/reopen 是刷新
> 时间线的必要路径，任何跨会话存活的对象（这里是从子会话重放出来的子代理）都必须有明确的
> 「仍在运行」证据来源，否则重放只能默认「它已被杀」——这个默认会让用户以为后台工作停了。
> 同时，活着的子代理必须与「撤回范围内的副作用」绑定：撤回覆盖派发回合就该真停，否则它会
> 继续在已撤回的指令上写文件。

---
### 62. 撤回实现全量审查：7 个桥侧 major + 7 个插件侧 major 的修复

**背景**：第 59/60/61 条把父子归并、派发回合锚、范围内中断做完后，用两个**全新上下文、
只读**的审查子代理分别审「桥 + 测试资产层」与「插件 + 生命周期 + 协议 + 文档层」
（报告存 `/tmp/full-review-{bridge,plugin}.md`，不在仓库）。两侧均「有条件通过，无 blocker，
7 个 major」。主代理逐条核实后确认，仅一条插件侧断言为误报（见下）。

**桥侧（`dsh-bridge/`）修复**：
1. **pending 键撞 callId**：父子共享 owner 命名空间后，`FileSnapshots.pending` 仍用
   `owner:callId`；同 callId 的两次 capture 后一次覆盖前一次，一方编辑静默不进 journal。
   改为 pending 键 =「执行会话 id + callId」（`pendingKeyOf`），journal/objects 仍归 owner。
2. **恢复取了 commit 顺序**：journal 行按 commit 追加，父子并行编辑同一路径时可能反序；
   `planRestore` 取「文件里第一行」会恢复成子代理的中间态。每行新增进程内单调 `captureSeq`，
   恢复按它取最早捕获；无该字段的旧行按旧文件序（它们本来就比新行早）。
3. **部分恢复失败仍 prune/GC**：失败路径的撤回前备份与 journal 行被删，不可重试；插件还把
   rescue（当前内容）说成恢复材料。现在有任一失败就跳过 prune/trim/GC，回执 + stderr +
   插件提示共同说明「备份保留、可重试；rescue 是被替换的当前内容」。
4. **GC 与未提交 capture 竞态**：capture 先写 objects、后（post-execute）才 commit journal；
   撤回期间的 GC 会把在跑子代理刚写的对象当未引用删掉，journal 随后引用缺失对象、恢复必失败。
   GC 现在排除 pending 里的 backup，并保留 5 分钟内新对象（`GC_GRACE_MS`）。
5. **flush 失败被吞**：`sessions.flush` 失败只写 stderr 仍返回成功；reload 读旧日志会把被撤
   内容复活，文件却已回滚。现在 flush 失败（或 profile 无 session store）直接抛错，且不取消
   子代理、不动文件。
6. **restore 信任 journal**：绝对路径/哈希不校验、跟随符号链接，`backup` 可 `..` 穿越
   objects。`readJournal` 只收绝对路径与 64 位十六进制哈希；`restore` 用 `lstat`，符号链接/
   目录/socket 一律跳过；新增 harness 用恶意 journal + symlink 验证。
7. **trim 静默丢可达锚点**：原「只留最新 100 锚点」在 >100 锚点会话里，先撤较新目标后再撤
   更早目标会漏恢复。trim 改为「删掉最早可撤回人类消息之前的锚点（未来撤回永远选不到）」，
   1000 锚点仅作硬上限且超限记 stderr 警告；bridge 用 `minRewindableAnchor(session)` 计算底线。
8. **取消策略可测**：把「哪些 child 被 interrupt」抽成 `delegated-cancel.js` 纯函数
   （interrupt 注入），补 harness：child 集合/顺序、一次拒绝不中断其余、未知锚不猜、目标之后
   不调用；桥在 interrupt 后最多等 3s（`waitForChildren`）再恢复文件。
9. **fork 形状误报**：审查称「DSH fork child 实际带 `origin:'subagent'`，会被归并」；核对本机
   DSH `SessionStore.fork`（`dsh-session/lib/index.js:2015-2021`）只写
   `{cwd, parentSession, isSeeded}`，无 origin/depth，现有 fork fixture 正确。

**插件侧（`paseo-plugin/`）修复**：
1. **重放窗口丢子会话事件**：`replaySubagents()` 先 await 每个 child 的 history 再打开；期间
   到达的 `turn/end` 被当未知 child 丢弃，adopted 子代理永久 running。现在 listing 后先把
   这些 child 的实时帧缓冲（`#replayPending`），重放后立刻派发；缓冲里已有 `turn/end` 时
   重放不再先发 canceled（`terminalBuffered`）。
2. **adopted 语义过宽**：进程级布尔把「从未开始 turn」的 child 也当活，只有「历史停在 turn
   中途」才是接管进程的活证据。现在 `live` 只在 `turnOpen` 时放行，`!sawTurn` 仍 canceled；
   补 adopted + 无 turn 用例。
3. **撤回 prompt 门两个洞**：刷新期间重复撤回的失败路径会删掉第一次的门；`session.close`
   就删门，close→reopen 间隙的 prompt 变成 `runtime_failed`。现在重复撤回直接
   `request.failed` 且不碰门；门保持到新会话 `session.ready`（`#open` 末尾释放），窗口内
   prompt 回可读的「正在回退，请稍候」。
4. **open 部分失败泄漏**：`configure({thinkingOption})` 在清理 try 之外，抛错会留下
   `#sessions`/`#agentIds`/dsh 进程。post-open 初始化全部并入同一 try，失败统一
   delete + `close({park:false})`（并由 tsc/假桥验证）。
5. **history `available:false` 当空历史**：改为跳过该 child、发
   `session.notice`（「子代理历史读取失败」），不再冷启动按 canceled / adopted 按 running
   去猜一个不可读的日志。
6. **文档修正**：第 61 条把 `deleteParent` 写成「重开前」，实际在重开后的 `resumeSession`
   路径（`@getpaseo/server` `agent-manager.js:867-885`）；REWIND 的 fail-open 措辞改为
   「该子代理编辑不记录」、adopted 只对 turnOpen、补 flush/trim/GC/rescue/门/等待边界。

**验收（2026-10-19，本机）**：`file-snapshot` 49/49（新增 capture 顺序、pending 键、
恶意 journal/symlink、trim 语义、GC pending/宽限）、`rewind-merge` 49/49（新增取消策略 4 条、
删掉 1 条自证断言）、`subagent-check` 68/68（新增 adopted 无 turn、history 不可读、重放窗口
竞态各 1 条）、`plugin-check` 32/32、`parked` 27/27、`revert` 98、`surface` 18、
`revert-shape` 10、`replay-fidelity` 4/4×3 份真实日志、`tool-call` 331/331、
`tsc --noEmit` 干净、内嵌桥重新生成后字节一致。真机（重新部署 profile 桥后）：
`rewind-merge-e2e` 13/13（父+子写 → both 撤回 → 两文件删除、根 journal 两行、子会话无
journal；stderr 出现 `interrupted 1 delegated agent(s)`）、`rewind-e2e` 12/12
（撤回、文件删除、surface 1 条人类消息、无 command/run、模型知道 ALPHA 不知道 BETA）。

**教训**：**并发与失败路径才是撤回的数据丢失面**——正常路径的离线断言早已全绿，丢文件的是
「谁先 commit」「GC 和写对象谁先跑」「恢复失败后还 prune」「flush 失败仍报成功」这些次序；
另外**取消是 fire-and-return，恢复不能假设它已生效**，必须等一个有界窗口并把超时说出来。

### 63. iOS 上传 zip 报 `[System Error] unsupported prompt content type "uploaded_file"`

**症状**：把任意非图片文件拖进 Paseo 输入框发送，回合失败（iOS 上传 zip 直接报 `[System Error]`，
见下）；之后再发消息报 `Provider session … is stale after its plugin reloaded`，重试变成
`has no pending run`。每次重试都会新开一个 `dsh` 进程，会话却立刻又被判死——看着像"会话挂了"，
其实是第一次失败把会话标成了 terminal。桌面端与手机端一样：都走同一个 `uploaded_file` 内容块。

**背景**：Paseo 0.12 手机端把附件（zip 等）以 `uploaded_file` 内容块下发：文件已由 daemon 落盘到
`~/.paseo/uploads/<id>/<fileName>`，块里带 `fileName/mimeType/size/path`（绝对路径）。
插件 `paseo-plugin/server/session.ts` 的 `toDshContent` 只认 `text`/`image`，其余一律抛
`unsupported prompt content type "<type>"`，于是整个提问失败，报 `[System Error]`——文件其实好好的，
只是桥不认这个块。

**根因不是"DSH 不支持附件"**：Paseo 自己的 provider（Claude、Codex、OpenCode、Pi）收到这些块时都
`renderPromptAttachmentAsText()` 渲染成**文本**再交给底层 agent，官方从不复制文件、只给绝对路径
（`@getpaseo/server@0.12.0` `dist/server/server/agent/prompt-attachments.js:30-110`；Claude 侧
`providers/claude/agent.js:2922`、Codex 侧 `providers/codex-app-server-agent.js:2437`）。

**为什么会升级成会话级失败**：修复前 `toDshContent` 的抛出发生在 `try` **外面**。异常一路冒到
`provider.send()` 的兜底 catch，被当成 `session.runtime_failed` 上报；Paseo 收到它就把这个
provider 会话标记为 terminal。空闲会话再发消息只能"从 persistence 重开"，于是出现一串新
session id 和连续的 stale——一次附件格式不认，代价是整段对话报废。

**修复**（`paseo-plugin/server/session.ts`）：`toDshContent` 改为 text/image 原样、其余交给逐字移植的
`renderPromptAttachmentAsText`：
- `uploaded_file` → `Uploaded file: <fileName>` / `Path: <path>` / `MIME: <mimeType>` / `Size: <n> bytes`（四行，字段顺序照抄）
- `review` → `Paseo review attachment (<mode>)` + `CWD:`/`Base:` + 每条 comment 的 hunk 与 diff 行
  （目标行前缀 `> `、其余两空格；行号 `padStart(2)`，缺行号渲染 `-`；add/remove/context → `+`/`-`/空格）
- `forge_change_request`/legacy `github_pr` → `<显示名> <PR|MR> <前缀#|!><n>: <title>` + url + Project/Base/Head/body
- `forge_issue`/legacy `github_issue` → `<显示名> Issue <前缀><n>: <title>` + url + Project/body
- 显示名/缩写/编号前缀取自 `@getpaseo/protocol/forge-manifest`（github/gitlab/gitea/forgejo/codeberg，
  未知 forge 走 neutral）；表是**照抄的数据**，@getpaseo/server 不是插件运行时依赖。
- `text` 块 / 文本附件块 / `image` 块行为逐字不变；**真正未知的类型仍抛错**（带 wire type），不静默丢。

同时把内容块转换包进 `try`（`session.ts` 的 `DshSession.prompt`）：翻译失败只发一条
`session.prompt_result{type:"failed"}`（`emitPromptFailed`）就返回，不再向上抛；`process.prompt`
本身也包在自己的 `try` 里，失败同样降为 prompt 级。这样即使遇到真正未知的块，失败范围也止于
这一条消息，不会升级成会话级错误。

**验证**：新增 `harness/uploaded-file-check.cjs`（17/17，编译到仓库内 `.dbg-attach`，
详见文件头运行步骤）；11 个 fixture 与官方 `renderPromptAttachmentAsText` 的输出**逐字节比对一致**
（含无 forge 的 neutral 怪癖 `undefined PR #3: …`，有意保留上游行为）；两条变异验证
（删 `" bytes"` → 3 条 FAIL；未知类型改静默返回 → 2 条 FAIL，还原后 17/17）。
`harness/subagent-check.cjs` 里「无 DSH 对应物的块必须失败」的 fixture 随之从 `uploaded_file`
改成真正未知的 `mystery_attachment`（68/68），否则它会断言这次已支持的块仍应失败。
真机 plugin-check 32/32。

**教训**：**「协议比我认识的宽」时先看上游适配器怎么翻译，而不是抛错**——抛错看起来"响亮"，
其实用户看到的是整个提问不可用；同时**对齐要连边角一起照抄**（neutral 兜底、diff 行前缀、字段顺序），
否则"差不多"的格式会在下一次上游改动时静默漂移。另一条更重的教训：**单条 prompt 的校验错误
绝不能用会话级错误上报**——`session.runtime_failed` 会让 Paseo 永久放弃这个会话，代价和「这条
消息发不出去」完全不对等。

### 64. `agent_message` 行在真机退回原文：0.12 App 的插件边界重建 item 时丢了 `agentMessage`

**症状**：0.12 适配给 `agent_message` 行加了语义渲染（事件 + 发送者 + 正文），离线喂
daemon 投影形状的 fixture 是语义行，**真机上那一行仍是 `agent_message` 加原文**。不是 bundle
缓存：同一份代码、同一份 fixture，差别只在"字段到没到插件手里"。

**根因（在宿主，不在本仓库）**：daemon 的投影**带**字段——`projectAgentMessage` 产出
`tool_call{name:"agent_message", agentMessage:{event,sender,text}, detail:{type:"plain_text",…}}`
（`@getpaseo/server@0.12.0` `dist/server/server/agent/agent-messages/index.js:127-155`）。但 App 在把
timeline entry 交给插件 transformer 之前**重建 item**，只挑选
`callId/name/status/error/detail/metadata`：
`const{callId:s,name:n,status:o,error:c,detail:u,metadata:l}=t; p=Object.assign({type:"tool_call",callId:s,name:n,detail:u},l?{metadata:l}:{})`
——**没有 `agentMessage`**；随后 `function c(t,n,c)` 调 `n({item:s(u),phase:I,sourceId:t.id})`
（0.12.0 web UI bundle `.../server/dist/server/web-ui/_expo/static/js/web/index-07fb71ae403dd83a2c7484a3338718f8.js`，
模块 **4778**：`projectPluginTimelineItems`；重建函数是同一模块里的 `function n(t)`）。于是插件的
transformer 永远看不到 `agentMessage`，只能落到 `plain_text` 分支，行头读成 wire name。

**为什么"交还宿主"是正确兜底**：同一 bundle 的 `transformTimelineItem`（模块 **4837**）对 `undefined`
的处理是 `if(void 0===f)continue; return n(f).items.map(...)`，调用方 `return void 0===f?[t]:…`
——**插件返回 `undefined` 即"保留源 item"**。源 item（重建之前那份）里 `agentMessage` 还在，
Paseo 自己的行用官方 `buildAgentMessageDisplay` 正常渲染（事件标签 + 发送者）。所以最小修法不是
去解析 `detail.text`（仓库规则：字段的载体由协议定义），而是**把这一行还给宿主**。

**修法**（`paseo-plugin/index.client.tsx`）：tool_call transformer 在映射前加一个分支——
`item.name === "agent_message" && item.agentMessage === undefined` → `return undefined`；带
`agentMessage` 时照旧走语义渲染（上游修好后自动受益，插件无需再改）。分支注释写明原因与回退条件。

**验证（本机 Node 22.23.1，2026-10-20）**：`cd paseo-plugin && npx tsc --noEmit` 干净；
`harness/agent-message-check.cjs` **111/111**（新增 8 条：guard 存在、位于 `toolCallData` 之前、
条件在「无字段 / 字段为 undefined / 带字段 / 别的 tool_call」四种形状下分别命中或不命中、
且不解析 `detail.text`/`plain_text`；该 `.tsx` 不能离线 require，故为源码级断言）；
`harness/tool-call-check.cjs` **335/335**。变异验证两轮：删掉 guard → `FAIL the missing-agentMessage
guard exists`（105 passed, 1 failed）；把条件改成无条件 skip → 同样 FAIL（105/1）；两次还原后均 111/0。

**何时可回退**：上游把 `agentMessage` 一并传给插件（或 timeline 契约改成整条透传）之后，删掉这个分支即可。
判据：真机 `agent_message` 行走**我们**的语义行（中文事件标签 + 发送者），而不是 Paseo 官方的英文标签。
在此之前，该行显示官方英文标签，是**有意的降级**，不是缺陷。

**教训**：**「离线 fixture 全绿」证明不了真机——宿主插件边界会重建 item**。凡"接管/替换宿主 timeline 行"
的插件，都要按「协议字段可能在入口被筛掉」设计：先确认字段真的到了插件（打一条日志或看宿主 bundle 的
重建函数），再决定兜底；兜底应**交还宿主原生渲染**，而不是从旁路载荷（`detail.text`）里把内容猜回来——
那只是把一次静默降级换成另一次。

---

### 65. 取消归档后每条消息都 `blocked`：归档集只写进了磁盘，没写进那个还活着的进程

**症状**（2026-10-22 真机）：在 App 里归档一个会话，再点「取消归档」，之后给它发消息，回合
**约 160ms 就失败**，界面提示 `the turn ended with blocked`。看着像模型或上下文问题，其实
连模型请求都没发出去。

**取证链**（每一环都有据，纯读码推断不算）：

1. `~/.paseo/daemon.log`：`handleStreamEvent: turn_failed`，`error: "the turn ended with blocked"`。
2. 会话日志（多帧 zstd，`zstd -dc`）末尾只有三帧：`turn/start {turn:25}` →
   `agent/inbox/spliced {removedCount:1}` → `turn/end {reason:{kind:"blocked"}}`，
   **没有 `step/start`**——说明根本没发起模型请求。
3. DSH 里 `blocked` 只有一个来源：`preStep` 返回 `{kind:"reject"}`（`@deepseek-ai/dsh-agent-loop/lib/index.js:959-961`）。
   注册 pre-step 且会 reject 的只有两处：**archived-session-gate**（`dsh-api-session-controller/lib/types/archived-session-gate.js:20-24`）
   与 goal 轮次驱动。该会话日志里没有任何 goal 事件，goal 一路排除。
4. 归档门禁读的是**进程内存**：`ctx.workspaceRegistry.archivedSessionIds`（同一文件第 36 行）。
   它没有任何跨进程失效机制——谁执行了归档调用，谁的这份数组才变。
5. 时序（对得上到毫秒）：处理这条消息的 dsh 进程启动于 `06:08:17`（`/tmp/dsh-paseo-mcp-*/` 创建时间），
   而 `~/.dsh/storages/workspace.json` 的写入时间是 `06:08:21.893`；插件日志同一秒是
   `parked:park`(.891) → 落盘(.893) → `parked:take`(.910)。**进程比取消归档落盘早约 5 秒**，
   它启动时读到的归档集里还有这条会话，之后没人告诉它"已经取消了"。

**根因**（在插件侧，不在 Paseo）：Paseo 归档/取消归档前会**先关掉该会话**，于是请求到达时
`#sessions` 里没有持有它的打开会话，旧代码就退回一次性 probe 进程去改——**只改了磁盘**。
紧接着 App 重开，插件从停放池**取回原来那个进程**（`parked:take`），它的内存归档集还是旧的，
门禁于是否掉这个会话的每一个回合。`#setArchived()` 的注释当时只写了"记录落盘"和"停活由持有进程做"，
漏了第三种后果：**读这份记录的也是进程内存**。

**修法**（第一版改错了，独立复核把它拦下来）：

- `ParkedSessions.discard(dshSessionId, reason)`：把停放进程移出池并 kill、记入 dying 名单——
  于是下一次 open 的 `quiesce()` 会等它释放会话日志的写锁，不会撞上 "already owned by an
  active write handle"。miss 不是错误（未停放时是 no-op）。
- `#setArchived()` 的候选顺序**保持不变**（已打开且持有该 id 的会话 → 其他已打开会话 → 一次性
  probe），但**任何非持有者的成功承载之后，都要把该会话的停放进程 `discard` 掉**：它就是重开
  时会收养的那个进程，门禁读的是它的内存，留着它就会继续拒绝这个会话的每一个回合。

**为什么不是"让停放进程自己承载"**（第一版的做法，已废弃）：`registry.archiveSession` 会把
**整份** `archivedSessionIds` 写回磁盘，而停放进程手里的那份是它**启动时**读到的快照——跨进程
没有任何失效机制（storage 层无 `fs.watch`，`dsh-storage-json` 明确"内存权威、只在 open 时读一次"）。
于是"归档 A 之后再由 B 的停放进程归档 B"会把 A 的归档从盘上抹掉，而且**事后补一次 probe 也救不
回来**（probe 读到的已经是被覆盖的盘）。独立复核用两个 storage 实例做了机制级实证。代价是这种
情况下重开会冷启动一次（1.5–2.7s），但归档/取消归档是低频动作，宁可慢一次也不丢归档状态。

**验证**：`harness/subagent-check.cjs` **78/78**（新增 5 条：停放进程有自己的 pid、停放期间
unarchive 有回执、**停放进程绝不承载这次写入**、**陈旧停放进程确实被作废**（直接抓插件自己的
`parked:discard <id>` 日志行，避免负向断言空过）、**重开冷启动而不是收养那个陈旧进程**）；
`harness/parked-sessions-check.cjs` **32/32**（discard 语义 + discard 后 quiesce 会等，
**该脚本已删**：discard 与整个停放池随 reload 旁路移除，见本条开头的历史记录；`ParkedSessions`
类本身后来也在 bf093a7 删除，本条描述的是当时的状态）；
`harness/steer-check.cjs` **25/25**、`harness/bridge-assets-check.mjs` **2/2**、`tsc --noEmit` 干净。
假桥的 `DSH_FAKE_LOG` 每行现在带 `pid`（区分"哪个进程服务的请求"是这条回归的关键）。
**变异验证**：把 `discard` 换成空函数 → **76/78**，红的正是上面第 4、5 条（`(no parked: line)`、
`pids 719155 vs dropped owner 719155`）；还原后 78/78。另：第一版测试把 unarchive 发在
**第二条连接**上，因此永远走不到停放池——那是脚手架形状问题（假桥脚本每个 connection 一个
provider 实例），真实 daemon 是**每个 provider id 一个连接**（`PluginAgentClient` 缓存
`ProviderRuntime` 的单一 connection）。

**独立复核（两轮，只读、产物在 /tmp）**：第一轮拦下了"让停放进程自己承载"的第一版修法
（会用陈旧快照覆盖其他会话的归档，机制级实证），并确认根因链每一环与 `discard`/`quiesce`
的写锁时序；第二轮确认 clobber 已消除、剩余陈旧写者与改前同集合、`#dying` 64 条挤出与
"承载期间被重开抢先"两条窄缝属既有残余（后者在生产上被 Paseo 的
`unarchiveSnapshotUnlocked` 先 await 回执再重开闭合）。

**遗留（本次未修，与既有代码同源）**：`#setArchived()` 的"持有者优先"路径同样会让一个**长期
运行的打开会话**用它的内存快照写回整份归档集，多会话交替归档时同样可能覆盖。要根治得让
"写归档集"只由**读盘最新**的进程承担（或桥侧先与磁盘对齐），那会动到"停活在持有进程里做"的
既有语义，留待单独评估。

**真机注意**：daemon 的 `PluginAgentClient` 每个 provider id 只缓存**一个**连接
（`@getpaseo/server/dist/server/server/agent/plugin-provider.js:225-245`），所以每个 agent 的
归档请求都会到达停放它的那个进程——这条修复依赖这个事实；假桥脚本里"每个 connection 一个
provider 实例"是测试脚手架的形状，不是 daemon 的形状。

---

## 第十五轮：MCP gateway 的传输面

### 66. Server Browser 的 25 个工具全量进每一轮请求：gateway 只认 HTTP，stdio 只能原生挂载

**症状**：无。没有报错，没有失败，浏览器工具该用的时候都在——只是**每一轮请求都带着
20072 字节的工具声明**。这是"静默降级"的近亲：静默降级是"能力悄悄消失"，这个是"能力
齐全、成本悄悄常驻"。两者都不报警，都只能靠算账发现。

**事实**：Server Browser 插件把它的浏览器能力以 **stdio** MCP server（`server_browser`）
注入，bridge 是个 `mcp-bridge.mjs` 子进程，**25 个工具、schema 合计 20072 字节**
（2026-10-24 实测）。而 gateway 只实现了 Streamable-HTTP 客户端（`mcp-http.js`），
`mcpEntries()` 遇到 `type:"stdio"` 一律挂原生 `@deepseek-ai/dsh-mcp-client`——于是这
25 个 schema 进**每一次**请求的 header，和 Paseo 自己那 61 个工具当年一模一样的问题，
只是换了个 server 名字。而一个会话里真正会调浏览器工具的次数，通常是个位数。

**根因不是"忘了优化"，是传输面缺一半**：gateway 的三件套（`mcp_list_tools` /
`mcp_tool_schema` / `mcp_call_tool`）只依赖 client 的三个方法，本来就与传输无关；缺的是
一个 stdio 客户端。补上它之后，同一个 gateway 行同时容纳两种传输。

**修法**：

- `dsh-bridge/lib/mcp-stdio.js`：手写的最小 stdio JSON-RPC 客户端，与 `mcp-http.js` 对称。
  **不引 `@modelcontextprotocol/client`**——桥整个被打成 base64 嵌进
  `server/bridge-assets.ts` 随插件分发，装不了包；而且 gateway 只需要
  `ensureInitialized` / `listTools` / `callTool` 三个方法。协议要点都是踩过的：一行一个
  JSON-RPC 消息、**stdout 的非 JSON 行必须忽略而不是抛错**（Playwright MCP 会往 stdout
  打日志）、子进程退出时所有 pending 必须 reject 而不是悬挂、超时逐请求计时。
- `dsh-bridge/lib/mcp-gateway.js`：`servers` 每项从 `{url, headers}` 放宽成联合
  （HTTP 或 `{command, args, env, cwd}`），`clientFor()` 按字段选客户端。三个元工具一行没改。
- `paseo-plugin/server/dsh-process.ts`：加白名单 `GATEWAY_STDIO_SERVERS`，当前只含
  `server_browser`。**白名单不是优化开关，是正确性要求**，理由见下面教训。

**为什么不是"所有 stdio 都走 gateway"**：用户自己配的 stdio MCP（`github` 这类）需要
**完整 schema 直接可见**才可用——模型得先看到工具名和参数才能决定用哪个。被代理之后，
每次调用前要先 `mcp_list_tools` 查一遍、再 `mcp_tool_schema` 查一遍，三轮换一轮，这
不是省钱，是把"能直接用"退化成"要先摸索"。所以只有**工具多、调用少、能力窄**的 server
（浏览器：25 个工具，一个会话点几次）值得代理；通用工具集不在此列。

**验证**：`harness/mcp-stdio-check.mjs`（新增，纯离线，假 server 驱动：握手顺序、
`tools/list` 缓存与 `refresh`、`tools/call` 参数、JSON-RPC error 变 reject、stdout 混入
非 JSON 行、超时、子进程退出不悬挂、`dispose`）；`harness/mcp-injection-check.cjs` 补了
白名单断言（白名单 stdio 进 gateway 的 `config.servers` 且不产生原生条目、非白名单 stdio
仍原生、三者混装时条目数与归属）。**改了 `dsh-bridge/` 之后照旧先跑
`harness/bridge-assets-check.mjs`**——内嵌桥不同步的话，上面两条都会在旧桥"假绿"。

**教训**：**「工具全量注入」的成本只会在账单和上下文占用里出现，不会在日志里出现。**
判断一个 MCP server 该不该代理，看的是三个比值而不是传输类型：工具数 / 每会话调用次数、
schema 字节数 / 它省下的探索轮数。另一个教训是**能力面要按"最小可用"设计**——手写 80 行
stdio 客户端换掉一个 20 KB 的常驻成本，比重写整个 MCP 层划算得多；反过来说，任何"这个
传输我们还不支持"的分支都该在注释里写清代价，否则下一个人只会看到"它能用"。

### 22. 上下文用量一直是"暂无上下文数据"

**症状**：Paseo 输入框旁的上下文环永远空着，`session.usage` 只有 `inputTokens` /
`cachedInputTokens` / `outputTokens`，没有 `contextWindowUsedTokens` 与
`contextWindowMaxTokens`。

**根因**：Paseo 用这两个字段画上下文条，而插件只转发了 DSH `assistant/message` 里的计费
用量。DSH 的"当前上下文占用"不在消息里，它由 `tokenMeter` 在需要时**重放会话日志**算出，
窗口容量要从 `llm.resolveModelInfo()` 取；两者都没人调。

**修法**：bridge 新增 `paseo/usage`，用 `sessionProjections` 的 `contextPressure`（有采样时）
或 `tokenMeter.measure()`（没有采样时）取占用，用当前路由的 `resolveModelInfo()` 取容量；
`session.usage` 改成**合并发布**（Paseo 每次整体替换 usage，分开发会把另一半擦掉）。在会话
打开/恢复、回合结束、切模型、压缩后刷新；同一时刻只允许最新一次查询落地。

> **注意**：`contextPressure` 在 DSH 0.2.1 里没有 `projectedTokens` 字段（只有
> `pressureTokens`/`surfaceTokens`），代码对两者都做了兜底。恢复会话时 `paseo/usage` 必须
> `getOrCreateSession`，否则 agent 还没建出来，占用永远是空的。

### 23. `paseo plugin add npm:paseo-dsh` 在 Paseo 0.11 及更早装不上

**症状**：安装直接失败：
```
Could not resolve type dependency "@getpaseo/protocol/agent-types"
imported by .../paseo-dsh/server/session.ts
```

**根因**：插件里有一句 `import type { JsonValue } from "@getpaseo/protocol/agent-types"`。
`@getpaseo/protocol` 只是 optional peer，永远不会被装进插件目录；而 Paseo **0.12.0 之前**的
插件编译器会解析所有 type-only import，解析不到就报错。0.12.0 才加了"跳过
`@getpaseo/protocol/` 类型导入"的豁免，所以 0.12+ 一直正常，0.9–0.11 全坏。

**修法**：`JsonValue` 是结构性类型，改成插件内本地声明（`server/json-value.ts`），并删掉这个
peer/dev 依赖。这样 `requirements.paseo: ">=0.9.2"` 才名副其实。

> **教训**：声明的最低兼容版本必须真的装得上。类型导入"反正会被擦除"的直觉只在编译器眼里
> 成立，安装器会把它当成需要解析的依赖。

### 24. 「逐字显示」第一版是事后回放，不是真流式

**症状**：回答看起来在逐字出现，但第一个字要等整段生成完才出现；长回答更像一段"快进动画"。

**根因**：第一版订阅的是 DSH 的 `data.stream`——它在一步结束时才随完整 `assistant/message`
一起到达，是"每个分片什么时候出现"的时间表。等整段到齐再按 `dt` 定时空放，UI 机制和真流式
一样（同一个 timeline id 连续更新），但帧是补出来的。

**修法**：改订阅 `agent/assistant-stream` 的瞬时帧（`start` / `text-delta` /
`reasoning-delta` / `end`）：bridge 原样转发，插件按 40ms 合并累积文本，用
`assistant:${turn}:${step}` / `reasoning:${turn}:${step}` 这两个最终 id 发快照；step 结束时
的持久消息作为权威快照原地覆盖。打断、退出、新回合时先 flush 或丢弃缓冲。推理帧也要一起
转发，否则思考行会在回答之后才出现，顺序颠倒。

> **教训**：**"看起来在流"不等于"边生成边到"**。判断标准只有一个：第一个字出现的时刻，
> 是不是模型吐出第一个字的时刻。

### 25. 不要在插件时间线行上猜宿主的间距

**症状**：统计行在原生皮肤下离页脚很远，在第三方主题下又贴得太近；改成自动测量后，收缩一次位置就变，
展开时还会盖住页脚。

**根因**：插件只能改自己 item 的外边距，而 Paseo 的回合页脚挂在消息内部还是作为兄弟节点、在统计行上方
还是下方，会随主题和回合状态变化。测量结果里又包含自己刚刚施加的位移，形成自激，越量越偏。

**结论**：不做自动贴靠。插件只负责内容，位置交还给宿主和主题；需要间距时由主题自己调。

---

## 已知限制（未修，有意为之）

| 项 | 说明 |
|----|------|
| `assistant/attempt` 被丢弃 | 该事件承载失败/重试/取消的尝试，所以**重试的持久记录在界面上不可见**。但流式上线后，一次"已经流出一部分才失败重试"的 attempt，其已发出的前缀会留在时间线上（Paseo 时间线 append-only，无法撤回，见第 25 条）。`AssistantStreamRecord` 没有错误变体，无法可靠区分"失败重试"和"用户主动取消"，所以持久记录仍不加，乱加会在每次取消时刷噪音。 |
| 时间线映射的 durable 事件 | `TimelineBuilder.consume()` 映射 9 种 durable 事件：`assistant/message`、`tool/call`、`tool/result`、`command/run`、`command/done`、`compaction/start` / `compaction/summary` / `compaction/end`、`turn/end`；`activity-timeline` 另消费 `goal/change` 与 `tool-workflow/*` 的 4 个事件（合计 5 种）；流式另走桥自有的瞬时类型 `paseo/assistant-delta`，不进会话日志。其余事件多为有意丢弃：`developer/message`、`system/message` 是系统提示，`request/header`、`request/context` 是内部记账。 |
| 可续接子代理二次运行的状态不回到 running | Paseo 0.11.2 的 provider 子通道忽略子会话的 `session.turn started`、`session.usage`、`session.permission`。子卡首次打开即为 running，终态（completed/failed）仍会更新，但再次运行的 started 不会恢复运行中状态。需 Paseo 核心补丁，本仓库不改全局包。 |
| 子代理审批不在 Paseo 出现 | 同上：子会话的 permission 事件被宿主忽略。桥只把根会话的问题转发给 Paseo，子会话问题保留 DSH 自身的子代理审批语义，避免挂起或误归属父会话。 |
| 子代理运行中状态/用量/审批需 Paseo 核心补丁 | 精确方案：`@getpaseo/server` 的 `agent/plugin-provider.js` `acceptChildEvent`（本机 0.11.2 行 1217-1248）需额外消费子 `session.turn started`（恢复 running）、`session.usage`（子用量）、`session.permission`（子审批卡），并把子 permission 经会话 id 路由到子代理视图。本仓库不改全局包；插件侧已按正确子身份发出这些事件，补丁落地即生效。 |
| provider 子代理（DSH 原生 child）的「归档」只写 App 内存，重启必复活 | 实测：App 的 `createArchiveFinishedSubagents` 把行分两类 —— `kind:"paseo"` 走 `archiveAgent`（→ provider 原生归档，落到 DSH registry），`kind:"provider"` 走 `useProviderSubagentStore.hideFromTrack`，**只写客户端内存 `Set`，不发任何请求、不持久化**（`hideFromTrack` 的实现就是 `new Set(t.hiddenFromTrack)`，还只藏非 running 的）；provider 行在 `SubagentsTrack` 里**连归档按钮都不渲染**（`"paseo"===kind ? <RowActions onArchivePress/> : null`），归档资格判定 `Boolean(t && !t.archivedAt && parentAgentId===n && (idle|error))` 也带 `archivedAt` —— 那是 Paseo agent 才有的字段。宿主 server 同样接不住：`plugin-provider.js:564` 把 `restoration:"parent"`（provider 子会话）的 persistence handle 丢成 `null`，`agent-manager.js:3773` 的 `syncNativeArchiveState` 于是 `if (!persistence) return` 静默跳过（catch 也只 `best-effort` warn），`provider-subagents/store.js` 的 descriptor 里根本没有 persistence/archived 字段。**证据（本机 0.11.2 bundle + daemon 日志 + registry 文件）**：23:29 归档 3 个 Paseo agent 时 `archive_agent_request` 有 3 次、registry mtime=23:29:52、3 个 DSH id 都在 `archivedSessionIds` 里；而 00:00–00:35 用户归档子代理期间 **0 次 `archive_agent_request`**、registry 未被写、插件日志无输出；00:12/00:17 App 重启后各有 13/12 次 `agent.provider_subagents.list.request` 把它们全拉回来。**本仓库侧已就绪**（真 profile：对真子代理发 `paseo/archive` → registry 94→95、`paseo/subagents` 该行 `archived:true`、`replaySubagents()` 跳过、unarchive 复原，5/5；假桥：插件把 child handle 解析成 **child 自己的** DSH id，4/4）。**需 Paseo 核心补丁**：① App 的 provider 分支改发服务端归档、失败要在 UI 提示；② `plugin-provider.js:564` 为 `restoration:"parent"` 保留 persistence（插件 `DshChildSession.open()` 已经带了 `{version:1,data:{sessionId:<nativeId>}}`）；③ `syncNativeArchiveState` 不再静默跳过、失败冒泡；④ `provider-subagents/store.js` 增加 archived/persistence。最小改法：App 发一条新请求，server 用 childId 构造 `{version:1,data:{sessionId:<childId>}}` 调 `runtime.archive` —— 插件已能解析。 |
| 子代理列表固定"旧→新"，要滚到底才看得到最新的 | 顺序由**宿主 App** 决定，不是在插件侧：宿主按自己盖的 `createdAt` **升序**排（最旧在上）。服务端 `@getpaseo/server/dist/server/server/agent/provider-subagents/store.js` 的 `list()` 是 `.sort((l, r) => l.createdAt.localeCompare(r.createdAt))`，`createdAt` 只在首次 upsert 时写入（`apply()`：`previous?.createdAt ?? timestamp`）；而**决定性的那一遍在 App 里** —— web bundle 模块 4997 有三处 `sort((e,t) => e.createdAt.getTime() - t.createdAt.getTime())`（`useSubagentsForParent` / `selectProviderSubagentsForParent` / `selectSubagentsForParent`），客户端不理会服务端返回顺序、自己从 Map 取出重排，所以**只改服务端 `list()` 界面上不会有任何变化**。渲染器（模块 5004 `SubagentsTrack`）是 `c.map(t)` 直接铺，没有 `column-reverse`。公开插件契约 `ProviderEvent.session.opened` **没有时间戳字段**，宿主是在 `attachChild()` 收到 upsert 那刻自己盖的章，所以插件既改不了方向也改不了时间；方向是升序，真正最新的必然在最后，唯一能挪到顶上的办法是**伪造 `createdAt`**（不做）。顺序之所以"每次加载都一样"是确定性的：`descriptors` 是**纯内存 Map**（`constructor(){ this.descriptors = new Map() }`，不持久化），daemon 重启后重新盖章的时刻顺序 = 插件播报顺序 = DSH 的创建顺序，所以重盖出来仍按创建顺序递增；同毫秒并列时由 `Array.sort` 的稳定性（ES2019）兜底。**需 Paseo 核心补丁**：把 App 侧那个 selector 的排序反向（最小改法是在 `useSubagentsForParent` 的 `useMemo` 末尾 `reverse()`，一处覆盖两类行与嵌套分支；别只改渲染器，否则面板的 segments/「已完成 N 个」统计会与行序不一致）。实测 0.11.2：某父会话返回 55 条，`createdAt` 严格升序，最新的（就是那次调查本身）在最后一条。 |

---

## 第十六轮：撤回为什么慢——按层实测，以及为什么插件侧救不了

**症状**：撤回（rewind）一次要等 6~7 秒才响应，且是**远程连接**（TLS 过公网）时才有明显体感。
期间子代理面板会闪一下"运行中"再恢复。

**结论**：慢的主因是**公网传输**，不是服务端计算。服务端只花 1.65 秒，剩下的全在传数据。
而数据量来自 Paseo 宿主的一个设计：撤回时把**所有**子代理的完整历史重推一遍。

### 先分层实测，再谈方案

| 层 | 实测 | 占 6~7 秒 |
|---|---|---|
| 桥读子代理日志（12 个串行） | 403 ms | ~6% |
| 插件 emit + 宿主 dispatch（3,488 帧） | 1,650 ms | ~25% |
| **公网传输（约 10 MB）** | **~4,000 ms** | **~60%** |

桥侧 403 ms 的明细：本会话 12 个子代理日志合计约 9 MB 磁盘、30 MB 解压后，串行
`process.history()` 每次一个 stdio 往返。单个最大 58 ms。**并行化最多省 340 ms，不值得。**

### 帧数与字节（真实撤回，探针实测）

在 `session.js` 的 `forwardProviderSubagentUpdate` 里临时埋点，用户真机撤回一次：

```
[probe] kind timeline = 3474
[probe] kind upsert = 14
[probe] sub <parent>:sub:25d28a8c-... = 1310
[probe] sub <parent>:sub:518ca862-... = 1106
[probe] sub <parent>:sub:74ba00a6-... = 708
[probe] sub <parent>:sub:f1f1f384-... = 364
```

**3,488 帧全部来自 4 个「已结束、未受撤回影响」的子代理。** 它们的内存数据与重放完全一致，
本可一帧不发。按 10 Mbps 上行算，10 MB ≈ 8 秒；20 Mbps ≈ 4 秒，与体感吻合。

> **教训**：`bufferedAmount.max` 是**发送缓冲峰值**，不等于实际传输量，不能直接拿它算时间；
> 要按「帧数 × 平均帧大小 ÷ 上行带宽」估，并和实测体感对齐。

### 插件侧三条路，实测全部无效

| 方案 | 实测 | 为什么无效 |
|---|---|---|
| folded（同 id 折叠） | **降 0%** | 我们的重放本来就没有重复 emit。`tool/call` 与 `tool/result` 产出的是**两次不同状态**的行（running→completed），都必须发；Paseo 侧 `TimelineProjection` 本来就按 `callId` 折过了 |
| 分帧（每 32 条 `setImmediate`） | 不减总量 | 只把 1.58 秒的事件循环阻塞切碎，体感变好，WS 字节不变 |
| 桥并行读取 | 最多省 340 ms | 桥本来就不是瓶颈 |

**`folded` 的关键取证**：`@getpaseo/protocol/dist/timeline-identity.js` 的 `timelineItemIdentity` 只对
`tool_call`（返回 `callId`）和 `plugin`（返回 `pluginId/id`）给身份，**其他类型一律返回 `null` 不参与折叠**；
`assistant_message` / `reasoning` 走的是 `mergeAssistantChunks` / `mergeReasoningChunks`，规则是
**「相邻 + seq 连续 + 同 turnId」才合并**，不是按 id 全局折叠。所以「插件侧按 id 提前折叠、末态相同」
这个推断是**错的**——对 assistant 行按 id 折会破坏相邻性判断，末态会变。

### 唯一有效的方案：宿主侧「跳过未变化的子代理」

**根因在宿主**：`agent-manager.js` 的 `forceHydrateTimelineFromLegacyProviderHistory` 无条件
`providerSubagents.deleteParent(agent.id)` 删掉所有子代理，再逐个 `apply` 重建，**每一步都 dispatch 一帧**。

改法：先算差异，只对「重放里与内存里不一致」的子代理走删+重建+播，未变化的一帧不发。
实测方向有效：**852 行 → 0 帧**（原版 860 帧）。

**但这条路最终被放弃**，原因有三：

1. **判据极难写对**。第一版用「重放 timeline 数 == 内存行数」，独立审查构造出反例并被亲复现：
   - 内存 2 行「原始回答」+ 重放 2 行「改写后内容」→ 判据通过 → **保留已撤回的旧内容**（撤回后重发同样轮数必然触发）
   - 内存 status=`running` + 重放 `completed` + timeline 0 行 → 判据通过 → **客户端永远显示 running**
2. **修复成本高**。要引入 `TimelineProjection` 在重放侧重建一遍再逐行比对（实测 1310 行投影 1.9 ms，
   成本可接受），但这段代码从「替换 11 行」变成「新增 56 行 + 逐行投影比对」，是 4 个 target 里最脆的一个。
3. **上游 [PR #6635](https://github.com/getpaseo/paseo/pull/6635)（OPEN）恰好重写这段**，合并后必然锚点失配。

**已全部回滚**（`agent-manager.js` → `0e6a493c`、`provider-subagents/store.js` → `e2babe96`、
`session.js` → `7a94370d`，逐字节核对）。

### 上游为什么没解决

5 家内置 provider（claude / codex / omp / opencode / pi）**全部是全量重推**，说明这是 Paseo 的设计惯例、
不是我们的实现错。但它们有三处节流我们当初没有：claude/omp 每 32 条 `await setImmediate()`、
pi 有 2 MB 硬预算、opencode v2 用签名比对去重。

**真正的零损失解需要上游加能力**：`ProviderInputSchema` 只有 12 类输入（无子代理历史请求），
`ProviderEventSchema` 19 类事件也无。客户端侧按需分页（`direction:"before"` / `hasOlder` / `cursor`）
**全链路已就绪**，缺的只是服务端「内存空了能否回源」这一点——`ProviderSubagentStore.fetchTimeline`
只读内存，空态直接抛 `Unknown agent`。已提 [issue #8077](https://github.com/getpaseo/paseo/issues/8077)
（那是 childRunning 的问题，不是这条；这条若要提需另开）。

### 可复用的判据

- **归因先分层，再算传输**：服务端耗时 ≠ 用户体感耗时。远程连接时，先按「帧数 × 帧大小 ÷ 上行带宽」
  估算传输时间，和实测体感对齐，再判断瓶颈在哪一层。
- **`bufferedAmount` 峰值不是传输量**，别拿它算时间。
- **「同 id 多次更新」不等于「重复可折叠」**：running→completed 是两次必要的状态更新，
  折掉会让客户端看不到过程。判断能否折叠要先读宿主的 identity 规则。
- **判据「指标相等」必须能证伪**：行数相等 ≠ 内容未变 ≠ descriptor 未变。
  任何「跳过重建」类优化，判据必须与「不跳过」的末态逐行等价，否则会静默保留旧内容。

## 第十七轮：全量审查之后——无补丁替代、锚点匹配的假象、以及共享进程的失败面

**背景**：2026-10-29 又做了一轮全量审查（6 路只读：插件多会话 / 桥 / 会话层 / MCP / 宿主补丁 /
harness），逐条裁决后开了 8 个修复包 + 1 个补救包 + 2 个文档包，落地为 12 个提交。
逐条裁决、修法改动、有意偏差与未做的真机项见 [FULL-AUDIT-20261029.md](./FULL-AUDIT-20261029.md)。
下面只记这一轮里**值得留下来当判据**的五类。

### 67. 不装宿主补丁能走多远：一条能自证、一条等上游、一条不可解

**背景**：撤回（rewind）的界面刷新一直依赖 `local-patches/` 改写已安装的 `@getpaseo/server`。
补丁能用，但它是**维护者的本机加速项**：`npm i -g` 会整树覆盖 dist、macOS 桌面版自带签名 CLI
根本改不了、而且新装的人拿不到。于是先问了一个更基本的问题：**不打补丁能不能达到同样效果。**

**先确定一件事：插件检测不了宿主打没打补丁。** 插件不在 daemon 进程里（宿主用 `fork()` 把它起成
独立的 `plugin-process`），看不到宿主内存；读磁盘文件判"改没改过"也不可靠（文件 ≠ 已加载代码，
升级、回滚、多份安装都能让它说谎）。所以三条能力只能按「插件侧有没有等价路径」分别判：

| 能力 | 插件侧等价路径 | 结论 |
|---|---|---|
| 撤回后时间线刷新 | 协议里**没有删行事件**（`timeline-identity.js` 只给 `tool_call` / `plugin` 身份；宿主 `forceHydrate` 只读只增的 history 数组）；唯一办法是重开 provider 会话，代价是换 session id、一次 loading、取消运行中的子代理 | **半可行**：canary 自证 + 用户手动 Reload |
| 子代理二次派发显示「运行中」 | 插件侧重宣告（`session.closed` + 同形 `session.opened`）在原版宿主上有效、在已修宿主上无害 | **可行，但上游已修**（#8080 合入 main、未发版）→ 补丁退役 |
| 重开会话后的回合折叠（`turnId`） | 宿主**有意**不给历史行 turnId（`agent-manager.js` 注释：provider history deliberately keeps absent IDs because it has no daemon turn identity；重放的两处 `recordTimeline` 都不传）。把历史当实时重放会打出自主回合、running/attention 等副作用 | **不可解**：等上游 #8053 / PR #8054 |

**canary：把「刷新没刷新」变成用户能看见的事实。** 撤回成功后、**回执之前**发一条通知。
打过截断补丁（或将来上游修好）的宿主会在回执里把 history 截到撤回点，那条通知随被撤行一起
消失；原版宿主会留下它，告诉用户执行 Reload agent 或重开会话。在宿主**真代码**上复现过：

| 宿主 | canary 在回执**前** | canary 在回执**后** |
|---|---|---|
| 原版 | 存活（正确：提示用户） | 存活（同样正确） |
| 补丁版 | 被截掉（正确：一闪而过） | **存活 → 误报「时间线没刷新」** |

**顺序就是机制本身**，不是风格问题。这也是为什么 `harness/host-contract-sim.mjs` 存在：它直接
import 宿主真实的 `plugin-provider.js`（只读）、驱动一次撤回、按宿主文件里有没有
`truncateHistoryFrom` 翻转断言。只有宿主代码能裁决这件事，假桥和插件层都做不到。

**一个必须记住的陷阱：不要注册 `before("agent.session_open")`。** 它看起来是"拿 `paseo` 句柄"
最方便的地方，但宿主对带这个 hook 的插件**每次起停**都会 `invalidatePluginSessions()`，于是
**所有 agent（任何 provider）下一次提问前都会被 reload**。想拿句柄就用 `on("agent.turn_started")`
/ `on("agent.turn_ended")`，或一条 RPC 在回调上下文里取。

**教训**：能不能不打补丁，取决于**插件侧有没有一条与宿主等价的行为路径**，而不是"能不能检测到
补丁"。检测这条路本身就不成立（进程隔离 + 文件≠代码）。剩下的三种结局要分开写清楚：能自证的就
用一条用户可见的证据替代检测；能等上游的就退役自己的补丁并接受降级；确实不可解的（宿主有意不
给的数据）要**明写不可解**，别用一个看起来在工作、实际靠猜的实现去填。

### 68. 锚点匹配 ≠ 运行时生效：上游改数据结构时，注入型补丁会静默失效

**症状**：无。补丁脚本 `apply` exit 0、`--check` 报 "patched (2/2 markers), body current"，
补丁文件里的代码确实在——**撤回后时间线就是不刷新**，也没有任何报错。

**根因**：上游 main 的一个提交（#7675，当时不在已发布版本里）把 `PluginAgentSession.history`
从**数组**换成了 `PluginSessionHistory` 类（没有 `length`、不能用下标）。而补丁的两个文本锚点
`publish(){…history.push…; emit…}` 与 `revert()` 尾部**一字未变**——于是锚点照样匹配、注入照样
成功。注入的 `truncateHistoryFrom` 里 `this.history.length - 1` 是 `NaN`，循环一次都不进，函数
返回 `false`，只打一行 stderr。上游自愈检测也认不出（`revert()` 体里没有 history 赋值）。

**修法**（`local-patches/apply-rewind-history-truncation.mjs`）：

1. **前置形状断言**：`HOST_FIELD_SHAPES` 检查补丁要改的每个宿主私有字段的真实形状
   （`this.history = []` + `this.history.push(`、`this.timelineSnapshots = new Map()` + 它作为
   Map 被传给 `mapTimelineItem`、`this.revertTokens = new Map()` + `.get(`），跑在锚点校验**之前**，
   缺一个就 `host-fields-changed` 退出、不写文件。
2. **#7675 守卫**：命中 `new PluginSessionHistory(` 或 `this.history.read(` 就
   `upstream-history-shape-changed`、exit 1、不写文件、状态文件写明原因。检查放在读完源码之后、
   幂等分支**之前**，所以"没打过补丁"和"已经打过补丁"两条路径都覆盖。
3. **状态文件要写得出原因**：`carry()` 的 extra 白名单原来只有备份/md5 几个键，新加的原因字段
   到不了状态文件（第一次测时 `hostField=None`），补进白名单。

**验证**：把夹具里 `this.history = [];` 改成 `new PluginSessionHistory();` → `apply` exit 1、
副本 md5 不变、状态文件 `reason=upstream-history-shape-changed`；原版夹具照常打上（对照组）。
把 `timelineSnapshots` 全部改名 → `host-fields-changed` 且点名缺的那个形状。**两条守卫各做一次
隔离变异**：夹具用 `new PluginSessionHistory()` 但保留 `this.history.push(` 形状，只有 #7675 守卫
能拦——删掉守卫的变异版 `apply` exit 0、markers=2，证明守卫确实在拦而不是靠别的断言顺带通过。

> 顺带踩到一个反向的坑：第一版私有字段判据用了 `this.timelineSnapshots.clear()` /
> `this.revertTokens.delete(`，而这两个调用**在干净上游里根本不存在**（它们正是补丁注入的方法
> 才会调），于是原版夹具也被判 `host-fields-changed`、一个补丁都打不上。**判据要取宿主本来就有的
> 形状，不能取补丁自己引入的调用。**

**教训**：**文本锚点只能证明"那几行还在"，证明不了它们操作的数据结构还是同一个。** 任何"往别人
文件里注入代码"的机制，锚点之外都必须再断言**被注入代码依赖的宿主形状**（字段类型、方法签名、
构造函数），而且这个断言要 fail closed（不写文件、非零退出、写明原因），不能"打上了再喊一声"。
这类失效最坏的地方是它看起来全绿：`--check` 说在位、代码确实在文件里，只有运行时行为是空的——
而 canary 这类行为自证恰好能把它暴露出来，这也是为什么第 67 条和本条是同一件事的两面。

### 69. 挪注释时误删了一个方法：被截断的 diff 放过去的静默回归

**症状**：打开会话时 Paseo 选的权限预设**永远不生效**，会话按 profile 默认权限跑。不静默
（provider 会把失败变成一条「权限预设未应用」warning），但会话按 profile 默认权限运行，**可能比用户选的预设更宽**——安全相关。
桥侧报 `TypeError: this.setPermission is not a function`。

**根因**：一个提交在把 `usage()` 的 JSDoc 挪到正确位置时，把紧邻的 `async setPermission(params)`
**连同它的 JSDoc 一起删掉了**（两段注释相邻，移动时多选了 24 行）。`handleRequest` 里的
`case 'paseo/permission/set': return this.setPermission(params);` 还在，于是调用点完好、被调用的
方法不存在。

**为什么会漏**：审核时 diff 被截断——那一大块在 diff 里是连续的 `-` 行，跳读时看到的印象是
"注释挪了个位置"，没有逐行看删除内容。同轮的独立审查也没报这条：它审的是**新增/修改**的逻辑，
"删除"在它的视野之外。

**修法**：

1. 从被删提交的父提交**逐字恢复**（`git diff -U0 | grep '^-' | grep -v '^---'` = 0 行删除），
   插在 `usage()` 自己的 JSDoc 之前，两段注释不再相邻。
2. `harness/bridge-server-check.mjs` 加一节，把这条回归的形状钉住：原型上有 `setPermission`、
   经 `handleRequest` 发 `paseo/permission/set` 真的调用到 service 并返回 `{current}`、以及
   **扫 `handleRequest` 里每个 `case '…': return this.X(`，X 必须在原型上**。

**验证**：`bridge-server-check` 在出问题的那个提交的 `server.js` 上 **20/25（5 红）**，修复后
**25/25**；`revert-check` 从 114/1 变 115/0——那条红本来就是它（一条"桥必须提供非 command 的
权限写入"的正则），当时被当成"既有回归"记进报告、没修。三条定向变异各自精确红：删方法（5 红）、
有方法但不调 `service.set`（2 红）、扫描正则失效（2 红，哨兵断言保证不会因为正则坏了而恒绿）。

**教训**：**删除比新增更容易被放过。** diff 审核要按"删除块"再走一遍，尤其是那些看起来"只是挪
注释/挪位置"的提交——移动 = 删除 + 新增，漏看删除就漏掉了全部风险。第二条教训更硬：这类回归
**任何行为断言都抓不到**（除了那条 dispatch 之外没有任何代码路径会走到它），只有"分派完整性"
这种结构性断言能抓。所以新增 dispatch 分支时，值得同时加一条"每个 case 的方法都在原型上"的
遍历断言——它便宜、不依赖具体业务、而且正好覆盖这个形状。

### 70. 一进程多会话把单会话故障放大成全体故障

**症状**：三类，症状各不相同，根因是同一个：改成一进程多会话之后，任何**进程级**资源出问题都不再
只影响一个会话。

1. **大帧写向已死的子进程 → 插件进程退出 → 该连接所有会话一起断。** `stdin.write` 的 EPIPE 是
   **异步** `'error'` 事件，`write()` 早就返回了，`#send` 的 try/catch 看不到；一个没有监听器的
   stream `'error'` 就是 uncaught exception，Node 的默认动作是结束进程。触发条件是"子进程恰好死在
   还有字节排在管道里的时候"，而图片 base64 直接把帧撑到几百 KB～几十 MB。
2. **桥入站分帧是 O(n²) → 一个 13 MiB 图片帧卡住所有会话。** `transport.js` 的 `#onData` 对每个
   stdin chunk 重新 `split("\n")` 整个累积缓冲，一个跨几千个 chunk 的帧就扫了自己的长度几千次；
   实测事件循环被阻塞 2.2 s，期间所有会话的事件与 stdin 读取都停着。
3. **`usage()` 会复活已关闭的会话。** 它由定时器和回合事件触发，不是用户操作，所以请求可能在
   `session/close` 之后才落地；旧代码的 `getOrCreateSession` 于是 `resume` 了一个刚被 dispose 的
   agent——重新持有会话日志的写租约、保留模型选择监听器直到进程结束。

   同类的第四个洞：共享子进程退出时，`#exitAll` 只覆盖**attach 过**的根会话；原生子代理不在那张
   表里（视图在 `DshSession.#children`），`DshChildSession` 又没有任何失败通道——子代理行会永远
   脉冲「运行中」，它持有的提问卡永不结算。

**修法**：`#start()` 里给 `child.stdin` 加 `'error'` 监听 → `onProtocolError` + `#failAll`（刻意
不调 `markExited`：子进程可能还活着，exit 事件才该记账）；`#onData` 照搬插件 `frame-reader.ts` 的
两条机制（只扫新增区间、残行用数组累积），**行为逐字保持**；`usage()` 加 `closedSessions` 闸门
（返回 `{available:false}` 且不创建，但保留"恢复会话首次查询仍会创建"这个原有意图）；子会话加
`fail(message)`，`onExit` 里**先子后根**发 `session.runtime_failed`（宿主把它当该会话终态，后发的
会被丢）。

**验证**：`process-crash-check`（>256 KB 帧打给死子进程 → 无 uncaughtException、请求 14 ms 内
reject，带"子进程活着时同一路径正常"的正对照）、`transport-frame-check`（20 MiB 帧 5311 ms →
22 ms，并用**旧实现当 oracle** 跑 200 轮随机分块要求逐字节等价）、`bridge-server-check`
（`usage()` 对已关会话不创建、对重新 initialize 过的仍创建）、`child-crash-check`（子先于根、
子会话不补编 turn 终态）。

**教训**：**共享进程的失败面是乘出来的，不是加出来的。** 改成一进程多会话之后，每一个"每进程
一次"的资源（监听器、写租约、缓冲、计时器、缓存）都要重新问一遍："这里失败，会不会把别人带走？"
两条可直接照抄的判据：**写往共享资源的每一次异步失败都必须有监听器**（同步 try/catch 覆盖不到
异步 `'error'`）；**任何"按帧大小线性以上"的扫描都必须有上限、且增量处理**——否则一条大消息就
是一次全服务停顿。

### 71. MCP 的两处「失败当成功」

MCP 这层最危险的失效形态不是报错，是**把一个失败包装成成功返回**——调用方拿到空结果，会当成
"那边就是没有东西"。

1. **server→client 请求按 id 撞上在途请求。** MCP 允许 server 主动发请求（`ping`、`roots/list`），
   它们**带 id**。旧实现按 id 匹配响应，于是 server 发来的请求被当成我方某个在途请求的响应：
   `tools/call` 报"成功但内容为空"、`tools/list` 把空目录**缓存**下来不再重试；不撞则永远不回复，
   对端一直等。修法：HTTP 的 `pickResult` 与 stdio 的 `#onLine` **只接受 `method === undefined`
   的帧当响应**；stdio 对带 id 的 server 请求回 `-32601`（写失败只记 stderr，不让一次礼貌回复把
   桥带崩）；gateway 对 `tools/call` 的 `undefined` result 抛错而不是返回空内容。HTTP 是
   一个 POST 一条消息、没有 server→client 通道，所以那边只能记一行 stderr——**这一点写进了
   `pickResult` 的 JSDoc，免得后来人以为是漏做**。
2. **浏览器探测用 `{}` 调 `browser_tabs` 等于申请写锁。** 共享浏览器桥的读写判定是
   `write = !readonlyTools.has(name) && !(name === 'browser_tabs' && args.action === 'list')`，
   所以 `{}` 被当成**写操作**：每次 `mcp_list_tools` 都向共享浏览器申请一次写租约（使面板视图
   失效、可能 409），而且因为缺 `action` 必然失败——于是"宿主不可用"的探测结果恒为空，**死探测**。
   修法：探测表从字符串数组改成 `{name, args}`，`browser_tabs` 用 `{action:'list'}`；同时
   `browserHostGapOf` 增加 `isError === true` → 不可用，原因取第一个 text 块（桥回的是中文
   `notRunning`，按英文关键字匹配认不出来），并保留"探测成功 → unavailable 为空"的对照。

**验证**：`mcp-http-check` / `mcp-stdio-check` 各有"id 撞车不当答案"与"每个 server 请求都被回复"
两条；`mcp-gateway-guard-check` 加 `no_result` 用例（undefined result 是失败不是空成功）；
探测那两条用"探测帧必须带 `{action:'list'}`"与"isError 中文拒绝被识别"钉住，配一条
`probeSucceeds → unavailable === []` 的反向对照（防止"无条件全标不可用"也能通过）。全部做了
单点变异验证，逐个确认能精确红。

**教训**：**"只读探测"要在对端确认只读，不能凭"我只传了空参数"假设。** 凡是拿 `{}` 当"最小
参数"的地方，都该先读一遍对端怎么判读写——一个空对象在有的实现里是"什么也不做"，在有的实现里
是"默认动作"，而"默认"经常是写。另一条：**按 id 匹配异步响应的实现必须先判"这帧是不是响应"**。
协议允许双向请求时，不判方向的匹配会把响应语义偷走，而它偷走之后的症状是"成功但没有内容"——
比抛错难查一个数量级。

---

## 第十八轮：2026-11-02 全量审查修复轮

**背景**：2026-11-02 又做了一轮 21 路只读全量审查，修复分成 11 个包。逐条见
[FULL-AUDIT-20261102.md](./FULL-AUDIT-20261102.md)。这里只记五条能直接当判据的。

### 72. 桥的 cwd 预过滤 × 宿主 limit：过滤对了也会把会话挤掉

**症状**：`paseo/sessions` 在部分工作区返回空列表或漏掉本工作区会话，尤其会话多、`limit` 小时。

**根因**：桥用「cwd 字符串全等」在截断**之前**先过滤；而宿主在没有 query 时只按 `limit + 已导入数`
（约 20）向 provider 要结果，拿到后才按 realpath 做 cwd 过滤。其它 cwd 的更新会话会把本 cwd 的
旧会话挤出窗口。

**修法**：query 不再按 session id 预过滤（标题/预览匹配交给宿主）；cwd 保留截断前预过滤，但判据是
宿主 realpath matcher 的**超集**（字符串相等或两侧 `realpathSync` 相等，解析失败退回 `path.resolve`）。
回归要覆盖「30 条其它 cwd 的更新会话 + `limit=5` 时本 cwd 的旧会话仍返回」和 symlink 等价 cwd。

**教训**：在「provider 先过滤 → 宿主再过滤」的两段式链路里，**前一段的判据必须宽于后一段**；
少过滤不会错，多过滤必丢数据。

### 73. 「一直在跑」的过滤不等于「生效」：provider 从未把 cwd 传给桥

**症状**：桥侧 `paseo/sessions` 的 cwd 过滤逻辑早就存在，但从未实际生效。

**根因**：provider 的 `listDshSessions` 从来没把宿主的 cwd 放进请求帧，桥收到的是 `undefined`，
过滤条件直接短路。代码路径存在、测试也绿，可线上从未走到。

**修法**：`listDshSessions` 把宿主 cwd 作为过滤参数转发；没有 cwd 时帧里不带该键。回归断言
**出站帧**的 `params.cwd`（假桥 `DSH_FAKE_LOG`），而不是只断言桥的函数返回。

**教训**：断言要打在**线上帧**或协议边界，别只测被测函数的局部行为；一条「看起来在跑」的
过滤链，两端参数没接上时静默无效。

### 74. 测试判据自证式假绿：用被测对象自报的提示当证据

**症状**：`plugin-check`、`route-test`、`tools.mjs` 在真实回合失败/图片没发出/协议必拒时仍然全绿。

**根因**：判据用了被测 prompt 自带的 `IMAGE-SEEN` 文本当图像证据（模型复述即通过）、「有 partial
文本即 WORKS」（失败被当成成功）、initialize 不带 sessionId 与 prompt 带（真桥必拒、假桥放行）、
先过滤非 assistant 行再验邻接（自己不产生反例）。四类都是**判据自身的输入来自被测对象**。

**修法**：判据抽到 `harness-gates.cjs`，改为结构化证据（插件交给 DSH 的 prompt frame 里图片块
字节/mime、本会话 `turn/end` 终态分类、完整时间线 + `session.turn` 归属），并补负向对照与单点
变异自证（`harness-gates-check.mjs`）。

**教训**：**任何「模型说看到了」「有文本就算成功」的判据都是自证式假绿**。判据必须取协议数据，
且要能用单点变异证明会红——否则它只是把被测对象的话抄了一遍。

### 75. 单帧 complete 不是终态（再次印证）

**症状**：思考行的末帧同时带 `complete` 和新增内容时，「看到 complete 就落定」会丢掉尾部，
或让下一帧把已完成行重新改写。

**根因**：FIELD-NOTES #26 已经记过一次「一个帧里的 `complete` 不等于后面没有更新」；本轮 C2 又
在 DSH 的思考流上撞到同一形状——流式快照可以在一帧里既标记完成又带新增文本。

**修法**：不在增长分支里直接判 `complete`；改为 `complete` 时开一个 300ms 稳定窗口，下一帧到来
就清掉。回归用真实编译组件 + 假时钟驱动。

**教训**：**终态标记只能用来「安排落定」，不能用来「立即落定」**。流式协议里先到的 complete
必须当成提示而不是边界；窗口值可以经验取，但要在代码里写清它的作用与失效方向。

### 76. 共享子进程的 per-agent 环境变量没有稳定注入点（S08）

**症状**：多会话共用一个 `dsh` 子进程时，第二个会话经 bash 调 Paseo CLI 的 heartbeat / schedule /
agent send，拿到的是**首个会话**的 `PASEO_AGENT_ID` / `PASEO_AGENT_CWD`。

**根因**：DSH 的 per-execution env 通道 `ctx.shellEnv` **只接受 `DSH_` 前缀**，无法注入 `PASEO_*`；
桥的 `initialize` 不接收 env；插件只有 spawn 级的进程 env。没有稳定扩展点，做 env 分池会每会话
冷启动并引入归档状态跨进程不一致。

**现状**：不造虚假修复。插件显式跳过这两个键的差异告警（不冒充已处理），限制与选项记在
FULL-AUDIT-20261102 的「待用户决定」；需要 DSH 上游扩展开关或产品取舍。

**教训**：**「每个会话都不同」的东西如果只能走进程级通道，那它就不是可选项而是能力上限**——
要么上游给每会话通道，要么在文档里明写并在用户界面可见，不能靠静默串用。


### 77. 仓库 AGENTS.md 变长，挤掉了用户的 `~/.dsh/AGENTS.md`

**症状**：合入审查修复轮、重启 daemon 后，在本仓库目录新开的 DSH 会话里，bash 的 `description` 和
思考都变回英文；用户写在 `~/.dsh/AGENTS.md` 里的「工具参数也用中文」不再生效。别的目录下的会话正常。

**根因**：DSH 把各层 AGENTS.md 作为工作区指令合并注入，总预算 65536 字节，超出时整份丢弃范围最大的
那层，并只在会话里留一行 `Workspace instruction budget 65536 bytes: omitted ~/.dsh/AGENTS.md`。
修复轮的文档提交把仓库 `AGENTS.md` 从 49,034 字节扩到 57,682 字节（登记新检查），加上用户的 10,498
字节，越过了预算。没有报错，代码检查全绿，只在用户界面上「看起来不对」。

**修法**：逐脚本的离线检查清单挪到 [docs/HARNESS.md](./HARNESS.md)，`AGENTS.md` 只留指针，降到约 24 KB。

**教训**：**AGENTS.md 是运行时输入，不只是文档**——它的体积挤占的是用户自己的指令。审文档 diff 时要看
字节数；长清单放 `docs/`，AGENTS.md 只放规则和指针。


### 78. 撤回完成提示发得出去，却到不了时间线（宿主 rewind run lock 的 staging 丢弃）

**症状**：真机"只撤回文件"：撤回成功（daemon.log 里 `agent.rewind.start` → `complete` 32 ms，
`mode=files`），文件正确恢复，但界面上既没有提示行也没有胶囊。

**根因**：宿主在整段撤回期间持有一个 foreground run lock（`AgentManager.rewind` 的
`createPendingRun` … `finally settleForegroundRun`）。锁在时 `enqueueSessionEvent` 把 provider 事件
push 进 `pendingRun.stagedEvents` 而不派发；只有正常 prompt 路径会回放 staged 事件，rewind 走
`clearRun` 直接删 run，staged 事件随之丢弃。所以 `request.completed` 前后发的 `session.notice`
都进不了 daemon 的 timeline store——p14 的完成提示从未显示过，canary 也一样（它一直只在 provider
缓冲区里存在）。`host-contract-sim.mjs` 断言的是后者，不是时间线，所以这层从未被覆盖。

**修法**：`server/rewind-delivery.ts` 把回执后的报告（成功与部分失败）排到 300 ms 后发出；宿主
回执后的尾段 = `hydrateTimelineFromProvider`（仅 conversation/both）+ `refreshSessionState` +
`persistSnapshot` + `emitState` + settle，真实宿主代码上实测 4 ms（files）/ 38 ms（conversation），
留一个数量级余量。会话在延迟内关闭则丢弃。**这是启发式**：宿主没有 settle 之后面向 provider 的
调用（`refreshSessionState`/`streamHistory` 对插件 provider 都是宿主侧本地方法），插件观察不到锁
释放；确定性只能等上游（staged 事件在 settle 时回放，或新增 provider 可观测的 settle 信号）。
`harness/rewind-notice-delivery-check.mjs` 在真实宿主代码上双向断言：回执时刻发出的被丢弃、延迟后
的到达时间线且晚于锁释放；并把"延迟必须压过实测尾段"写成不变量。canary 未改（动它要先问用户），
结论见 `docs/REWIND.md` 的实测修正。

**教训**：**"provider 发出去了"不等于"宿主收下了"**——宿主可能有一层事件 staging，它的存在写在
宿主代码里、不在协议里。断言要么打到最后的状态（timeline store），要么就只是断言了自己。另外
provider 缓冲区与 daemon 时间线是两层，中间还有一个会丢事件的窗口，别把其中一层的绿当成整条链的绿。

### 79. 撤回提示改走 `timeline.append`：把"猜时间"换成"等信号"

**症状**：第 78 条的 300 ms 延迟在真机 daemon 日志里被证伪——conversation 撤回 start→complete
出现过 1128 ms（n=15，中位 75 ms），超过延迟，报告又被静默吞掉。客户端侧还有第二个问题：
conversation/both 撤回会重建时间线，行时间戳刷新、短时间内大量提交，`client/newest.ts` 的
bulk 规则（400 ms 内 ≥5 次提交）把 live 的 notice 判成批量，胶囊不弹（离线复现）；旧的
6 s 时间窗同样只是第二道猜测。

**修法**：报告不再走 `session.notice`，改成插件时间线行
`paseo.agents.ref(agentId).timeline.append(...)`——daemon 的 `appendTimelineItem` 直接
recordTimeline + dispatchStream，不经 `enqueueSessionEvent`，run lock 吞不掉；行不进 provider
history，重建时不会像旧 notice 那样复活、越积越多。顺序改成等宿主的 `agent.timeline.replacement`
事件（conversation/both 重建之后、锁释放之前派发）：provider 在发撤回请求**之前**订阅 live
时间线并等 `ready`，收到 replacement 再 append；files 不重建，回执后直接 append。两个等待都有
上限，超时就先 append 并在短延迟后 refetch 复核、必要时补发一次（降级显式且有界）。

**两个坑**（都是这次踩出来的）：
1. **provider 连接拿不到 `paseo` 句柄**。`connect()` 只收到 launch/版本/能力位；句柄只在
   hook / RPC 回调的 `PluginHandlerContext` 里。所以 `index.server.ts` 从允许的 `on` hook 和
   `jobs.list` RPC 里捕获，并新增 `rewind.notice.arm` RPC 供客户端 bundle 加载时主动送一次——
   daemon 重启后、第一次 hook 之前就可能撤回，不覆盖这个窗口就只能排队等下一次捕获。
   **不能**用 `before("agent.session.open")`（宿主会因此 invalidate 所有 agent 会话）。
2. **胶囊不能靠渲染节奏猜**。插件客户端无法知道 app 打开了哪个 agent；改成每个 agent 一条
   `timeline.subscribe`（目录里本 provider 最近活跃的 agent + 挂载过报告行的 agent），收到本插件
   行的 live `agent_stream` 事件时按 `noticeId` 记一笔，行组件挂载时消费一次。回放/重拉/重开
   会话不经过订阅，天然不弹；`newest.ts` 的 bulk/fresh 与 6 s 窗从胶囊路径删掉（仍服务工具行
   脉冲）。

**教训**：**"猜一个足够大的延迟"不是确定性**——它把失败从"必然丢"改成"偶尔丢"，而真机日志
里已经出现过反例。宿主要么给出可观测信号（这里是 `timeline.replacement`），要么换一条不受该
限制约束的通道（这里是绕过 run lock 的 `timeline.append`）。另外：**插件进程里拿不到的句柄，
要靠宿主给的每一个回调去捕获**，并且要覆盖"重启后、首个回调之前"的窗口——否则修复只在
"用户先发过一条消息"的情况下生效。

---

## 第十九轮：2026-11-03 全量审查修复轮

**背景**：2026-11-03 的 24 路只读全量审查（[FULL-AUDIT-20261103.md](./FULL-AUDIT-20261103.md)）
给出 22 条 P2，修复分成 6 个包（A bridge / B notice / C session+process / D client / E doctor /
F local-patches）+ 一个文档包。逐条结果见主报告 §12。这里只记五条能直接当判据的。

### 80. 文件恢复失败被吞：撤回把「没恢复」报成「没改动」（BF-01/02/03）

**症状**：工具成功、文件已改，但撤回报告「这条消息之后没有改动文件」，文件仍是改后状态；
或损坏的 pre-image 被写回用户文件并报 `restored`。

**根因**：三条都在文件恢复路径上。① `capture()` 在读**完**字节之后的失败（objects 建不了、
对象写失败 ENOSPC/EACCES、父目录 realpath 失败）只写 stderr，不产生 skip 行，
`planRestore` 返回空动作；`commit()` 的 journal append 失败同样只进 stderr——更糟的是对象已
写成功但 journal 行失败，该对象失去引用，GC 之后唯一的重试材料没了。② 写已原子落盘
（rename 完成）之后结果才被判 `isError`：撤回自己的 settle 取消在飞编辑的竞态、或会话关闭
先清桥表再 dispose，`commit` 丢弃 pending、journal 漏行。③ content-addressed 对象只 `stat`
存在性，截断/损坏对象被当有效 pre-image 写回。

**修法**：`cc30244`。capture 读后失败与读前失败走同一条 `#recordSkippedCapture`；journal 写
不进时记内存台账（`#noteUnrecorded`），`planRestore` 并进 `unrecoverable`，GC 保护台账对象
（进程重启后丢失是显式边界，不冒充已修）；`commit` 在 `isError` 时按内容判断是否真的变了
（先比长度、长度相同才读哈希），变了才落行；会话关闭改 `abandonSession` + dispose **之后**
结算；restore 前校验对象长度与 sha256，不符进 `failed`、不写用户文件、不产生 rescue。

**检查**：`file-snapshot-check`（95 条，含读后失败 / 损坏对象 / `isError` 已落盘 / 并发结算）、
`rewind-transaction-check` 22 条。变异：撤掉 restore 的哈希校验 → 92/3 红；把关闭路径换回旧
`discard` → 关闭时已落盘的那条 journal 行消失。

**教训**：**「捕获失败」和「没有改动」在回执里必须是两个答案**；失败通道本身也可能失败
（journal 写不进），此时内存台账是唯一还能让回执诚实的通道，但必须写清它不持久。另外，
**「失败」不能只看 `isError`**——判断写没写进去要看磁盘事实，不是看调用结果。

### 81. 并发结算漏行：`settle()` 看不到「已被另一个调用者认领、仍在飞」的关闭快照（R4）

**症状**：撤回计划漏掉一个已落盘路径、`unrecoverable` 为空 → 回执声称成功，文件仍被改；
随后的 prune 还可能删掉该行，第二次撤回再无材料。

**根因**：teardown 侧的 `settleAbandoned()` 先把 entry 从 `#abandoned` 删除、再 await
`#pendingChanged`/append；此时 `planRestore` 的 `settle()` 看到 map 已空立即返回，在 journal
行落盘前读 journal。根撤回与子会话 close 的 teardown 可以并发，窗口 = 一次 readFile+append。

**修法**：`cc30244`（round2）。新增 `#settling`（key → 认领任务 promise），
`settleAbandoned()` 先把未认领条目登记进 `#settling` 再异步处理，随后 await 所有在飞认领并
循环补认领；并发调用者从 `#settling` 等到结果。

**检查**：`file-snapshot-check` 新增「a plan waits for a closing snapshot another caller is
settling (R4)」；变异（`settleAbandoned` 换回一次认领 + `Promise.all`）→ 94/1 红，恰为该用例。

**教训**：**「先删后 await」在并发下等于把在飞工作从可见集合里摘掉**；任何「清空表 → 异步
处理」的模式都要有一个 in-flight 集合让后来者能等。

### 82. 降级分支零覆盖仍全绿（HB-01）

**症状**：`rewind-notice-delivery-check` 在删掉超时后的复核调用之后**仍然 4/4 通过**——它要防
的「重建抹行、静默丢提示」这条路径从未被任何断言执行过。

**根因**：降级场景用 300 ms 超时驱动，但夹具里的重建远快于超时，「补发」分支从未触发；检查
只覆盖了正常路径。**这和检查是否全绿无关**：它绿的是「正常路径没回归」，不是「降级路径正确」。

**修法**：`460bd11`。delivery-check 新增两个子进程场景：`--degraded`（超时后等 4 次有界复核
跑完，断言最终一行且 stderr 有放弃日志 `could not be confirmed`）与 `--degraded-late`（rebuild
晚于 timeout 到达 → 行被抹 → 补发、两次 append 同一 `noticeId`、最终恰好一行），父进程再断言
子进程 stderr 的补发/放弃日志。

**检查**：删掉 `if (!replaced) await verifyReportSurvived(...)` 一行 → 43 条里 39 通过 / 4 红
（`--degraded-late` 4/8）；恢复后 43/43。

**教训**：**新增检查必须用变异证明会红，尤其「降级 / 超时 / 补发」这类分支**——它们的触发
条件比正常路径苛刻，夹具很容易只跑到正常路径。反过来，一个从未在日志里出现过的分支，等于
没有断言。

### 83. doctor 的契约层假绿：用 DSH 自己的解析器和 dump 判定（DLV-01/02/03）

**症状**：doctor 全绿 + exit 0，但真实 DSH 启动/装载失败：① `.credentials.yaml` 缺
`version: 1`、0644、非 POSIX `refs` 键（三种都让 DSH credentials 服务激活失败）；② 补丁条目
`name` 写错，DSH 打印 name mismatch 后静默跳过，dump 仍是 base 路由；③ profile 缺
`package.json` 时 DSH 报 profile 不存在，`bundles` 不含 `dsh-paseo-bridge` 时桥根本不装载。
而且 doctor 自己的修复建议与 README 推荐流程恰好产出①那种文件。

**根因**：doctor 只查「东西在不在」，不查「DSH 会不会接受」。凭据契约、补丁可应用性、profile
组合语义都是 DSH 的判定，第三方复刻必然漂移。

**修法**：`a686c4b`。凭据按 DSH `parseCredentialsDocument()` / `assertOwnerOnly()` /
`credentialRef()` 同口径判（旧扁平格式仍判 ok，因为 DSH 会就地迁移）；补丁与 profile 组合改用
`dsh --profile <p> --dump-config` 的真实告警判定（本 profile 的 patch 跳过 = fail、桥 bundle
被跳过 = fail、其它层只 warn，避免误红用户的跨 profile home 补丁）；profile 就绪校验
`package.json` 与 `dsh.profile.bundles`。README 两处凭据写法同步改为合规。新增
`harness/doctor-live-check.mjs`（真 DSH、不耗 token、不进 CI）用真实 dump 与真实解析器交叉验证；
`doctor-check` 用 stub dump 保留离线红绿。

**检查**：`doctor-check` 37→53；`doctor-live-check` 18/18；变异（缺桥分支改成 `ok`）→ 52/53 红，
且自建场景 G 同时假绿。

**教训**：**契约层的「通过」只能由契约的所有者判定**——能调公开 CLI（`--dump-config`）或同一
解析器就不要自己复刻；复刻出来的第二套判定，绿的时候最危险。另外，**诊断工具的修复建议也是
产物**：它建议的写法必须自己先过一遍真实校验。

### 84. canary 可见性分三层：live 丢弃、stock 重放、补丁截断（DC-01）

**症状**：四份文档三种口径（「一闪而过」/「留在底部」/「根本看不到」），跨 lane 结论相反；
维护者可能据此认为 canary 无效而删改它。

**根因**：只看了其中一层。live 投递确实被宿主 rewind 的 run lock 吞掉（`enqueueSessionEvent`
压进 `stagedEvents`，`clearRun` 时丢弃）；但 `accept()` 在 emit 之前先把它推进
`PluginAgentSession.history`，conversation/both 撤回的 force-hydrate 走 `streamHistory()` 重放，
于是 canary 出现在重建后的时间线；打过截断补丁的宿主则在 `revert()` 内被
`truncateHistoryFrom` 截掉，看不到是**预期**行为。

**修法**：只改文档口径、不动 canary 行为（`docs/REWIND.md`、`AGENTS.md`、`README.md` /
`README.en.md`、`docs/ADOPTION.md` 统一为三层表述；依据已装宿主 0.14.0 的
`plugin-provider.js` 与 `agent-manager.js`）。**对应提交**：无代码提交，文档改动属
2026-11-03 修复轮的 G-docs 包（见主报告 §12）。**未在「未打补丁宿主 + 真实 daemon」上复验**，
复验前不要删改 canary。

**检查**：`host-contract-sim.mjs` 断言的是 provider history 缓冲区（补丁版被截、原版存活），
不是 daemon 时间线；live 那一层的证据是 `rewind-notice-delivery-check.mjs` 的 `info` 行与宿主
`stagedEvents` 源码。

**教训**：**「用户看得到」要拆成「事件发出去了」「宿主收下了」「时间线重放时还在不在」三层
分别取证**；任何一层缺失都会让结论反过来，而文档口径错误会直接导致「删掉一个其实有效的机制」。

---

## 第二十轮：目标（goal）接入（2026-11-03）

这一轮把 DSH 的 goal 接进 Paseo 的可见面（composer pill + 时间线轮次行）。三条都不是
「跑不起来」，而是「状态看不见 / 入口走错路」——和 FIELD-NOTES 第 84 条 canary 同类：
能力在，用户不知道。**条目里的 RPC 名、脚本名与文案已按合并后的代码回填**（设计见
[GOAL.md](./GOAL.md)；文中 survey §X 指开发期摸底文档，不随仓库分发）。

### 85. 运行中手打 `/goal` 走 steer 被当成普通文本（GN-01）

**症状**：目标轮次运行中在 composer 里输入 `/goal pause` 发送，命令没有执行——它作为一条人类
消息插进了当前轮次（模型看到 "pause" 字样），目标状态不变。**源码推断，未在 App 实测**。

**根因**：宿主对 out-of-band 命令的拦截依赖 provider 的 `tryHandleOutOfBand`
（Paseo `packages/server/src/server/agent/agent-prompt.ts:114`、`agent-manager.ts:2635-2637`），
而插件 provider 没有实现该方法；运行中的 steer 路径把 prompt 一律映射成普通 message
（`plugin-provider.ts:1219-1223`），只有空闲路径才用 `mapPromptInput` 把 `/goal ...` 识别成
command（`:1193-1198,1768-1784`）。**同一串 `/goal` 在两条路径上是两种东西。**

**修法**：不拦手打命令，控制面放到 pill 按钮：插件 RPC `goal.control` →
`server/session.ts:1067-1092` 的 `controlGoal` → 桥 `paseo/command/run` → DSH
`commands.execute`。四条控制命令经这条路径全部被接受、失败以 `error` 回执 + DSH 原文返回
（survey §F3 实测）；按钮集合由 `goalActionsFor` 决定（active+armed 给「暂停」，其余状态给
「继续」，`client/goal-polling.ts:202-206`）。文档口径写进 [GOAL.md](./GOAL.md)「已知限制」，
pill popover 底部也提示运行中发消息的真实语义。**真机点按钮的验收待 FINAL。**

**检查**：`goal-pill-check` 131 条覆盖 control 成功 / DSH `error` 回执 / 空 edit 拒绝、
按钮集合与二次确认；`goal-server-check` 31 条断言命令经 `paseo/command/run`（`name:"goal"`）
下发；运行中 steer 不产生 `goal/change`（survey §F1 实测）。

**教训**：命令语义有路径依赖。**不要把「用户会手打命令」当控制面**；能力只在一条路径上成立
时，要么改入口，要么把入口藏起来。

### 86. 重开会话 activation 静默 disarm：持久投影会把「已停」显示成「进行中」（GN-02）

**症状**：重开会话后时间线仍显示目标「进行中」，但自动续跑已经停了——用户以为还在自动跑，
其实永远不会再起轮次。实测：关闭时只有人类回合在跑、goal 为 active → 重开 `/goal show` 是
`Status: active / Activation: disarmed`（survey §F5）。

**根因**：activation 是进程本地状态，任何 session-start 边都 disarm
（`@deepseek-ai/dsh-goal/README.md:70-72,99`）；而 DSH 的 `goal` 会话投影**刻意不含 activation**
（`@deepseek-ai/dsh-goal/lib/types/types.d.ts:84-89`）。Paseo 原来只读投影与时间线行，看到的
永远是 durable phase——**只同步持久状态会把「功能已停止」显示成「正常运行」**。

**修法**：桥新增 `paseo/goal`（`dsh-bridge/lib/server.js:3177-3201`）读 live agent 的
`GoalView`（`ctx.goals.get(agent)`，`@deepseek-ai/dsh-goal/lib/index.js:611-616`）；插件把它
缩成只带绘制字段的 `GoalState` 经 `goal.current` 下发（`server/provider.ts:2116-2170`）。
pill 在 active+disarmed 时显示「目标未在续跑」+「继续」；语气色落在 popover 状态行（宿主
`PluginButton.label` 只有文字、没有颜色通道）；终态码 `bridge_too_old`/`goal_unavailable`
直接移除 pill，瞬时错误保持上次状态。重开后 paused / active+disarmed 都能一键 resume
（survey §F3/F5 实测）。

**检查**：`goal-bridge-check` 15 条断言有目标/无目标/`goals` 未挂载/会话不存在/不物化会话；
`goal-pill-check` 131 条按 activation 分支断言可见性与 label；`goal-server-check` 31 条钉住
四码分级与跨层文案。

**补记（撤回 × goal）**：撤回也会走这条「取消 → 持久 pause」路径——运行中撤回等同于点停止，
目标转 `paused + disarmed`；已暂停的目标撤回后不变。实测见 [GOAL.md](./GOAL.md)「撤回与
goal」（FINAL-verify §6，桥路径；App UI 层未验证）。

**教训**：持久状态与进程本地状态要分开建模。**静默降级往往不是数据错，而是只同步了一半**；
补 UI 前先确认「用户看到的那个状态」是不是真源。

### 87. goal 轮次 user/message 被丢弃：回合凭空开始（GN-03）

**症状**：目标自动续跑开始时，Paseo 时间线里出现一个**没有用户提问**的 agent 回合——整会话
`user_message` 行只有人类那条（survey §C 实测 PASS），用户不知道模型为什么在说话。

**根因**：goal 轮次提示以 `user/message` + `source.kind='goal'` 进历史
（`@deepseek-ai/dsh-goal/lib/types/domain.d.ts:34-40`）；插件实时路径只对 `undefined|'user'`
出用户行（`paseo-plugin/server/session.ts:330,1515-1523`）、重放只认 `user|paseo`
（`:335-365`）——这是「不冒充人类提问」的正确取舍，但**没有任何替代行**，于是回合边界丢了。

**修法**：为每个 goal 轮次产出一行紧凑状态行（`tool_call` + `plain_text`，id
`tool:goal:round:<goalId>:<round>`、name `goal_round`，行头「目标续跑 · 第 N 轮」/
「Goal round · N」），实时、根会话重放、子会话重放同 id 同文本
（`server/activity-timeline.ts:135-154`、`server/session.ts:1201-1219,3190-3203`）；不渲染成
`user_message`（不能被撤回选中、不冒充人类提问），行没有 body，`<goal_round>` 原文不显示。
**既有 goal 状态行的图标同时从 Sparkles 改为 Target**（去掉显式 `icon: "sparkles"`，让两条行
都走工具名映射），这是可见变化，与「goal 家族 → Target」的既有意图一致。文档口径写进
[GOAL.md](./GOAL.md)「时间线」。

**检查**：`goal-timeline-check` 6 组断言实时/重放深相等、无 `user_message` 行、无
`<goal_round>` 原文、子会话不丢行；`tool-call-check` 397 条钉住两条 goal 行都解析出 `Target`
且其余 `plain_text` 行图标不变；`timeline-check` 230（+17）、`p003-timeline-check` 9（+1）
同步覆盖。

**教训**：丢弃一类事件前先问它是不是**回合边界**。「不显示成用户消息」和「完全不显示」是
两回事——前者是取舍，后者是让用户面对一个无法解释的回合。

---

## 第二十一轮：目标 pill 的 UI 改版与 todo 状态（2026-11-03）

这一轮把 goal pill 从「只读状态 + 分数」改成可操作的方案 A 面板，并补上 todo 的
`in_progress` 状态；同时踩到一个测试自身的问题（源码正则被注释满足）。

### 88. DeepSeek 很少更新 todo，插件又丢掉 `in_progress`：拿 todo 当进度会长期停在 0%（TP-01）

**症状**：任务看起来「一直没进展」——todo 卡片全是 pending，或者进度像是永远 0%、结束前突然
100%。如果拿 todo 算完成度，进度条会长期不动或瞬间跳满。

**根因**（两侧）：
1. **产生侧**：模型很少调 `todo_write`。调查 38 个真实 DeepSeek 会话：20 个从不调；9 个只写
   1 次（之后不更新）；8 个写 2 次（多在结束前一次性全标完成，其中 3 个 goal 会话提前标 100%
   后又跑了 43–101 分钟）；只有 1 个中途逐项更新。**todo 不是可靠的进度源。**
2. **展示侧**：插件的 `todoItems` 只输出 `{text, completed}`，把 DSH 的 `status` 丢了，于是
   `in_progress` 不可见（`paseo-plugin/server/timeline.ts:710-750`；协议 `AgentTaskItem` 本来
   有 `status` 字段）。

**修法**：`todoItems` 补 `status`（`pending`/`in_progress`/`completed`，未知值归一 `pending`，
`completed` 由同一个 status 派生，`timeline.ts:710-750`）；**不把 todo 当完成度**：goal 的可靠
进度只有它自己的轮次，而轮次是**预算不是完成度**（默认上限 256），所以 pill 只显示「第 N 轮 ·
预算 M」，todo 只用来画 popover 的「正在：<当前任务>」一行（有 `in_progress` 才画），
**不做 todo 进度条**。

**检查**：`timeline-check` 235（+6：status 序列 / completed 同步 / 文本 / 未知值归一）；
`goal-server-check` 39（+8：currentTask 有 / 无 / null / 投影缺失 / 老桥无方法 / 真实失败）。

**教训**：**先确认数据是否被产生，再讨论怎么展示**。展示侧的丢失（status 被丢）可以修；
产生侧的稀疏（模型很少写 todo）修不了，只能不把它当指标。

### 89. 源码正则断言被注释满足：删掉代码仍全绿（UA-01）

**症状**：`goal-pill-check` 173/173 全绿，但把 `goal-popover.tsx` 里真正实现按钮右对齐的
`justifyContent: "flex-end"` 删掉，检查仍然绿——UI 行为没有任何断言覆盖。

**根因**：断言写的是源码正则 `/justifyContent: "flex-end"/`，而同一文件的**文档注释**里就有
这个字面量（讲解布局的那段），于是删掉代码行后正则仍能匹配注释。这是「以源码正则冒充行为
覆盖」的典型：匹配到的是注释/文档，不是被执行的逻辑。

**修法**：把布局规则抽成纯函数 `goalActionRowStyle(geometry)`（返回
`{flexDirection:"row", justifyContent:"flex-end", flexWrap:"wrap", gap}`），JSX 改为
`<View style={goalActionRowStyle(geometry)}>`；harness 断言**函数返回值**。源码断言只匹配
**代码形式**（`<View style={goalActionRowStyle(geometry)}>`、`goalButtonPalette(...)` 调用、
`minWidth={…}`），不再匹配裸标识符或样式字面量。同轮把「右对齐」「三钮等宽」「确认态文案」
「圆点颜色」都改成行为/返回值断言。

**检查**：变异 R1（`flex-end`→`flex-start`）→ 2 红；S3（只给清除 minWidth）→ 1 红；等价 JSX
写法（展开对象）不再假红（254/254）；删掉 style 里的调用 → 1 红。

**教训**：**源码正则不是行为覆盖**——注释、文档、字符串常量都能满足它。断言要打在返回值、
渲染数据或可执行的规则上；每条新增/修改的断言都要做一次「删掉实现还绿吗」的变异验证。

---

## 关于"哪条路由能用"

这份记录里刻意不提任何具体的 provider、模型或端点——**你的路由和模型完全由你的
profile 决定**。同一个缺陷在不同人那里会表现成不一样的症状，所以照抄别人的路由表
没有意义，用 `npx paseo-dsh probe` 测自己的才是正路。

## 第二十二轮：时间线里的 goal 行（2026-11-03）

### 90. 状态行借用 `get_goal` 的名字，与模型真实调用同名；goal 结果是原始 JSON（TL-01）

**症状**：用户用 `/goal <目标>` 建目标后，时间线出现两行「◎ 查看目标」：一行在 `/goal` 之上
（「查看目标 · 进行中 · <目标>」），一行是模型真实的 `get_goal`，展开是一整串原始 JSON。中间还有
两条英文红字：`create_goal` 的 "requires a direct human turn"、`update_goal` 的 "objective and
max_goal_rounds are valid only with action edit"。

**根因**：
1. 插件的状态行（`server/activity-timeline.ts`）只为拿 Target 图标借了 `name: "get_goal"`，
   而客户端按 name 查标题，于是它也拿到了「查看目标」这个**动作**名——一行没有调用发生的状态，
   读成了一次读取。属于「借别人的名字顺带借走了语义」。
2. 三个 goal 工具没有 detail 类型，落到 `unknown`；结果是字符串，`stringifyValue` 原样返回，
   连缩进都没有。DSH 自己从不显示这串 JSON（`dsh-client-ui-tool` 的 `goalDetail` 字段卡）。
3. 两条红字**不是插件问题**：`/goal` 经 `commands.execute` 在回合**外**建目标（DSH Web 端同一
   路径），续跑轮里只有 `source.kind:"goal"` 的轮次提示，没有人类消息，DSH 按设计拒绝模型
   `create_goal`；DSH 的续跑提示没有声明「目标已存在，不要再建」，模型把提示里的 Objective 当成
   新请求。`update_goal` 那条是模型在严格 schema 下把可选字段抄成了当前值（DSH 只把 `""`/`0`
   当占位）。两者都在写入前抛错，目标不受影响，属上游（提示词 / 校验宽松度）。

**修法**：状态行改插件自有名 `goal_state`，标题「目标状态」；客户端移植 `goalDetail` 画字段卡，
形状不对保留原文；服务端透传 DSH 的 `error.code`（`metadata.errorCode`），已知码给中文短句 +
一句解释，DSH 原文留在展开里，行仍红。不改 DSH 提示词。

**检查**：`harness/goal-tool-rows-check.cjs`（含用户会话的同构夹具，可另传真实日志重放），
`tool-call-check` 钉 `goal_state` 标题与 `get_goal` 不同名，`locale-check` 钉 `goalCard` 两语键集。

**补记（行序）**：同一屏里状态行还在 `/goal` 行**之上**——DSH 的括号是 `command/run` →
`goal/change` → `command/done`，状态行在 `goal/change` 就画、命令行到 `command/done` 才画。
修法是 builder 暂存括号内的状态行、`command/done` 后放出，并在 `settleRunningTools` 兜底放出
（日志停在括号中间时不能吞行）。`harness/goal-state-order-check.cjs` 钉实时 / 重放 / compaction
认领 / 截断日志 / 括号内他行 / 失败命令六种情形。

## 第二十三轮：共享 dsh 进程的 cwd（2026-11-04）

### 91. 共享 `dsh` 子进程继承第一个会话的 cwd：工作区一删，所有会话的 bash 全挂（CW-01）

**症状**：删掉一个 Paseo worktree（`goal-b-plugin`）之后，**所有** DeepSeek 会话的 bash 工具都失败，
报 `Error: spawn systemd-run ENOENT`——连不在那个 worktree 里的会话也一样。
`/proc/<dsh pid>/cwd` 读出来是 `…/goal-b-plugin (deleted)`；重启 daemon 后立刻恢复。

**根因**：
1. 插件把共享 `dsh` 进程按**第一个**打开会话的 cwd 启动（`paseo-plugin/server/provider.ts` 的
   `#acquirePoolProcess` → `new DshProcess({ cwd: options.cwd })` → `dsh-process.ts` 里
   `spawn(resolveBinary(), args, { cwd })`）。进程自己的 cwd 从此和那个工作区绑定。
2. 会话级 cwd 本来是独立的：`attachSession` 把每个会话的 cwd 存进 `#sessionOptions`，
   `#initializeSession` 用带 `sessionId` 的 `initialize` 帧逐会话发下去；桥按会话 id 存
   `sessionCwd` 并用它建 agent（`dsh-bridge/lib/server.js`）。所以**对话没有跑错目录**，坏的是
   进程自身的 cwd——这正是故障看起来与删掉的那个工作区无关的原因。
3. DSH 的 Linux 进程隔离启动器 `@deepseek-ai/dsh-subprocess-local` 起 `systemd-run` 时用
   `cwd: process.cwd()`（`lib/index.js:546,575`）。父进程 cwd 被删后，这个 spawn 的显式 cwd 指向
   不存在的目录，内核直接 ENOENT（本机实测：显式 cwd 指向已删除目录 → `ENOENT`；不传 cwd 或传
   有效目录 → 正常）。于是**每个会话**的每次 bash 调用都在启动器这一层失败，与会话自己的 cwd
   无关。fallback 的直接 spawn 路径（`spawnSubprocess`，用 spec.cwd = 会话 cwd）不受影响。
4. 逐一核过的同类兜底（都不受会话影响，未改）：`dsh-bash-local` 的
   `request.workdir ?? config.cwd ?? process.cwd()` 只在 agent 缺失时兜底（`tool-bash` 总是传会话
   workdir）；`dsh-working-directory` 的 `defaultDirectory = config.defaultDirectory ?? process.cwd()`
   只在会话 header 没有 cwd 时兜底（桥总是传 `meta.cwd`）；`dsh-sandbox-policy` 的
   `workspaceRoot: process.cwd()` 在会话策略里被 `session.header.cwd ?? workspaceRoot` 覆盖；桥
   自己的 `this.cwd = process.cwd()` 也只是 process 默认值。file snapshot 与 MCP 注入都按会话 cwd 走。

**修法**：共享进程改用 `stableProcessCwd()`（`dsh-process.ts`）启动——`os.homedir()`，不存在或不是
目录时回落 `os.tmpdir()`；进程级 `initialize` 也随之带同一个目录，桥的 process 默认值不再是某个
工作区。会话 cwd 仍由 `initialize` 逐会话传递，没有改动。选 home 的理由：它属于用户、不属于任何
工作区，Paseo 清理工作区不会删它；DSH 的持久化都在 `DSH_HOME` 下，子进程不往 cwd 里写东西。
选 tmpdir 作回落：它总是存在，只为坏部署兜底（真不存在时 spawn 会响亮失败）。

**检查**：`harness/shared-process-cwd-check.mjs`（假 `dsh` + 一次性 `DSH_HOME`，自己编译到私有
目录）。用一层 wrapper 记录插件**实际** spawn 出的 cwd（`pwd -P`）和 pid，断言：spawn cwd 是稳定
目录、不是第一个/第二个会话的工作区；进程级 `initialize` 带同一目录；两个会话各自的 `initialize`
仍带自己的工作区；删掉第一个会话的工作区后，记录的 spawn cwd 仍存在、同一个 pid 继续服务后续
prompt。变异：把 `#acquirePoolProcess` 的 spawn cwd 改回 `options.cwd`，检查变红 4 条（退出码 1），
复原后 13/13。

## 第二十四轮：pnpm 挪走 DSH 桥——`node_modules` 归 pnpm 管，桥别放进去（2026-11-05）

**症状**：每次 `dsh plugin --profile paseo add|remove|install` 之后，DSH 启动报
`skipping profile bundle "dsh-paseo-bridge"`，桥层消失，直到 daemon 重启由插件重写才自愈。真实
profile 的 `node_modules/.ignored/` 里累积了 18 份 `dsh-paseo-bridge*` 副本。

**机理**（证据：`paseo-plugin/server/bootstrap.ts` 的 `sharedBridgeDir` 注释、
`/tmp/paseo-dsh-orch/pnpm-bridge-evidence/`）：
1. DSH 不内置 pnpm——`dsh plugin` 把参数转发给 PATH 上的 pnpm（`dsh/lib/bin.js:116`；
   缺 pnpm 时 `plugin-BiveYA7h.js:94` 打印 "dsh: pnpm was not found"）。本机是 pnpm 12.11.2。
2. pnpm 12 的 `nodeLinker: hoisted`（profile 的 `pnpm-workspace.yaml` 由 bootstrap 写成）在每次
   install 时清理 orphan 目录：**上次安装没有记录的目录被挪进 `node_modules/.ignored/`**
   （pnpm CHANGELOG #13676）。桥由插件写入、pnpm 没装过它 → 就是那个 orphan。
3. DSH 解析 profile bundle 只看两个 anchor：installation，和
   `createRequire(<profile>/package.json)`（`dsh-app-boot/lib/index.js:976,995`）。桥被挪走后
   两个都找不到 → `skippedBundles`（`:1015-1039`）→ 启动打印 skipping（`:538`）。

**候选实测**（`/tmp/paseo-dsh-orch/pnpm-bridge-evidence/02-candidates.md`，一次性 home + 真 pnpm）：
声明 `link:` 依赖能活，但改写用户 `package.json`、pnpm 每次重写同一 `node_modules` 条目、桥的
`peerDependencies` 让每次插件命令多一行 peer 警告；`externalDependencies` 设置**不管用**（只影响
pnpm 放依赖的位置，不阻止 orphan 清理）；未声明的符号链接能活只是因为 pnpm 12 挪目录不挪链接
（未文档化）。**采纳**：把桥移到 `$DSH_HOME/profiles/node_modules/dsh-paseo-bridge`——在 pnpm 的
项目范围之外（pnpm 只管理 `<profile>/node_modules`），且是 DSH 自己的解析链会走到的地方
（`computeProfileLayer` 的 `nativeAfter = <profileParent>/package.json`，`index.js:1326-1334,1670`）。

**修法**：`bootstrap.ts` 的 `ensurePaseoProfile()` 把桥发布到共享锚点（仍是暂存+校验+原子
rename），随后 `retireLegacyBridge()` 把 profile 本地旧桥 rename 走再删、并清掉 `.ignored/` 里
本桥的副本（别的包的副本不动）。rename 失败要抛：调用方记一行 `NOT ready` 后照常注册 provider，此时 DSH 仍解析到 profile 本地的旧桥，doctor 会报阴影 warn（不静默，但拦不住）。
`doctor.mjs` 按 DSH 的顺序判两处位置：profile 本地优先，两处都在时 warn「legacy bridge copy
shadows the provisioned one」——那说明 DSH 加载的不是刚发布的那份。

**检查**：新增 `harness/pnpm-bridge-check.mjs`（真 `dsh` + 真 pnpm，一次性 `mkdtemp` home，
修前 13 条红/修后 20 条绿；核心断言是 `dsh plugin add` 之后 DSH 仍组合桥层）；`bootstrap-check`
加迁移段；`doctor-check` 加 8b/8c（共享位置 provisioned、阴影 warn）。桥挪出 profile 还带出两个
连带面，各补一条门：① `harness/isolated-dsh-home.cjs` 原来只克隆 `profiles/<name>`，桥搬走后
route-test / stream-probe / tools / catalog / probe / rewind-e2e / rewind-merge-e2e 这些「克隆
后直接起 `dsh --profile`、不跑 bootstrap」的脚本会在没有桥的克隆上跑（DSH 只打 skipping 警告，
属静默降级）——克隆时一并**真拷贝**（不是符号链接，避免写回真实 home）`profiles/node_modules/
dsh-paseo-bridge`，源没有时保持旧行为；`harness/isolated-home-bridge-check.mjs` 用真
`dsh --dump-config` 钉住（修前 7 passed/5 failed，修后 12/0），`harness-gates-check.mjs` 的
HP-05 补离线半（克隆带桥、真拷贝、源不动、无锚点不造）。② `install.sh` 原来把 checkout 链到
`<profile>/node_modules/dsh-paseo-bridge`，那是 pnpm 的地盘、且未加载前会盖过共享锚点——改链到
`<DSH_HOME>/profiles/node_modules/dsh-paseo-bridge`（同样 transient，插件加载时由
`replaceBridge` 换成内嵌副本，checkout 本身不动），`--check` 提示同步。

**残留/边界**：共享锚点被同一 `DSH_HOME` 下所有 profile 共用——两个不同插件版本各驱动一个
profile 时后加载的覆盖前者（同版本写同样字节，正常部署只有一个 daemon 驱动一个 profile）。
旧版 `install.sh` 已经在 `<profile>/node_modules` 建的符号链接仍会被下一次插件加载的
`retireLegacyBridge()` 迁移走（与修前 bootstrap 覆盖符号链接的行为一致）。pnpm ≤11 本来没有
orphan 清理，此改动对它们同样成立（桥不在 pnpm 范围内）。

---

## 第二十五轮：复用的子代理第二回合没有「运行中」，插件重载又丢行（DSH 0.2.2-rc.1）

### 92. 复用同一 child session 的第二回合不显示运行中；插件重载后正在跑的子代理行消失且不恢复

**症状**：① 同一个 DSH teammate 被复用（向同一 native child session 再发一条消息）时，
Paseo 子代理面板从第二个回合起不再显示「运行中」（终态倒是会更新）；② 插件重载时，
原本在跑的子代理行从面板消失、之后也不再回来。两处都在 DSH 从 0.2.1-rc.x 升到
0.2.2-rc.1 之后出现，Paseo 0.15.3。

**根因有两处，都在我们这一侧，宿主不用动**：

| 层 | 根因 | 修法 |
|----|------|------|
| 运行中信号 | `DshChildSession` 只在 agent 的 `running` **status** 帧上 emit `session.turn started`；子会话自己的 `turn/start` 事件只清 `#turnEnded`、不发 started。桥在子会话 label 尚未学会时会 hold 该 status（`server.js` `holdChildFrame`，`CHILD_BUFFER_CAP` 才放行），而 DSH 0.2.2-rc.1 改了子会话的发布时序（`dsh-subagent` 的 `appendDelegatedPolicyOverrides` 注释放从 "unpublished child's session" 改为 "after Session announcement and before Agent registration"；projection 注册改 `await ctx.sessionProjections.register(...)`；release notes： 「Session Projection 注册 API 调整为异步」「修复会话创建、恢复和销毁期间的事件发布与清理顺序；初始化事件可实时订阅」）。状态帧晚到/不到时，第二回合就一条 running 事件都没有，而且不留日志 | `session.ts` 新增 `#announceTurnStarted()`：agent status 与子会话 `turn/start` 两个 live 信号都走它，同一 turnId 只 emit 一次（新 turn 从 `turn/end` 后重新开 id），纯 status 路径行为不变 |
| 重载丢行 | `provider.ts` 在 `session.ready` **之后** `void session.replaySubagents()`，而宿主 reload 依次做 `cancelRunningProviderSubagents()` + `providerSubagents.deleteParent()`（`agent-manager.js`），随后只从 provider `streamHistory()` 的 `provider_subagent` 事件重建行。ready 之后才发出的子会话树不在那个快照里：行被删掉，晚到的重播落进宿主已订阅不到的窗口 | `provider.ts` open 流程改为 ready **前** `await session.replaySubagents()`，并把 `markRootReady()` 一起提前（子事件在宿主侧仍由 `holdPendingOpenDescendant` 挂到 ready 之后释放，父子顺序不变）。该 await 有 4 s 总预算（`SUBAGENT_REPLAY_READY_BUDGET_MS`）：超时就先发 ready、剩余 replay 后台收尾（行按到达 upsert，退化回修复前行为但有界），否则桥 wedged 时打开要等 60+60N 秒。顺带：`replaySubagents` 的 live 证据判定把「仍 held 的 child 通知」也算上（否则提前后 label 未知的 adopted child 会被误判成 killed 而 close 成 canceled） |

**为什么以前不犯**：宿主 ≤0.14 的 `acceptChildEvent` 显式丢弃子会话 `session.turn started`，当时靠本机 childRunning 补丁顶上；Paseo 0.15.0 上游把 started 映射为 running（已安装 0.15.3 dist 的 `plugin-provider.js` `acceptChildEvent` 无过滤），补丁随之退役——宿主能消费了，但插件只在 status 帧这条单一来源上发 started，DSH 升版把这个来源弄丢后没有任何兜底。

**验证（离线）**：`harness/subagent-check.cjs` **97/97**（假桥新增 `reuse`/`replay-hang` 模式：同一 native child 两回合、R 子两条信号同回合去重且第二回合只走 status、V 子两回合只发 `turn/start` 不发 status、W 子 `turn/start` 先于 status（反向时序）；新增 7 条断言——4 条复用 + 1 条「replay/skip/reload 的子代理树与 running 证据在 `session.ready` 前」+ 1 条「replay 挂起时 ready 仍在预算内发布、open 不卡死」+ 1 条「turn/start 先到 status 后到仍每回合恰一条 started」）。变异检验：把 `turn/start` 的宣告删掉 → 1 红（V 子 0 started）；把 ready 前的 `await replaySubagents()` 改回 ready 后延迟 → **≥1 红**（首条即 `tree#8 live#5 ready#6`；复审实测（当时 95 条版本）：单回退该 await 为 1 红（94 过），连 `markRootReady()` 一起回退为 2 红（93 过），快照与父子序断言同时响）；把有界预算改成无界（`settlesWithin` 直接等 replay）→ 1 红（挂起读实测 30089 ms 后 ready，预算断言失败，96/97）。`tsc --noEmit` exit 0；未改桥，`bridge-assets-check` 一致（**2/2**）。

**真机复验（待做，未验证）**：装新插件并重载后，① 同一个 teammate 完成一回合后再 `send_message` 让它跑第二回合，面板行应重新显示「运行中」；② 在一个子代理正在跑时重载插件，行应在重载后重新出现（标题/状态保留，cold start 时被杀的子代理按 canceled 收尾，而不是消失）；③ 关掉再打开子代理详情页看第二回合历史（旧观察是详情页不增量刷新，与本条无关）；④ 桥 wedged 时打开会话应在 ~4 s 内出现而不是被 replay 拖住。真机由主会话执行。

### 93. 插件重载后，已存在的（adopted）子代理 live 帧在桥里被无限 hold——复用回合永远不 running

**症状**（2026-11-08 真机对照，daemon WS 探针）：插件 reload 后旧子代理 6 行仍在（#92 的 B 修复
生效）；reload **之后**新 spawn 的 teammate 复用第二回合，轮询 11 次 running→completed，正常；
reload **之前**就存在的 teammate（demo-teammate 等）复用回合（sleep 8 / sleep 20 两个长回合），
25+ 次轮询全程 completed——它的 live 帧根本没到插件。与用户原始反馈一致：#92 的 A 只兜住了
"收到 turn/start"，收不到帧的 adopted 子会话仍然不显示运行中。

**根因（只在桥，第二层）**：插件 reload → 插件进程换新的 `dsh`/桥进程，桥的 `children` 表是空的。
`observeChildSession`（`server.js:748-762`）从子会话自己的 header（`origin:'subagent'`）登记它，
此时没有 label；`holdChildFrame`（`:786-800`）把每一帧 hold 到拿到 label 或攒满
`CHILD_BUFFER_CAP = 500`（`:293`）才 `openChild` 转发（`:801-829`）。而 adopted 子会话的 label
只在两处 durable 事实里：它自己的 `subagent/descriptor` 事件、父会话的 `subagent/catalog` 事件
——两者都是**已写进日志的发布事实，桥重启后不会再 live 发一次**。于是 label 永远学不到，而一个
回合的帧量（turn/start、step/start、request/header、assistant/message、step/end、turn/end、状态
切换）远小于 500，`turn/start` 与 `agent/status→session.status` 全滞留在 buffer 里。新 spawn 的
子会话恰好相反：它的 descriptor/catalog 在本进程内实时到达 → 立刻 open → 帧通。对照实验的两组
差异至此闭合。

**修法（只改桥）**：`subagents()`（即 `paseo/subagents`，插件每次 open 的 `replaySubagents` 都会
调）在返回前把 durable 目录里的 child 行登记进 `children` —— 新增
`registerCatalogChild(childId, parentId, label, mode)`：填 parent 边与 label/mode/cwd，`opened`
仍保持 false（真正的标题仍由首帧到达时 announce 给 Paseo，不破坏 label 晚到语义）；若登记前已有
帧被 hold（reload 那一刻子会话正在跑的窗口），**且该行在 durable 目录里带 label 时**，label 一到就
`openChild` 就地释放；archived 子会话跳过（与 replay 一致，避免复活已归档行）。幂等：已有 entry
只补空字段。失败降级：`subagents` 服务缺失/读取失败不登记，回到现状——行仍由 history 重放回来，
只是运行态晚到/缺失，与修复前一致。

**覆盖范围（收窄）**：本次修复覆盖**有 label 的 continuable 子会话**（teammate / `spawn_teammate`
等，DSH 的 durable 目录为它们记录 creation label）；**无 label 的 one-shot 子会话仍按
`CHILD_BUFFER_CAP` 语义延后 open（已知边界，未修）**——`registerCatalogChild` 只有拿到 label 才
能释放已 hold 的帧，目录行没有 label 时它只登记 parent/edge、不提前 announce，最终仍等 CAP。

**代价与边界**：不增加轮询或写盘——登记挂在插件本来就会发的 open-time catalog 读上；新会话路径
完全不变（label 公告仍优先，登记只预填）。两处未覆盖，均已知不修：① 无 label 的 one-shot
adopted 子会话（见上条「覆盖范围」），其 live 帧仍延后到 CAP；② 桥在"插件未 open 任何会话"的
窗口里先收到 adopted 子会话帧（例如插件刚起、宿主尚未重开会话，而子会话又在跑）——这些帧仍按旧
逻辑 hold，直到某次 open 的 catalog 读登记后释放。

**验证（离线）**：`harness/bridge-server-check.mjs` **77/77**（新增 5 条 adopted-child 用例：
hold 形状 0 帧 → 读 catalog 后 child-opened+status 释放、随后 turn/start 转发且只 announce 一次、
重复读 catalog 不重复登记/宣告、children 表幂等；再补 4 条钉登记语义：登记后 0 帧时 `opened`
保持 false（不提前 announce）、label/mode 传递与 cwd 回退（子会话取 server cwd、孙级继承父 entry
的 cwd）、archived 行不进 children、archived 行不被后续 catalog 读重新武装（帧仍 hold））。
变异：删掉 `subagents()` 里的登记循环 → **3 红**（登记+释放、turn/start 转发、children 幂等）；
登记即 announce → 2 红；丢 mode → 1 红；去掉 archived 跳过 → 2 红；均还原后 77/77。
`harness/subagent-check.cjs` 97/97 保留全绿；`plugin-build-check` 86；`plugin-check --self-test`
过；`tsc --noEmit` exit 0。改了桥已重生成内嵌桥
（`node paseo-plugin/scripts/generate-bridge-assets.mjs`），`bridge-assets-check` **2/2**。

**真机复验（待做，未验证）**：`paseo daemon restart`/插件 reload 后，用一个 reload 前就存在的
teammate 复用第二回合，WS 探针应看到 running→completed（此前全程 completed）；同场景再 spawn 一个
新 teammate 复用，行为不得回归。真机由主会话执行。

### 94. `todo_write([])` 清空待办被静默丢弃：原生任务清单/待办 pill 永久停在旧列表

**症状**：用户在 DSH 里让模型 `todo_write([])`（清空待办），模型确实照做了，但 Paseo 原生任务
清单 / 待办 pill 仍显示旧的 3 项，直到之后再写一次非空列表才变化。

**根因**：`paseo-plugin/server/timeline.ts` 的 `todoItems()` 末尾
`return items.length === 0 ? null : items` —— 空数组被折成 `null`，而调用处
（`tool/result` 分支）是 `if (items !== null) out.push(... #put({type:"todo", items}))`，
于是空列表事件从未发出。宿主的清空路径本来是通的：`packages/app/src/types/stream.ts`
`appendTodoList` 接收 empty，`stores/session-store.ts` `latestTasksFromStream` 取最新
`todo_list` 的 items、`updateAgentTasks` 在 `length === 0` 时删掉该 agent 的任务（pill 消失）。
即：宿主准备好了接收"清空"，插件却把清空信号当成"无内容可报"丢了——静默降级家族的又一例
（与 #58/#92/#93 同类：能力/信号在中间层被当成成功或不存在）。

**修法（最小改动）**：`todoItems()` 对「`input.todos` 是数组但过滤后为空」返回 `[]`，保留
「`input.todos` 不是数组 → `null`」的语义（非 todo_write 形状不误发）。调用处不变，空列表随
`items: []` 正常进 `#put`。函数注释写明空列表是宿主侧的**清空信号**，不得静默丢弃，并引用本条。
只改插件层，宿主无需改动。

**验证（离线）**：`harness/timeline-check.cjs` **239/239**（235 + 4 条：空列表发出
`type:"todo"` 且 items 为空、id 仍是 `todo:<callId>`、`todos` 非数组仍不发、非空列表照旧）。
变异：把 `return items` 改回 `items.length === 0 ? null : items` → **2 红 / 237**（两条空列表
断言，正落在缺陷语义上），还原后 239/239。`tsc --noEmit` exit 0；`plugin-build-check` 86；
`subagent-check` 97 不回归。

**真机复验（待做，未验证）**：reload 插件后对同一会话执行一次 `todo_write([])`，Paseo 原生任务
清单/待办 pill 上的旧项应消失（而不是等下一次非空写入）；随后再写非空列表应重新出现。真机由
主会话执行。

### 95. 没有后台任务却常驻「后台」pill：`paseo/jobs` 超时未归类为 terminal

**症状**（用户截图）：某个会话没有任何后台命令，composer 上却常驻「后台」pill；点开面板显示
「后台任务 / DeepSeek Harness did not answer paseo/jobs」。换个新会话就正常——坏的是那个会话
所连的旧桥/旧进程。

**桥侧核实**：本仓库的桥对未知 method **会回 error**——`handleRequest` 的
`default: throw new Error('unknown paseo bridge method: ' + method)` 从首个提交（2fc1c21）就存在
（当前 `dsh-bridge/lib/server.js:4133`）。因此 `#isUnknownBridgeMethodError` → `bridge_too_old`
那条路只覆盖「桥回 unknown method」；用户看到的是 15 s 的 **pending 超时**文案
（`dsh-process.ts:3212` 用 `NO_ANSWER_PREFIX` + method 生成），即那个旧桥**根本没应答**——
要么是更老/外来构建对不认识的 method 直接忽略（本仓库任何版本都不会这样，所以只能是更旧的
桥实现），要么共享 `dsh` 子进程被卡住。两种情况都不能靠"再轮询一次"变好。

**根因（两层）**：① `dsh-process.ts` 的 `jobs()` 只把「unknown method 错误」归成
`bridge_too_old`，超时异常原样抛出；provider 的 RPC 只能回 `request.failed`，客户端 catch 当
瞬时失败 → `available:false` 无 code；② 客户端 `jobsPillPresentation` 对 `available:false`
一律 `{visible:true, icon:"static"}`，于是无任务也常驻错误 pill，且按 4→8→16→30 s 重试风暴，
每次都重画错误面板。

**修法**：① `dsh-process.ts` 的 `jobs()` catch 增加 `#isBridgeTimeoutError(error, "paseo/jobs")`
（精确匹配 `NO_ANSWER_PREFIX + method`，不误伤其他 read 的超时）：命中后按进程单条 stderr
（`#warnedJobsUnresponsive` 锁存）并返回
`{ available:false, error:{ message: BRIDGE_UNRESPONSIVE_MESSAGE, code:"bridge_too_old" } }`。
复用 `bridge_too_old` 而不是新增 `bridge_unresponsive`：`JOB_ERROR_CODES` 是客户端与服务端
共同 parse 的 wire 契约（`shared/jobs.ts`），新增 code 要改共享枚举（本任务写域外）；而两者的
用户动作相同——reload 插件让内嵌桥重写。**取舍**：真正"活着只是慢"的桥也会被判 terminal（之后
该 agent 不再轮询）；可接受——4 s 轮询下一份慢答案没有价值，reload 是唯一可行动作。
② `client/jobs-polling.ts`：`jobsPillPresentation` 接收 `code`，`bridge_too_old` 环境错误返回
`visible:false`（静态 mark 留在隐藏槽位）；`rpc_failed` 仍 `visible:true`——保留「读不到 ≠ 没有」
的既定原则。**（2026-11-10 已反转，见 #97：任何失败答案都不再显示或保留 pill；「读不到 ≠ 没有」
改由「每 agent 每转移一条 console」+ popover 顶部 note 承担。）**`registry_missing` 属 terminal：控制器 `removeAgent("terminal")` 直接摘 pill 并只打
一条 console，不会走到呈现层（纯函数对它的 visible:true 只是兜底分支）；本改动是同一答案若被
发布时的呈现兜底。

**效果**：无任务会话不再常驻错误 pill；旧桥会话第一次轮询即被摘掉并打一条 `[dsh-paseo] jobs pill
disabled for …: this profile's bridge did not answer paseo/jobs …`，不再有 4 s 重试风暴；
明确 `rpc_failed` 的运行时错误仍显示错误 pill；`registry_missing` 为 terminal（摘 pill + 单条 console），不显示。

**验证（离线）**：`harness/jobs-poll-check.cjs` **152/152**（141 + 11：服务器归类源码钉 2 条、
呈现规则 6 条——`bridge_too_old` 隐藏 / `rpc_failed` 仍显示、`registry_missing` 纯函数可见（实际由控制器 terminal 摘除）/ predicate 正反，
控制器 3 条——超时答案只移除一次(单条 console)、无 timer、120 s 内重读次数仍为 1）。变异：
服务端把超时归类改回 rethrow → **2 红/150**（两条新源码钉）；客户端去掉 `bridge_too_old`
隐藏分支 → **1 红/151**（环境错误隐藏断言）；均还原后 152/152。`tsc --noEmit` exit 0；
`subagent-check` 97 不回归。

**真机复验（待做，未验证）**：reload 插件后，该无任务会话的「后台」pill 不应再常驻（旧桥
会话也不再显示错误面板）；有后台任务的会话应正常显示/计数。**恢复判断**：`paseo/jobs` 能否读通
取决于服务该会话的 DSH 子进程从哪份内嵌桥启动——插件 reload / daemon restart 会以新桥重写
profile 并换子进程，应恢复；仅重启 Paseo App 只重连客户端、不替换 daemon/插件进程里的旧桥，
jobs 功能不会自行恢复（但新客户端已隐藏 pill，不再常驻报错）。会话重开是否恢复，取决于它是否
重新绑定到新插件代的子进程。

**补充（2026-11-08 二次实测，修正首次超时即终态的误判；同日按第五次 reload 再调容忍次数）**：
832a9b4 的 jobs 超时归类上线后，第四次 reload 实测（plugin-process 14:23:45、dsh 14:24:15，
本会话 14:25:05 即 dsh 启动约 50 s）的**首次** `paseo/jobs` 轮询 15 s 超时就被判 terminal
`bridge_too_old`、jobs pill 被禁用；核对桥文件 236103B 与仓库源**逐字节一致**、含 `paseo/jobs`
两处，说明不是旧桥，而是长会话（2700+ 步历史）打开/重放期间桥不应答。第五次 reload
（plugin-process 14:51:25、dsh 14:51:39，HEAD 7e37d94）后同一会话重放期又是**连续 3 次** 15 s
超时、14:52:33 仍被判 terminal——3 次门槛不够。最终修法：`jobs()` 的连续超时计数
`JOBS_TIMEOUT_TOLERANCE = 8`——任何应答（含 `available:false` 的 registry 错误）清零；连续
第 1..8 次超时静默返回 `{available:true, jobs:[]}`（不写日志、不 terminal、客户端不进入错误
态）；连续第 9 次起才回到本节原来的 terminal `bridge_too_old` + 单次 latched stderr。
`DshProcess.jobs` 增加可选 `timeoutMs`（生产默认仍 15 s，测试传短值；与 `cancel` 的可选超时
同惯例）。

**代价（明确取舍）**：前 8 次超时会把「读不到」暂时表现为空列表——用户看不到错误 pill，也看不到
真实后台任务；这是为「桥活着、只是打开/重放窗口不应答」这一实测形状买的单。实际窗口 =
8×15s 请求 + 7×4s 轮询间隔 ≈ **148 s（约 2.5 分钟）**，覆盖 2700+ 步长历史重放。连续计数为
**进程级共享**（`DshProcess` 级，与共享桥一致：同一 dsh 子进程的所有会话共用一个计数，任一
次应答即清零）。第 9 次起与 #95 原行为一致（终态、单日志、pill 隐藏/禁用），真旧桥或真卡死
最终仍会被识别，不会永久静默。

**验证（补充）**：`harness/jobs-timeout-check.cjs` **9/9**（真实 `DshProcess` + 自生成假 `dsh`
子进程，用 `jobs(sessionId, 60ms)` 驱动）：前 8 次连续超时→`available:true, jobs:[]` 且 0 条
日志；成功应答后计数清零（再来两次仍被容忍）；第 9 次→`bridge_too_old` 且日志恰 1 条；第 10 次
不再重复日志；`available:false` registry 应答与 unknown-method 应答均清零计数。变异
`JOBS_TIMEOUT_TOLERANCE = 0`（首次即 terminal）→ **5 红/4**；还原后 9/9。`jobs-poll-check`
152/152 保留（客户端策略未动）。

### 96. 插件 reload 后 replace 报「active run cancellation was not acknowledged」：cancel ack 没有上限

**症状**：插件 reload 之后，同一个 agent 的 replace/发消息反复失败，报
`Cannot replace agent … active run cancellation was not acknowledged`；daemon 日志在 reload 后
（实测 12:36 reload 后的 12:51、13:34、13:57）反复出现
`Timed out interrupting session during cancel`。用户侧表现为 reload 后不能正常继续该会话。

**根因**：daemon 的 run 账本是**事件驱动**的——一个 run 只有收到 live terminal 事件才结算。
插件 reload 时 `DshSession.close()` 直接断开，运行中的回合没有任何 terminal；随后 replace 的
`cancelAgentRun` 调 `session.interrupt` 只等 2 s ack（`INTERRUPT_SESSION_TIMEOUT_MS=2000`），
而插件 `DshProcess.cancel` 的 bridge `session/cancel` 请求用传输默认 120 s——旧桥/不响应进程
永远不回时，ack 超时、run 仍未 settle，daemon 只能拒绝 replace（并打印上面两条日志）。宿主侧
不需要改：它后来还有自己的 2 s settlement 超时 force-cancel 兜底，缺的是插件把「本地回合已经
结束」这个 live 信号发出来。

**修法（插件侧，不碰宿主）**：
1. `session.ts` `interrupt()`：`INTERRUPT_ACK_TIMEOUT_MS = 1500` 用 `Promise.race` 包住
   `process.cancel()`（并把该预算传给 `DshProcess.cancel` 的可选 timeout）；超时或立即
   reject 时，若 `#turnId !== null` 就调用 `#cancelTurnLocally()` —— 发出与 live 回合完全
   相同 turnId 的 `session.turn canceled`、清空 turn 状态，然后**正常返回**（provider 回
   `request.completed`，不再 `request.failed`），并照旧清 pending permission 卡。没有打开
   回合时保留原来的抛出，不伪造 ack。
2. `session.ts` `close()`：在 `#closed = true` / 断开前，对运行中的回合先发同样的
   `session.turn canceled`——正常 plugin reload 也会结算当前 run。
3. `dsh-process.ts` `cancel(sessionId, timeoutMs?)`：可选超时，省略仍用 120 s 默认；**不 kill
   共享子进程**（会连坐同进程的其他会话）。没有实现「连续两次超时才 kill」——收益低、风险
   集中，留作已知边界。
4. `#completeTurn()`：`#turnId === null` 时清掉 `#turnEndState` 直接返回，迟到 `turn/end`
   不会再给下一回合染色；同一迟到事件也不再补发第二行 stats。

**风险/边界**：本地 canceled 是「我们不再追踪这个回合」的事实，桥若之后仍继续跑，daemon 的
2 s settlement 超时会再 force-cancel 一次；不 kill 子进程意味着真 wedged 的共享桥仍会影响其他
会话（与原现状一致，未新增连坐）。`interrupt` 在无回合时仍可抛错——那是真正的链路失败。

**验证（离线）**：`harness/steer-check.cjs` **34/34**（25 + 9：`cancel-hang` 下 <2 s 拿到
`request.completed`、`session/cancel` 恰一次、同 turnId canceled；释放后的迟到 `turn/end` 不产生
第二个终态；`cancel-reject` 同样兜底；`close()` 在断开前补发 canceled）。变异：把
`INTERRUPT_ACK_TIMEOUT_MS` 改回 120 s（等于去掉 1.5 s 兜底）→ **1 红/33**（hang 用例 30008 ms
才收到 completed）；去掉 `close()` 的补发 → **1 红/33**（close 用例 canceled=[]）。均还原后
34/34。`tsc --noEmit` exit 0；`subagent-check` 97 不回归；`plugin-build-check` 86；
`bridge-assets-check` 2/2（未改桥/资产）。

**真机复验（待做，未验证）**：长回合中 reload 插件后立刻 replace/发消息：不应再报
`active run cancellation was not acknowledged`，日志不再反复出现
`Timed out interrupting session during cancel`；被 reload 中断的回合在界面上应显示为 canceled
而不是一直 running。真机由主会话执行。

### 97. 后台任务 pill 失败态自造 pill、结算后复活：可见性只由 jobs 决定，失败只留一条日志

**症状（用户截图）**：composer 的「后台」pill 停在「1 个运行中」不下去；点开「后台任务」面板显示
`Stream end encountered`；有时它自己消失又自己回来。已按 #95 修过多次仍复发。

**实测取证（2026-11-10）**：
- **job 没有卡住（快照口径）**。取数方法与时间：2026-11-10T03:51:23+08:00，对该会话日志
  `~/.dsh/sessions/--home-yywl-apps-paseo-dsh--/b8936a98-…/session.v4.jsonl.zstd` 做
  `zstd -dc … | grep -c '"type":"job/registered"'`（同法数 `job/settled`）并按 jobId 求差：当时
  **registered 116 / settled 116 / 未结算 0**；结算延迟 p50 156 ms、max 64.4 s（那条 64 s 是一个
  后台 grep），cause 全为 `producer`。**这个文件在会话运行期间持续追加**：本轮复审另一次取数是
  151/149（即取数瞬间恰有 2 个 bash 在跑），说明数字随「当前有几个命令在执行」变化，不能当全量
  断言。但同一方法在多次取数里都**没有出现「命令早已结束、registry 仍 running」**的形状，所以
  截图里的「1 个运行中」在那一刻是**真实在跑的 job**，不是 registry 未结算，也不是旧快照。
- **`Stream end encountered` 在本机找不到产出点**：对 5 个代码根（本仓库、`@getpaseo/cli` dist、DSH 安装含
  `node_modules/@deepseek-ai`、`~/apps/paseo/packages`）`grep -rlF` 0 命中；3 份 ~10 MB daemon 日志、
  `~/.dsh/logs`、`paseo plugin logs dsh-paseo` 也是 0。**代码依据**：桥与 provider 的 jobs 错误文案一律
  带前缀（`dsh-bridge/lib/server.js:3551,3585`；`dsh-process.ts` 的 `BRIDGE_TOO_OLD_MESSAGE` /
  `BRIDGE_UNRESPONSIVE_MESSAGE`；`provider.ts:2318` 的兜底句），只有客户端 tick 的 catch
  （`agent-polling.ts:424-429`）会把 RPC 拒绝的 message 原样发布。**无前缀的这句话只能来自客户端侧的
  RPC/传输失败，不可能来自桥或 provider 的 jobs 应答**——这是推断（依据是前缀规则），确切产出点未找到
  （宿主 app bundle 不在本机）。

**根因（源码，三条叠加）**：
1. **失败被当成 jobs 状态发布**：读失败 → `agent-polling.ts:396-404`（transient）/`:424-429`（抛错）
   publish `available:false`；旧 `jobs-polling.ts:158-162` 把任何非 `bridge_too_old` 的
   `available:false` 画成 `visible:true`。传输失败没有 code → 按 transient 退避到 30 s
   （`agent-polling.ts:133-137`）→ 错误 pill 一直在。这是「不消失」。
2. **popover 用错误替换列表**：旧 `jobs-pill.tsx:414-422` 在 `!available` 时直接 return 一句错误文案，
   把上次已知的行藏掉。同一次 publish 又驱动 pill 的计数，于是两个界面互相矛盾
   （pill 记着上一份计数、sheet 显示传输错误）——截图的组合就是这条。这是「重复出现」的观感。
3. **容忍期伪造空表**：旧 `dsh-process.ts:2421-2429` 在 `JOBS_TIMEOUT_TOLERANCE` 窗口内返回
   `{available:true, jobs:[]}`，真实 job 在跑时也会先被隐藏，下个成功应答又出现（4 s 级闪烁）。

**修法**：
1. `jobs-polling.ts` `jobsPillPresentation`：**可见性只由 jobs 数据决定**。失败不再单独造 pill：携带的
   行里 0 live 就隐藏、有 live 就保留并计真实数；`bridge_too_old` 仍隐藏（#95 语义）；图标只在
   「不可读且 0 live」用基线静态 mark。
2. `jobs-polling.ts` 适配器：进入不可读状态时**每 agent 一条** `console`（恢复一条；终态与权限拒绝
   不补，因为摘 pill 那条日志已经写了）。这是「失败不再造 pill」之后唯一让它保持响亮的地方。
3. `jobs-pill.tsx` popover：失败时**顶部一行错误 + 下面保留上次已知行**，不再二选一。
4. `dsh-process.ts`：新增 `#lastJobs`（per session，仅 `available:true` 时更新，`detachSession` 清空），
   容忍期返回**上次可读列表**而不是伪造空表。
5. `shared/jobs.ts` 新增 `settleDownJobs`：已结算 id 不再被旧应答报成 running。**这是防御性单调化，
   不是已证根因**——DSH 一个 id 只结算一次，控制器的 in-flight + sequence 守卫已经挡掉被新轮询超越的
   旧应答，日志里没有出现「结算后又 running」。它只覆盖守卫看不到的路径（长会话重放的桥、重连后
   同一 agent 的第二个连接），保留是因为代价 4 行、而症状（job 结算后 pill 又回来）正是本 pill 出现过的
   状态发散形状。

**代价（明确取舍）**：① 0 live 且读失败时 UI 完全静默（无 pill、无 popover），只剩那条 console；
② 容忍窗口内已结算的 job 最多再挂 ~148 s（8 × 15 s 读 + 7 × 4 s 轮询），换来「不再假装没有任务」；
③ `#lastJobs` 只在可读应答时更新，`available:false` 不覆盖缓存。

**验证（离线，2026-11-10）**：`harness/jobs-poll-check.cjs` **203/203**（基线 152/152；+51 条：
呈现反转与失败携带 live 行、`settleDownJobs` 纯函数、控制器 path A「失败不造 pill」/path B
「结算后不复活」、失败态日志转移、popover 源码钉）。变异：恢复「失败即 visible」旧规则 →
**195/203，8 红**；`settleDownJobs` 不回放已结算行 → **198/203，5 红**（含端到端 path B）；
均还原后 202/202。`harness/jobs-timeout-check.cjs` **13/13**（原 9 条 + 携带列表/不覆盖/脱钩 4 条）。
`jobs-popover-check.cjs` 插件侧 154/154 离线（exit 2 INCOMPLETE）、161/161 带 `HOST_APP` 但宿主半仍
INCOMPLETE（`@/styles/density` 既有漂移）。`locale-check` 766/766。`tsc --noEmit` exit 0。

**未验证**：真机 UI 与 plugin reload（按约束未做，重载要用户同意）；`Stream end encountered` 的确切
产出点；截图里的计数文本不是本插件 pill 能渲染的（本插件 trigger 恒为「后台」，`locale.ts` 的
`jobs.pillLabel`，代码里没有触发计数），DSH 原生 jobs pill 才有「N 个后台任务运行中」——若截图属
DSH 原生 UI，则该错误文案在 DSH 侧，插件兜底不覆盖。

**边界**：`provider.ts:2337`「本进程没有该 agent 的连接 → `available:true, jobs:[]`」在重连/插件代际
切换的窗口里仍可能短暂隐藏真实 job；客户端无法区分「真没有」与「看不到」，要修得在 provider 侧加
判别字段（本轮写域外）。

### 98. composer 选项搬去 `controls`/`providerOptions` 后，旧 `settings` 通道的任何一半都会静默失效

**现象（Paseo 0.16 适配，2026-11-11）**：0.16 把 `ProviderConfigState` 里"控件 + 值"一体的 `settings`
数组拆成 `controls`（只描述哪些 key 有控件，**不含值**）与 `providerOptions`（已提交的值）；
`ProviderConfigChanges` 里读 `providerOptions`，旧 `settings` 只作为兼容字段在宿主侧仍被填充。这不是
可选升级：宿主 `readPluginOptionState`（`dist/server/server/agent/plugin-provider.js` 的
`plugin-provider-options.js`）一旦看到 `controls` 或 `providerOptions` 存在，就不再走 legacy 分支，
`applyOptions` 只往 `providerOptions` 里塞值——**只报 `settings` 的插件，控件还在、值永远回不来**。

**为什么难发现**：三处都可以"编译通过、界面还在"地坏掉，且形状各不相同——
1. 只把 `settings` 改名成 `controls` 但**没有发布值**：控件照旧渲染，但 `selectedChoice()` 找不到
   `options[key]` 就退回 `defaultValue ?? null`，下拉框显示空白（不报错）；
2. 只发布 `providerOptions` **不发布 `controls`**：值在、但没有任何一行可点（功能整块消失）；
3. 写入端仍读 `changes.settings`：因为插件**自己**报了 `controls`，宿主不会再填这个字段，用户的每次
   切换都是空操作，宿主 `commitOptions` 还会把旧值当"已提交"重新发一遍——看上去像"点了不生效"。

**修法**：`session.ts` 的 `configState()` 一次产出成对的两半（`controls` 只带 label/description/
choices，值只放 `providerOptions`），`configure()` 只读 `changes.providerOptions`；旧 `settings` 路径
整条删除，不做双轨（双轨时宿主按 legacy 读、值走另一条，语义会分叉）。preset/permission 都是
"Dsh 运行时状态的镜像"而不是本插件自己的默认值，所以上游语义的 `null`（回到 provider 默认）在这里
没有可清的对象：跳过 + 一行 daemon stderr，随后重发的 config 把运行时值顶回控件。

**验证（离线，2026-11-11）**：`harness/settings-passthrough-check.cjs` **67/67**（原 64 条改成读
`controls`+`providerOptions`，并新增"状态里不得再有 `settings` 数组"与 `null` 不写/只 log 两条）；
`harness/plugin-check.cjs` 的 preset/permission/DSH 开关判据同步改读新形态后真机段全绿。

**未验证/边界**：`plugin-check.cjs` 真机段的 preset 与 permission 仍是"镜像值"证明，不能证明宿主
`options_changed` 事件在 UI 上的回弹动画；`choices[].description`（0.16 新增）有意未使用，避免把
未翻译的运行时文案塞进菜单。


## 第二十六轮：Paseo 0.16 的按 agent 身份 env（2026-11-11）

### 99. 共享子进程带着首会话的 agent 身份：跨 workspace 会话每次弹「环境变量未生效」，CLI 还会挂到错 agent/workspace

**现象（Paseo 0.16 真机）**：同一个 provider 连接里从第二个 workspace 打开会话时，时间线每次都出一条
「会话环境变量未生效：PASEO_WORKSPACE_ID 与共享 DSH 进程启动时的环境不同……」。同时（按 CLI 源码，
未单独做副作用探针）：后续会话经 bash 调 Paseo CLI 时，心跳/子 agent 会挂到首个会话的 agent、建到
首个会话的 workspace——共享进程的 env 只有首个会话的值。

**根因**：0.16 的宿主给每个 open 注入 `agentIdentityEnv`（`dist/server/server/agent/agent-manager.js`：
`{PASEO_AGENT_ID, PASEO_AGENT_CWD, PASEO_WORKSPACE_ID?}`，workspace 键仅当 agent 属于 workspace 时
才有）。插件一个连接共用一个 `dsh` 子进程，env 只在 spawn 时定一次；`#warnEnvDiffers` 当时只豁免
前两个键，于是 workspace 键的差异被当成"环境没生效"报出来。更深的隐患在 spawn 侧：进程 env 带着首
会话的三个键，错的值比没有更糟，且失败不响亮。

**修法**：`server/dsh-process.ts` 用一个 `AGENT_IDENTITY_ENV_KEYS` 常量收三键；`provider.ts` 的
`#warnEnvDiffers` 用它豁免（只报键名、不报值）；`DshProcess.start()` 在组装 spawn env 后把三键
**全部删除**（不是保留首会话的旧值）。两条依据都按包内相对路径记：

- 上游 OpenCode v2 适配器同样让三键**不进共享服务进程**：`providers/opencode/v2/configuration.js`
  的 `V2_SESSION_ENV_KEYS` 正好是这三个、按会话走 `session.environment`；`v2/runtime.js` 对共享
  服务上的进程级 env 覆盖直接抛错。DSH 没有能设非 `DSH_*` 名字的 per-session env 通道
  （`dsh-shell-env` 的 `ctx.shellEnv` 只服务 `DSH_*`），能做到的等价物就是"不放进共享进程"。
- `paseo` CLI 在 shell 里读它们：`dist/utils/caller-agent.js` 用 `PASEO_AGENT_ID` 认调用方，
  `dist/commands/agent/run.js` 用 `PASEO_WORKSPACE_ID` 当默认 workspace。缺失时**不会**静默沿用
  首个会话的身份，而是按"没有调用方"处理，三处行为各不相同：`heartbeat` 子命令的
  `requireCallerAgentId()` 直接报错「Heartbeat commands must run inside a Paseo agent」；
  `agent send` 的 `sourceAgentId` 为空，消息不带发件人，`activeTurnBehavior` 默认从 steer 变
  interrupt（行为差异，不报错）；`agent run` 建顶层 agent，未传 `--workspace` 时新建 workspace
  并打印 Tip「pass --workspace <id> (or set PASEO_WORKSPACE_ID)」。注意 CLI 没有调用方参数。
  已 grep 插件与桥自身：没有任何代码读子进程的这三个键（`provider.ts` 只读 open 的
  `config.env`）。

**后续（2026-11-11，P1+P2+P3 落地）**：身份不再只"剔除"，而是按会话投递——插件 open 时把
`config.env` 三键经 `attachSession` → `initialize.identity` 交给桥，桥按 DSH session id 存表（子会话
沿 `children.parentId` 继承父身份）；桥用公开 `ctx.shellEnv.register` 贡献 `DSH_PASEO_AGENT_ID` /
`DSH_PASEO_AGENT_CWD` / `DSH_PASEO_WORKSPACE_ID`，resolve 按 `execution.agent.session.header.id`
查表、查不到返回 `{}`（不回落）；共享 dsh 的 spawn env 加 `BASH_ENV=<脚本>`，脚本在
`$DSH_HOME/paseo/bash-env/`（不能放 /tmp：沙箱 tmpfs 会盖住），只在对应 `DSH_PASEO_*` 存在时
export，并把用户原有 BASH_ENV 放末尾 source。覆盖：模型 bash、后台任务、沙箱里 `PASEO_*` 是本会话
的值；持久 shell、侧栏终端、`run_code` 的 `process.env` 里没有（DSH 无这些通道的 per-session env
注入点）。验证：`harness/identity-env-check.mjs` 17/17、`harness/identity-live-check.mjs` 7/7
（两 agent 同一子进程各自取值、后台 job、sandbox、无身份负例）、multi-session 46/46、
plugin-check 40/40；变异「resolve 回落首会话 / 脚本无条件导出 / 不剔除 spawn 三键」均红。

**验证（离线，2026-11-11）**：`harness/multi-session-check.mjs` **46/46**（新增：同日 cwd 不同
workspace 不告警；spawn 出去的子进程 env 里三键皆无——用一层 wrapper 记录子进程真实 env，正对照是
一个普通会话键确实生效，证明剔除是选择性的）。变异都红：去掉 workspace 豁免 → 3 条红；恢复任一
身份键（`PASEO_AGENT_ID` / `PASEO_AGENT_CWD` / `PASEO_WORKSPACE_ID` 各做一次）→ 对应那条红。
`npx tsc --noEmit` 0 错。

**未验证/边界**：P1/P2/P3 只在一次性 DSH_HOME + 直连插件的真机检查里验证过（7/7），没有在
running daemon / 真实 Paseo UI 上复验；持久 shell、侧栏终端、`run_code` 的 `process.env` 里没有
`PASEO_*`，是设计边界不是回归。首会话**其它** env 仍是进程级生效，README 那段保留；身份三键走
P1/P2/P3 的按会话通道。

## 第二十七轮：插件重载切在半路，旧共享 dsh 还占着 profile 的固定端口（2026-11-11）

**现象**：`paseo plugin reload dsh-paseo` 后几秒内首个会话 open 失败，DSH 报
`listen EADDRINUSE <host>:<port>`、`webserver (required)` 未激活、共享 dsh `exit code 1`；
数秒后重试成功。profile 的 `webserver` 端口是用户故意固定的（书签/Cookie 复用），不能改成 0。

**根因（两段，都有 file:line）**：

1. **宿主给插件进程的关机预算是 2 s**，而插件自己的 teardown 上界更大。
   `@getpaseo/server`（0.16.0-beta.1，`dist/server/server/plugins/runtime.js`）：
   `SOFT_SHUTDOWN_TIMEOUT_MS = 2000`（`:20`），`stopPlugin()`（`:1056`）先
   `await send(child, {type:"shutdown"})`（`:1077`，`send()` 在 `:126` 只等**写出**、不等插件
   真正关完），随后 `:1080-1085` 的 `forceTimer` 在 2000 ms 发 SIGTERM、再 2000 ms SIGKILL；
   reload 是「先 stop 后 start」串行（`startPlugin` `:167`、`stopPluginById` `:209`）。
   插件侧的预算：`SESSION_CLOSE_TIMEOUT_MS = 10_000`（`dsh-process.ts:604`，逐会话关闭）+
   `pooled.shutdown()` 的 5 s（`dsh-process.ts:3471` 的 `#request("shutdown", {}, 5000)`）+
   `waitForExit(RELEASE_TIMEOUT_MS = 5_000)`（`provider.ts`）。也就是说**旧插件进程很容易在
   `close()` 里被 SIGTERM 切掉，它的 `#shutdownPool()` 还没轮到那个共享 dsh**。
2. **共享 dsh 是另一个 OS 进程，池里的记账看不见它**。旧插件进程一死，dsh 的 stdin 管道写端
   关闭 → DSH 的 `exitOnStdinEnd`（`@deepseek-ai/dsh-cmdline`）走自己的优雅退出：先
   `shutdown` 帧（`dsh-bridge/lib/index.js:170` 的 `setImmediate(() => disposeAndExit(0))`）/
   `rootFiber.dispose()`，**期间 profile 的 `webserver` 一直 listen 着**。宿主此时已经起了新的
   插件进程，它 open 的第一个会话 spawn 出新 dsh，新 dsh 在 profile 启动阶段 `listen` 撞上旧
   进程的端口 → `webserver (required)` 未激活 → exit 1。几秒后旧进程退完，重试才成功。

**实测（一次性 DSH_HOME、克隆 profile、端口改成固定非 0）**：

- 空闲 dsh 单条退出路径都很快：`shutdown` 帧 / SIGTERM / 父进程被杀后 stdin EOF 三条都是
  **端口 ~52 ms 释放、进程 ~230 ms 消失**（E1/E2）。所以「旧 dsh 还占着端口」只可能发生在
  **有活会话**时：真实 reload 里旧 dsh 拿到 EOF 后要收尾在飞的回合，退出时间 ~2.3 s（与
  会话数关系不大：1 个和 5 个都测到 ~2.29 s），而它拿到端口到新 dsh 启动到 listen 需要
  **~4.1 s**（dark start）。两个数同一个量级——**是否撞上取决于本机的 boot 时间**，这正是
  「偶发、几秒后重试就好」的来源；真机上报那次的旧 dsh 显然活了更久（在飞回合/更多会话）。
- 修前：旧 dsh 活着占端口时，新进程照样 spawn 新 dsh，新 dsh 拿到 **真实**
  `listen EADDRINUSE: address already in use 127.0.0.1:<port>` + `webserver (required)` + exit 1
  （`harness/reload-port-race-live.mjs --mode=port`，在 HEAD 源码的副本上跑）。
- 修后：同一条命令下新进程**等**旧 dsh 退出再 spawn，open 成功；日志有
  `waited <N> ms for the previous plugin process's shared dsh (pid …) to exit`。

**修法**：`$DSH_HOME/paseo/shared-dsh.json` 记录共享 dsh（pid + 启动身份 + profile + 命令行），
spawn 前有界等待（默认 10 s，`DSH_PASEO_SHARED_DSH_WAIT_MS` 可覆盖），超时**响亮失败并报 pid**，
不静默杀别人的进程；记录在 spawn 的同一 tick 写入（`DshProcess` 新 `onSpawned` 回调），子进程退出
/正常关机后按 pid 守卫清掉。三个细节是这轮的坑：

- **pid 不是身份**：`/proc/<pid>/stat` 第 22 字段（starttime，Linux）/ `ps -o lstart=`（macOS）
  作为启动身份，与记录不符就是 pid 复用——否则一个复用的 pid 会让新进程白等满 10 s 再报错。
- **可执行文件名不能比**：真 `dsh` 是 shebang 脚本，进程 cmdline 是
  `node /path/bin/dsh --profile paseo`；拿 `basename(cmdline[0])` 和记录的二进制比会把每个真
  子进程判成"别人的"，等于关掉等待。用 `--profile <name>` + 启动身份两件事判定。
- **进程内还有一层**：同一个插件进程可以有多个 provider 连接（harness 会开第二个，SDK 不承诺
  一次只有一个），各自一个池。所以按 pid 只记一个 **`SERVING_SHARED_DSH`**（真正被读的）：
  **别的活连接正在 serving 的 child 不等**（那是它自己的端口，等它会把那个连接卡死）；
  **本进程正在退役的 child** 不需要第二个集合——记录里的 `ownerPid === process.pid` 已经让
  `reclaimPreviousSharedDsh` 走"只等不杀"的分支（池自己关它、并且已经等过它）。

**验证**：`harness/reload-port-race-check.mjs` **51/51**（首版 28/28，补分级回收后 41/41，verify4 收口后 49/49，verify5 收口后 51/51；变异：去掉等待 21/28、去掉启动身份校验
26/28 均红）；`node harness/reload-port-race-live.mjs --mode=port` 修前 EADDRINUSE / 修后成功；
`npx tsc --noEmit` 0 错；`bridge-assets-check` 2/2、`harness-gates-check` 52/52、
`settings-passthrough-check` 71/71、`fake-bridge-multi-check` 23/23、`plugin-check` 真实回合 40/40。

**补记（同日）：分级回收，而不是干等 10 秒。** 用户的第二个要求是"别让重载白等十秒"，于是
spawn 前的等待改成分级（`shared-dsh-record.ts` 的 `reclaimPreviousSharedDsh`）：
① 先给 **3 s** 让它自己退（真机常见的 2.29 s 就在这一档，普通 reload 全程不碰信号）；
② 仍在 → **SIGTERM**（这是 DSH 自己的退出路径 `exitOnStdinEnd`/`disposeAndExit`，会话日志会被
flush，回收后的会话仍能正常读）→ 再等 **2 s**；
③ 仍在 → **SIGKILL** → 再等 **3 s**；④ 仍不退 → 报错含 pid。
每一步一条 stderr 行（pid + 走到哪一级）。**动手前必须"已核实"**：记录里的 pid + 启动身份 +
`--profile` + `home`/`profile` 都对得上，**且记录的属主插件进程已不在**；属主还活着（同进程的
兄弟连接 / 本进程正在退役的 child）或身份核实不了，就**只等不杀**，超时照旧响亮失败（错误文案
分别是"still owned by a running plugin process"与"could not be confirmed"）。这也是拿活人
（别的程序 / 别的 daemon）开刀的唯一边界。

**补记（同日，verify4 P2-1/P3-1/P3-2 收口）**：
（P2-1）记录**按 profile 分文件**——`$DSH_HOME/paseo/shared-dsh.<safe-profile>.json`（profile 名里
非 `[A-Za-z0-9._-]` 的字符换成 `_`，空/点号开头退成 `default`，不会变成路径穿越）。另一个
profile 下的 dsh 是**另一套 DSH 运行时**（自己的 bundle、会话和端口），所以
`reclaimPreviousSharedDsh` 见到 profile 不匹配的记录直接返回 `foreign`：**不等、不杀**，provider 只
打一行日志。这条比"按 home 分文件"更要紧：同一个 `$DSH_HOME` 下两个 profile 共用过一个记录文件，
谁先写谁赢。
（P3-1）`RETIRING_SHARED_DSH` 集合**只写不读**，已删除；同一进程里正在退役的 child 由记录的
`ownerPid === process.pid` 覆盖（只等不杀），不需要第二个真相源。`SERVING_SHARED_DSH` 是唯一被读的
登记：它豁免"别的活连接正在 serving 的 child"，避免把一个活跃连接卡在别人的端口上。
（P3-2）`classifyRecordedChild` 改成**三态**：`match` / `mismatch` / `unknown`。身份和 cmdline
**都读不到**时不再当成"自己的"（旧实现 `return true`），而是 `unknown`：等，但**永不发信号**，
超时按 `verified:false` 报出来。判据是"只有读得到且相符才算 match，任一读得到且不符就是
mismatch，其余 unknown"——把无法核实当成自己的，等于允许模块去杀一个它证明不了的进程。

**补记（同日）：`DSH_PASEO_*` 是第二条身份泄漏路径（多会话检查 43/49 的真实成因）。**
每会话身份上线后，桥按执行把身份发布成 `DSH_PASEO_AGENT_ID`/`_AGENT_CWD`/`_WORKSPACE_ID`，
而插件给子进程的 `BASH_ENV` 脚本（`identity-env.ts`）就是把这些映射回 `PASEO_*`。原来的
spawn env 只删了三个 `PASEO_*` 键，`DSH_PASEO_*` 原样传下去 —— 于是任何**从 DSH shell 里起的**
插件/嵌套 dsh（或检查脚本的 bash wrapper）一启动 bash，就把**外层会话**的身份重新导出成
`PASEO_AGENT_ID`。`harness/multi-session-check.mjs` 里那条 43/49（当时 49 条）就是它，不是"环境相关"：
从 Paseo agent 的 shell 里跑必然红。修法是同处新增 `DSH_AGENT_IDENTITY_ENV_KEYS`（由
`AGENT_IDENTITY_ENV_KEYS` 派生，`DSH_` 前缀，两表不会漂）并在 spawn env 里一并删除；
`DSH_PASEO_PROFILE`/`_LANG`/harness 旋钮不是身份，保留。检查里补了三键断言（父进程 env 带
`DSH_PASEO_*` 时子进程两者都不许有），**去掉剔除即红**：43/49 → **49/49**。

**验证（补记）**：`harness/reload-port-race-check.mjs` **41/41**（新增：3 s 内自退不碰信号、
忽略 SIGTERM→SIGKILL、SIGTERM 即退→不升到 SIGKILL、pid 复用不杀、属主仍活不杀；变异
「跳过身份核实直接杀」39/41、「跳过 SIGTERM 直接 SIGKILL」38/41 均红）；
`harness/multi-session-check.mjs` **49/49**（同一条命令，在带 `DSH_PASEO_*` 的 shell 里）；
`identity-env-check.mjs` 17/17、`harness-gates-check.mjs` 52/52、`tsc --noEmit` 0。
真机：`reload-port-race-live.mjs --mode=port --keep-holder` → 3.0 s 后发 SIGTERM、201 ms 后旧
dsh 退出、新会话打开成功（日志两行都在）。

**未验证/边界**：没有在 running daemon 上真机 reload 复验（任务书禁止）；
记录按 `$DSH_HOME` + **profile 分别成文件**（`shared-dsh.<profile>.json`，profile 名已安全化），
不同 profile / 不同 home 的部署不会互相等待或互相回收；旧插件进程若在写入记录
之前就死（spawn 与写记录之间），下一个进程无从得知——这个窗口是同一 tick 内，实际不可观测；
`SIGKILL` 那一级不会 flush 会话日志，那一级之后的会话可能需要 replay（日志行里写明了）。

## 第二十八轮：新建会话的打开时间——catalog 磁盘缓存（2026-11-11）

**症状**：用户感觉"新建 DSH 会话慢"。拆开看（一次性 DSH_HOME、真实 profile、`env -u DSH_HOME`，
3 次取中位数）：冷启动首个 open **9230 ms**（第二次 4828 ms），reload 后首个 open **12219 ms**
（其中回收 3223 ms，孤儿不退的最坏形状）。差值的 4402 ms 就是**冷 catalog probe**：`#open` 里
`this.#display ?? (await loadCatalog(config.cwd))`（`provider.ts:1818`）先 await 一次 catalog 读，
而 `loadCatalog` 为读一次模型列表**另起一个整profile 的 dsh**（`probeProcess`，`initializeRoute:false`），
它的冷启动和共享子进程的冷启动同量级；`#display` 只是**每连接**缓存，Reload = 新进程 = 冷缓存。

**修法**：新增 `server/catalog-cache.ts`，把 catalog 按 (home, profile, cwd) 落到
`$DSH_HOME/paseo/catalog/<digest>.json`，`loadCatalog` 在内存未命中后先读它。两条铁律防止它变成
"永久的空模型菜单"或"升级后还在用旧 catalog"：

1. **空 model 列表永远不写**（FIELD-NOTES 第 58 条：0.2.1 的 catalog 是异步物化的，启动瞬间读到 0
   不是事实）；读回时也再查一次非空。
2. **每次读都重新核指纹**：`dsh --version` + profile 组成文件（`cordis.yml` / `cordis.patch.yml` /
   `package.json` / pnpm 锁与 workspace）**内容哈希** + 凭据文件 stat；超 24 h 也作废。

**坑（第一次没生效）**：指纹最初用 **mtime**，结果 reload 后永远不命中——插件自己的
`ensurePaseoProfile()` **每次加载都重写 `cordis.yml`**，mtime 必然变化。改成**内容哈希**后命中；
内容哈希对"插件改写但字节相同"免疫，对真实配置改动仍敏感。

**收益（同机、3 次中位数）**：reload 后首个 open **12219 → 8467 ms**（−3752 ms，−30.7%）；
冷启动首开仍 8930 ms（首次没有缓存可读，符合预期）；稳态（同一连接第二个 open）4631 ms（与之前
4828 同量级，本来就只受共享子进程冷启动影响）。**没有做的**：① 把共享 dsh 的启动与 catalog 读并行
（route 解析需要 `display.fallbackRoute`，要先知道 catalog——真要做就得让共享子进程先以无 route
启动、之后补 initialize，改动大且会动 route 校验时机）；② 插件加载时预热共享 dsh（常驻约 550 MB，
且改变"无会话时延迟关闭"的语义——只作建议）；③ 缩短回收的 3 s 自退窗口：实测真机自退 2.29 s，
窗口只在"更慢的孤儿"上才多等，而 SIGTERM 打断进行中的 EOF 优雅退出会走
`createProcessShutdown.interrupt` 的 `forceExitOnce`（立即 process.exit，不再 flush）——省下的
最多 0.7 s 换日志不完整，不做。

**验证**：`harness/catalog-cache-check.mjs` **12/12**（新增磁盘层 7 条 + 集成 3 条：新进程回答
catalog 且不再 spawn probe；截断/形状不对的条目当未命中、回退 probe 且 open 仍成功——条目是**不可信
输入**，`#open` 用的 `models`/`fallbackRoute`/`defaults.modes` 要做形状校验，否则会在 open 深处抛
`TypeError`；变异「只写不读」9/10 红、「去掉形状校验」10/12 红）；reload-port-race 49/49、multi-session 49/49、
identity-env 17/17、harness-gates 52/52、bridge-assets 2/2、plugin-check 真实回合 40/40、tsc 0。

## 第二十九轮：插件加载时预热共享 dsh（2026-11-12）

### 100. 打开 dsh 会话/子代理卡在子进程冷启动上：首个 open 要等它 23 s，现在改成插件加载就开始起

**现象（用户报）**：打开 dsh 的子代理会一直卡在打开中，必须重启 App 才能再打开数据；同一时刻 team
成员那条路径正常。

**取证（`/tmp/paseo-dsh-orch/new-session-slow.md`，2026-11-12，daemon 12:02–12:36 日志）**：热态新建
会话 **1106 / 1107 / 1194 ms**，与 11-11 两代日志持平——慢的不是"新建会话"这段本身。慢的是共享
子进程的**冷启动**：spawn 12:02:49.659 → `listening` 12:02:58.075（**+8.4 s**）→ 对外可用
12:03:12.848（**+23.2 s**），而首批会话 12:03:19–12:03:22 的 `agent.provider_subagents.list.request`
是 **30.1 / 30.1 / 31.8 / 31.8 / 33.6 s**、`list_commands_request` 3.8 s、`provider.controls.list.request`
4.4 s：**20 个会话的 open 全排在同一个单线程进程的冷启动后面**。子代理重放（`SUBAGENT_REPLAY_READY_BUDGET_MS
= 4 s`，`provider.ts:208`）当天 6 次触顶全部落在这个窗口里——不是重放本身慢，是它挤在冷启动里。

**根因**：`createDshProvider().connect()`（`provider.ts:2875`）只建 `DshConnection`，**不 spawn**；
唯一的 spawn 入口 `#acquirePoolProcess`（`:816`）只在第一个会话 open 时才被调用。所以"插件加载后
第一次打开会话"永远付一次整台 `dsh` 的冷启动，而用户正好在等那一次点击。Paseo 今天更是
**02:16:14 加载插件、直到 12:02:49 首次 open 才 spawn**——插件进程活了 10 小时才起子进程。

**修法**（`paseo-plugin/server/provider.ts`）：

1. `connect()` 里 `connection.prewarmSharedDsh()`：**不 await**（connect 不能被一次 profile 启动
   拖住）。预热走与 open 同一条 `#ensurePoolProcess`（原 `#acquirePoolProcess` 拆出来的 spawn 去重
   段），复用 `#poolSpawn`：首个 open 若正好撞上预热在飞，会**加入**它而不是再 spawn 一个。
2. 预热 route 来自 **profile 默认路由**，不硬编码任何 provider/model：新增
   `catalog-cache.ts#readAnyCatalogCache`，从磁盘 catalog 缓存（任意 cwd 条目，catalog 本来就是
   profile 级）取 `fallbackRoute`，指纹照常重核。**冷缓存不读**：读冷 catalog 会 spawn 一个探测进程、
   再启动一整台 profile，那正是预热想省掉的开销，而且会让现有 8 个按 spawn 次数断言的检查全部失真。
   冷缓存 → 一行 stderr + 交给首个 open（首开后缓存就有了，下一次插件加载即可预热）。
3. **常驻**：最后一个 claim 归还不再启动 5 s 退役（删掉 `POOL_RELEASE_GRACE_MS`、`#poolReleaseTimer`、
   `#cancelPoolRelease`）。`close()` 仍走 `#shutdownPool()` 完整关掉。`:160` 那条"reopen 不能撞上旧子
   进程日志写锁"的约束由 `RELEASE_TIMEOUT_MS`（teardown 等它退出）与跨进程记录
   （`shared-dsh-record.ts`）继续兜住——teardown 现在是**唯一**会退役 child 的路径。
4. **env 判据先查后做**：宿主 `CreateAgentOptions.env` 是可选，只有显式覆盖才传
   （`agent-manager.js` `launchEnv` 注释："explicit launch overrides"）；本机 **1726 份真实 agent
   记录里 `launchEnv` 命中 0 份**，正常 open 的 `config.env` 只有 `agentIdentityEnv` 注入的三键，
   而三键本来就被 `dsh-process.ts` 在 spawn 前删掉。所以**空 env 预热与首个会话 spawn 等价**。
   例外兜底：若首个会话的 `config.env` 真的带了非身份键，且预热 child **尚无 claim**，则把它退役并按
   该会话的 env 重新 spawn（`#retireUnusedPrewarmFor`）——老契约"首个会话定义进程 env"因此不破；
   已服务过会话后的差异仍然只告警不重 spawn。
5. **失败要响亮、不致命**：spawn 失败 / 孤儿回收超时 / catalog 读不到 / 无缓存，各一行 stderr，
   `connect()` 照常返回；**不把失败记成"已就绪"**，下一个 open 走原 spawn 路径并照原样把错误报给用户。
   子进程意外退出保持现状（下次 open 再 spawn，无自动重启循环）。

**取舍（用户已定）**：常驻一个 `dsh` 子进程（实测约 550 MB 常驻内存，见第二十七轮 ②的估算）换掉
"插件加载后首次 open 的 23 s 冷启动"。冷启动本身的耗时没变，只是挪到了没人等待的加载阶段。

**验证（离线，2026-11-12）**：新增 `harness/pool-prewarm-check.mjs` **39/39**（假 `dsh` + 一次性
`DSH_HOME`，自己编译）：a) connect 后无会话已 spawn 一次且 `poolClaimCount` 仍为 0（预热不持 claim）；
b) 首个 open 复用该 pid（会话自己的 `initialize` 帧带那个 pid）、零二次 spawn；open 与预热在飞的碰撞
下也只 spawn 一次（假桥把 `initialize` 停在 `DSH_FAKE_HOLD_METHOD`）；c) 最后一个会话关闭后 **6.5 s**
子进程仍在、没有 `shutdown` 帧、下一个 open 复用同一 pid；d) `close()` 后子进程退出且收到 `shutdown`
帧；e) 预热失败（`failopen`）时 connect 成功、stderr 有说明、随后 open 重新 spawn 并报错；
f) 预热的 `initialize` 带的是缓存里的 `fallbackRoute`（`cache-lane/cache-default-model`）；g) 无 catalog
缓存时不 spawn、不起探测进程、一行 stderr；h) 只带三个身份键的 env **不触发**退役；i) 首次 open 带非身份
键时走 `#retireUnusedPrewarmFor`——**恰好多 1 次 spawn**、新 pid ≠ 旧 pid、新 child 的 spawn env 真有该键、
仍无三身份键、旧 child 收到 `shutdown` 且已退出、stderr 那行点名旧 pid 与该键、且这次 open 无 env 告警
（wrapper 记录子进程实际 env，正对照是身份键仍被剔除）。**变异：去掉预热调用 → 14 红（a/b 全灭）；恢复
5 s 退役 → 3 红（c 三条）；去掉 `#retireUnusedPrewarmFor` 调用 → 6 红（h/i 那节）**，均记录后还原。同时全绿：`tsc --noEmit` 0、`plugin-build-check` 86/86、
`multi-session-check` 49/49、`reload-port-race-check` 51/51、`identity-env-check` 17/17、
`catalog-cache-check` 12/12、`harness-gates-check`、`bridge-assets-check`、`plugin-check --self-test`
与真实回合、`shared-process-cwd-check`、`concurrent-open-check`、`revert-check`。

**未验证/边界**：① 没有在 running daemon / 真 Paseo UI 上复验"插件加载即预热"（任务书禁止 reload
与重启 daemon），真机收益（首开是否从 23 s 级降到 1 s 级）待用户测试确认；② 子代理重放 4 s 预算
本身没动——预热只把冷启动挪出窗口，重放超时是否还会触发要看真机（今天 6 次触顶都在冷启动窗口内，
推断会大幅减少，未实测）；③ 冷 catalog 缓存的 profile（升级/换 key 后首次加载）不预热，仍付一次
冷启动，这是 deliberate 的取舍（见修法 2）；④ 常驻内存按第二十七轮的约 550 MB 估算，未在本次任务里
重新测量。

## 第三十轮：DSH 0.2.2-rc.1 → 0.2.2-rc.3 跟版——团队投影换代（2026-11-14）

### 101. `agentTeam` 投影换代与 `waitForChildren` 改名：不跟版就是团队 pill 永久不出现、撤回的委派等待静默变 no-op

**上游变化**（两个都在 rc.2，rc.3 无增量）：

1. `dsh-experimental-agent-team` 整个被 `dsh-agent-team` 取代。它的 `TeamProjection` 从
   `{members, tasks, failure?}` 改成 `{enabled, tasks, failure?}`，`members`/`TeamMemberProjection`
   整体删除，包自己的投影注释写明「Current subagents are supplied separately by the existing
   `subagentCatalog` projection」（`dsh-agent-team/lib/types/projection.d.ts`）。当前子代理不再有
   `phase`（`TeamMemberPhase` 只留给历史 `team/member` 记录），任务视图新增 `ownerId`，`team_task_*`
   的工具输出把负责人从 `ownerName` 改名为 `owner`。同一版本 base 默认组合 `agent-team` + `tool-agent-team`。
2. `dsh-subagent` 的公开服务方法 `waitForChildren(parent)` 改名 `waitForTreeWork(root)`
   （`dsh-subagent/lib/types/index.d.ts`，语义从「委派父的直接子」扩到「子代理树的根」）。

**失效形状**（这是本条要记的教训）：

- 插件这边 `shared/team.ts` 的 Zod 把 `members` 当必填，rc.3 的视图 `safeParse` 必失败 →
  `provider.readAgentTeam` 报 `rpc_failed`。那是**瞬态**码，客户端按设计「保留上一块看板」重试：
  老会话还留着上一块；**新会话没有上一块，pill 永远不出现**，只有控制台每 4 秒一行同样的错。
  这正是本文件反复记的静默降级：没有崩溃、没有报错弹窗、功能消失。
- 桥的 `settleDelegatedWork` 兜底分支写着 `typeof subagents.waitForChildren !== 'function' → return`，
  上游一改名，这条守卫就把「方法没了」吞成「无事可做」。它只在 profile 不组合 `agents` 时才走，
  当前 profile 走不到，所以没有任何检查会红——直到用户换了一个无 `agents` 的组合，撤回结束后
  仍在写文件，而无一行日志。

**修法**：

- `shared/team.ts` 用**两个 strict 分支的 union**（旧 `{members, tasks}` / 新 `{enabled, tasks}`）解析，
  归一化成 `{enabled, members, tasks, failure?}`：混合形状或第三种形状仍是响亮的 `rpc_failed`，
  不是「把未知键剥掉算成功」。旧代 `enabled` 恒 true（旧投影只在有团队时存在）。
- 新代成员来自 Lead 的**可继续直接子代理**（`paseo/subagents`，只读、不登记边/不重放帧），
  名字取 `name`、没名字退回 session id、`label` 只作 description；不编造 `phase`。依据是 rc.3 自己：
  `dsh-client-ui-agent-team` 的 `TeamBoard.tsx` 只画任务板（`if (!team?.enabled) return null`），
  成员面板是共享的 `subagentCatalog`，`dsh-tool-subagent-control/src/list-agents.ts` 只把
  `mode === 'continuable'` 的行当作可消息成员。目录读失败是瞬态 `rpc_failed`，绝不画成「0 名成员」。
- `enabled` 驱动 pill：`enabled: false` 即便还有历史任务也不显示（与上游任务板一致；任务与开关是两份
  独立持久状态）。
- 桥 `paseo/subagents` 透出行的 `name`（rc.3 新增的 catalogue v3 字段，旧版没有就不带）。
- 桥的等待改为 `waitForTreeWork ?? waitForChildren`，两个都没有时**打一行 stderr** 再返回，注释写清两代名字。
- `harness/dsh-api-contract-check.mjs` 补两处它原本看不见的面：`dsh-subagent` 的等待方法「二选一」、
  `agentTeam` 投影必须是已知两代之一（按 key 读的 projection 不是 import）。

**验证**（2026-11-14，离线）：`team-server-check` **38/38**（新增 rc.3 五种用例：正常新形状、`enabled:false`、
目录读失败、目录抛错、混合/无标记形状）、`team-pill-check` **224/224**、`team-popover-render-check` **93/93**、
`bridge-server-check` **110/110**（新增 §8：两代等待、都没有时日志、`agents` 在时仍按身份 join）、
`dsh-api-contract-check` 对 rc.1 **19/19**、对 rc.3 前缀 **19/19**、`locale-check` rc.1 **795/795** / rc.3 包 **790/790**。
**变异**：把新形状从 union 里去掉 → team-server-check 28/37（9 条 rc.3 用例红）；删掉 `waitForTreeWork`
分支 → bridge-server-check 109/110（那条断言红）；均还原并确认 diff 干净。rc.1 全量 `plugin-check.cjs` 40/40。

**未验证 / 环境**：① rc.3 真实回合由另一个基线包覆盖（用户 profile 是 base + web-app + 已退役的
`dsh-experimental-agent-team-profile` + `maxMembers: 50`；rc.3 的 `dsh-agent-team` 对这些旧配置抛
`TEAM_INVALID_CONFIG`，服务加载失败 → `agentTeam` 投影不存在 → 插件落到终态 `team_unavailable`，
已加 fixture 钉住）。② 本机有真实 daemon 在跑，`revert-check` 的共享子进程 3 条无法通过
（日志原句：前一插件进程的共享 dsh 仍占着 `paseo` profile 的监听端口），与本轮改动无关；
`subagent-check` 94/97，用 HEAD 快照复跑失败项逐字相同，属既有失败。

### 102. 具名子代理：要给的是"第一行任务描述、第二行短名/路径"，所以 title 放名字、description 放 label

**上游能力**（rc.2 起，rc.3 无增量）：`subagent/catalog` v3 给每个新写入的 child 记 `name`（同父唯一）；
`listDescendants` 的行带 `path?`（根开始的斜杠路径，任一段无名就缺失）。插件的 `session.opened`
早就有 `title`/`description` 两个字段（`@getpaseo/plugin` 0.16.0-beta.1 `dist/server/provider.d.ts`
":601-614"），上游不需要任何新事件形状。

**宿主怎么画（决定规则的方向）**：Paseo 0.16.0-beta.2 的子代理轨道行
`label = description ?? title`、`subtitle = (description ? title : null)`，第一行画 `label`、
第二行画 facts（`subtitle`）；子代理面板 tab 是 `label = description?.trim() || title || "Subagent"`、
`subtitle = "title · <Provider> subagent"`（源码 `packages/app/src/subagents/track-presentation.ts:40-64`、
`track.tsx:214,244`、`panels/provider-subagent-panel.tsx:99-105`；安装版 bundle
`@getpaseo/server/dist/server/web-ui/_expo/static/js/web/index-44e0190efcaf1d129a235c27b64ac76f.js`
有逐字相同的可检索片段）。→ **只有 `title` 放名字/路径、`description` 放 label，屏幕上才是
「第一行 = 任务描述（与现状相同）、第二行 = 短名/路径」**。反过来（title=label、description=名字）
会让第一行变成短名、任务描述掉到第二行，正好是用户不要的观感。

**规则（唯一实现点：`session.ts` 的 `childIdentity`，live 与 replay 都走它）**：
- 有 `path`/`name` 且 label 非空：`title = path ?? name`，`description = label`；
- 有 `path`/`name`、label 为空：`title = path ?? name`，不带 `description`（有名字的行的好过「无标题」）；
- 没有 `path`/`name`：`title = label`，不带 `description`（rc.1 与历史行逐字段不变）；
- `title === description`（label 与名字同文）时不带 `description`——宿主不去重，会画两行同文；
- 空串当缺失、非字符串当缺失（桥已忽略并打日志）；**不用 label 填 name，反过来也不填**。

**真实时序与假桥不符（2026-11-14 第三轮教训）**：上面那套规则在离线假桥里一直绿，真 rc.3 上却始终只显示 label——
假桥把 `name`/`path` 直接塞进了 `session.child-opened`，而真实 rc.3 的到达顺序是：**子会话自己的
`subagent/descriptor`（只有 label）先到 → 桥立刻 announce（一次）→ 父会话的 `subagent/catalog` v3
（唯一带 `name` 的事实）晚约 14 ms 到**（真机抓帧：openChild@T、descriptor@T+0、catalog@T+15，
catalog payload `{"version":3,…,"name":"mint-probe"}`）。宿主的 title/description 在首次
`attachChild` 后 sticky，所以这一次 announce 就定死了整行——名字晚到也补不上。修法：**插件持有那唯一
一次 `session.opened`，有界等待父 catalog 的 name**：
- 仅当桥在 `initialize` 回执的 `serverInfo.subagentNames` 里声明"这个 DSH 会给名字"时才等
  （桥用鸭子类型探测 `subagents.namesOf`/`rootOf`，rc.1 没有 → 旧行为，一个都不等）；
- `session.child-opened` 带 `listed: true` 的行（桥从 durable 目录登记、重载后 adopted 或历史条目）
  不等——它们再不会有新的 live catalog 事实；
- 上界**只有一个**：墙钟 `CHILD_NAME_WAIT_MS = 750`。正常放行路径是 catalog 事实（它只负责**记 name**）；
  750 ms 兜底两类子会话：**根本没有** catalog 事实的（caller-delivered external 不建 catalog），以及
  catalog 事实晚于兜底的。**原句「帧数达 8 或 750 ms 双保险，实测 catalog 在子会话第一帧之前就到、
  正常路径永远走不到边界」已被真机证伪**（2026-11-15，第六轮补）：
  帧数不是时间而是**批量大小**——桥会把它在子会话未打开期间缓冲的帧成批 flush，一次 IPC 批次里 8 帧以上
  是常态。真机三行（本机 Paseo daemon，DSH 0.2.2-rc.3，子会话 `a571658b-…`，pid 2887982：
  `held 8 frames with no catalog name; the name wait is over` → 3 ms 后 → `is named smoke-probe in the
  parent catalog`）说明帧数上界在 catalog 之前先触发：该行以 label 打开、短名丢失。所以帧数上界整体删除。
  拿到 name 后仍走同一条 `childIdentity`：`title = name`、`description = label`。
- 代价：live announce 晚约 10–20 ms；rc.1 完全不变。

**title 与 description 的 sticky 是对称的（已读宿主代码确认）**：首次 `attachChild` 的 upsert 同时带
`opened.title ?? null` / `opened.description ?? null`（`@getpaseo/server@0.16.0-beta.2`
`dist/server/server/agent/plugin-provider.js:1160-1180`），之后回合状态 upsert 只带 `status`，
`provider-subagents/store.js:7-9,45-63` 的 `stickyField` 对省略值保留、对显式 `null` 清空。所以两个字段
一起在首次 open 时定下、之后同样不升级：**live 时只有 `name`（catalog v3 不带 path）→ title 停在短名，
下一次 reopen（新 attach）才可能升级为全路径**；description 同理，不会单独变。这是可接受的回退。

**三个静默退化形状（都被断言钉住）**：① 用 label 填 name（或反过来）→ rc.1 树看起来"有名字"，
升级后观感突变；② 只接 live 不接 replay → 重开会话第一行退回 label、第二行消失，像"时好时坏"；
③ 非字符串 name/path 走 `String()` → `[object Object]` 当身份展示（桥的做法：忽略 + 每个 child
每字段一行 stderr，不抛，仍按 label 打开）。

**第四轮补：catalog 事实属于"创建者会话"，以及"够不够格等"与"帧数到没到界"必须分开判**（2026-11-14）：
① 孙代理的名字不在根会话的 `subagent/catalog` 里，而在**它的直接父（一个子会话）**的那条事件里；如果
只在根路径上记名字，每个 live 孙代理都会既没有名字、又白等满 750 ms——这是对现状的回归（真 rc.3 默认
`maxDepth: 1`，所以日常看不到，一旦放宽深度就会暴露）。修法：在事件路由/缓冲**之前**对任何 session 的
`subagent/catalog` 都记名字并触发 flush；父会话尚未 open（甚至还没被 announce）时，这条事件照样要能被
看见。② 判断"通知是否还该等"时把两件事拆开：**还有没有资格等**（能力位、listed、identity 未知、
未到定时器上界）与**帧数是否已到界**。写成 `awaits = 有资格 && 帧数<界` 之后，再用 `awaits` 去判
"帧数到界就打开"是恒假——帧数上界那条路径和它的日志成了死代码，只剩 750 ms 定时器兜底（第三轮的实际
bug）。两个判断分开，帧数到界才能真的打开并留下「held N frames with no catalog name」那行。
但到界时**必须把"已到界"记成粘性状态**（与 750 ms 定时器共用 `#nameExpired`）：此时通知可能仍被
另一道闸门扣着（父 notice 未到、label 未到、根未就绪），flush 打不开它，于是此后**每一帧**都会
再打一遍"opening it"并空跑一次 flush——第四轮就是这样漏的（假桥 `name-bound-gated` 上实测 5 行
同句日志，修后 1 行）。日志文案也不要说谎：到界只是"不再等名字"，就此写
"the name wait is over (its label will title the row)"，不写"opening it"。

**第六轮补：帧数是时间的不良代理；catalog 事实只记 name，无 catalog 事实的子会话仍走 750 ms 兜底**（2026-11-15）：
① 真机证据见上一节那三行——8 帧落在 descriptor 之后的 9 ms 内、catalog 晚 3 ms，**任何小的帧数上界都可能
抢在 catalog 前面触发**，所以不是「把 8 调大」而是删掉这条上界。② 代码面：删 `CHILD_NAME_WAIT_EVENTS`、
`#openIfNameWaitExceeded()` 及其在 `#bufferChildEvent` 里的调用，`#awaitsName` 退化为直接
`#isNameWaiting(payload)`（不再有「帧数到没到」这一维），唯一上界是 750 ms 定时器，粘性语义不变
（`#nameExpired`）。③ catalog 事实的真实形状（读 rc.3 源码核实；本条的草稿曾按「one-shot 的 v3 行不带
name」写，属错误前提，已改）：`subagent/catalog` 的 v3 联合体**必带 `name: string`**，mode 只有
`continuable` 与 `external`（`dsh-subagent/lib/types/catalog.d.ts`），`one-shot` 只可能出现在 v0/v1；
本机子会话的 descriptor 恒为 `mode:"continuable"`（`dsh-subagent/lib/index.js:1503`），建目录时写 v3 +
`reservation.name`（`:1566`）；caller-delivered external 则**根本不进 catalog**（`:1586` 原文
「agent names require a cataloged child; caller-delivered external runs are not cataloged」）。
→ rc.3 的 live catalog 事实**恒有 name**，不存在「catalog 回答这个 child 没有名字」的事实；`#observeCatalogName`
因此只做「记 `#childNames` + 打那行 named 日志 + 停该 child 的定时器 + flush」，`name` 缺失直接 return。
没有 catalog 事实的子会话（caller-delivered external，即 one-shot 执行）仍只能按 750 ms 兜底打开——既有代价，本轮不改。
④ 记 name 时**清掉该 child 的名字定时器**（与到期处理对称，抽成 `#clearNameTimer`）：name 已到、而通告
仍被父边/root-ready/label 闸门扣着时，留着的定时器会在 750 ms 打出一行与事实相反的「has no catalog name
after 750ms」并把 `#nameExpired` 写脏。⑤ 假桥与断言：`catalog-after-flush`（一次同步批量 10 帧 + 3 ms
后 catalog；改前红：`title` 只剩 label、出现 `held 8 frames` 那行；改后 `title=短名`、`description=label`、
0 行「name wait is over」、10 帧各出现一次）与 `catalog-name-early-gated`（label 闸门扣着时 name 先到：
改前 750 ms 打出「has no catalog name」→ 红；改后 0 行、行仍以 `title=name`/`description=label` 打开、
重复 fact 不重复打名字日志）。`catalog-none` 与 `name-bound-gated` 钉 750 ms 兜底：前者断言行在根帧
**之后**才打开、兜底日志恰好 1 行（删掉帧数上界后它才真正只测兜底）；后者把 descriptor 延到 850 ms，
只证明「兜底到期时仍被 label 闸门扣着 → 日志仍只 1 行、descriptor 到时按 label 正常打开、12 帧按序无丢」，
**不再声称它证明帧数粘性**（帧数界已不存在）。

**边界（不修，写在这里免得复发现）**：① 宿主 `resolveRowLabel` 把字面 `"new agent"`（大小写不敏感）
当空，命中该名字的 child 会退回 label 标题，插件侧无法预判；② **不会**有 catalog 事实的子会话
（caller-delivered external 不建 catalog；v3 必带 `name`，所以也不存在"没有名字的 v3 行"）→ 这类行只显示
label（与今天一致，只能靠 750 ms 兜底打开）；③ live 打开的行可能只有短名、reopen 后才变全路径；
④ **catalog 事实晚于 750 ms 才到 → 行已按 label 打开定死，短名仍会丢**——宿主 `title`/`description` 在首次
`attachChild` 后 sticky，兜底一开就没有第二次机会；这是兜底机制本身的代价，不另加等待。

**验证（2026-11-14，离线，两轮都在终版代码上重跑）**：`subagent-check` **114 条**（第三轮新增 4 条：真实时序下
`title=name`/`description=label`、等待期间帧仍按序到达、rc.1 无能力声明时立开、且立开早于随后的
根帧；第二轮 2 条同文/无 label 断言保留）、`bridge-server-check` **121/121**（第三轮新增 5 条：能力位
有/无、listed 有/无、catalog 原样转发）、`dsh-api-contract-check` rc.1/rc.3 各 **20/20**、
`bridge-assets-check` 2/2（桥改动后已重生成）、
`tsc --noEmit` exit 0、`plugin-check.cjs --self-test` 通过、`harness-gates-check` 52/52、
`session-state-check` 25/25。变异（第二轮）：规则改回「title=label、description=名字」→ (a)(b) 红；
只接 live 不接 replay → replay 段红；删桥 name 透传 → bridge-server-check 2 红；均还原并核 sha256。
**真机未验证**：需要新会话才看到（能力位按会话生效），且本包禁止装/重载插件。

**第六轮验证（2026-11-15，离线，终版代码）**：`subagent-check` **131/131**（连跑 2 次；A 3 条 + 记 name
停定时器 3 条，`catalog-none`/`name-bound-gated` 的 3 条钉 750 ms 兜底）、`tsc --noEmit` exit 0、
`bridge-assets-check` 2/2（桥未动）、`bridge-server-check` 121/121、`harness-gates-check` 68/68、
`plugin-check.cjs --self-test` 通过。**红先**：把 `session.ts` 换回改动前版本（基线 `a1677fe`）再跑新
断言，`126/131`、5 条红——A 的 `title` 只剩 label 与「name wait is over」那一行、`catalog-name-early-gated`
的「0 行 has no catalog name」（基线的 750 ms 定时器在 name 已到后仍打了那行）、`catalog-none` 的两条
（帧数不是出口、兜底日志行数）。**变异**：删掉「记 name 时清定时器」→ 恰好那 1 条红（`130/131`），
还原后 sha256 一致。**这一轮的真机部分仍未验证**：真机要重载插件才生效，本轮禁止重启 daemon，由派发方验。
另：**两层（孙代理）命名没有真机证据**——唯一真机捕获是直接子代理 `smoke-probe`；离线的 `catalog-tree-early`
乱序变体在插件层不可达（`dsh-process.ts` 的 `#holdOrphan` 会重排，实测插件看到「父通知 → 孙名 → 孙帧」），
它实际钉的是「孙名来自其父会话的 catalog」，不证明乱序可处理。

**2026-11-15 按产品决定回退（第七轮，最终形态）**：用户判断第二行（短名/路径）没有价值，而**等待机制
的代价**才是真正的成本，要求完全回退到 rc.3 之前的形态——子代理行只显示一行任务标签，**不做任何名字
兜底**。所以删的是整套名字机制，不是只关渲染：
- 插件 `session.ts`：删 `CHILD_NAME_WAIT_MS`（750 ms 兜底）、`childIdentity()`（title/description 唯一
  规则点）、`#childNames`/`#nameTimers`/`#nameExpired` 三张表，以及 `#isNameWaiting`/
  `#scheduleNameWait`/`#clearNameTimer`/`#clearNameWait`/`#clearNameWaits`/`#observeCatalogName` 全部
  方法；`#onSessionEvent` 的 `subagent/catalog` 分支、`#openChildNow`/`#bufferOpened`/
  `#flushPendingChildren`/`close()`/进程退出/`#dropBufferedChild` 里的等待接线一并删除。live 与 replay
  两条路径都改成 `title = label`、不写 `description`、不读 `name`/`path`；`DshChildSessionOptions.description`
  字段与 `session.opened` 上的 description 发射删除。**保留与本功能无关的**
  `CHILD_LABEL_WAIT_EVENTS`/`#labelWaitExceeded`/`#completeHeldChild`/`#bufferOpened`/`#trimChildBuffer`
  与父边等待、`#flushPendingChildren` 的父/root/label 闸门。
- 插件进程层 `dsh-process.ts`：删 `#subagentNames`、`get subagentNames`、`#noteServerInfo` 及两处
  `initialize` 回执解析；`DshChildOpened` 删 `name`/`path`/`listed`（grep 确认三者只服务本功能）。
- 桥 `dsh-bridge/lib/server.js`：删 `namesChildren()`、`adoptIdentity()`、`serverInfo.subagentNames`、
  `session.child-opened` 的 `name`/`path`/`listed`、`registerCatalogChild` 的 name/path 参数与 `listed`
  标记，以及 `paseo/subagents` 列表里的 `path`；内嵌桥用 `node paseo-plugin/scripts/generate-bridge-assets.mjs`
  重生成。**`paseo/subagents` 的 `name` 保留**——它有另一个消费者：`session.ts` 的 `team()` 用
  `row.name ?? row.sessionId` 组新一代 roster（与 DSH 自己的 catalog 面板一致），删掉会把团队成员名降级
  成会话 id。桥的 `observeCatalogChild`（label/mode 登记）与 catalog 事实转发也保留：它们服务标签与重放。
- 断言改成反向断言：`subagent-check` **131 条**（数量不变——`catalog-late` 增 1 条「忽略名字且无日志」，
  `catalog-name-early-gated` 的「重复 fact 不重复打名字日志」随机制删除减 1）；`catalog-none` 从「根帧
  **之后**才打开」改反成「根帧**之前**就打开」；`catalog-after-flush` 断言迟到名字不改 title；
  `nested`/`name-missing`/`name-only`/replay 全部改为 `title=label`、无 description；
  `bridge-server-check` **121 → 116**（删能力位 2 条、删 `listed` 2 条、删 stderr 名字日志 1 条，合计
  5 条；其余列表/notice 断言改写）。
- 验证（2026-11-15，离线，终版代码）：`subagent-check.cjs` **131/131**、`bridge-server-check.mjs`
  **116/116**、`bridge-assets-check.mjs` **2/2**、`tsc --noEmit` exit 0、改过的 `.js`/`.cjs` 过
  `node --check`；编译产物 `.dbg` 已清理（`git status` 只显示预期改动）。
- 未验证：真机重载插件后的界面（本包禁止重载插件/重启 daemon，由派发方另走用户批准）。

### 103. 工具失败码按常量名查表，永远不命中：`TOOL_ABORTED` 的码值是 `ABORTED`

**现象**：接上 rc.3 后，停止回合/用户拒绝审批这类失败行在 Paseo 里仍是英文原句。把调研报告里写的
`TOOL_ABORTED` / `TOOL_ABORTED_BEFORE_DISPATCH` 当作码表键补了文案，界面上也不出现——而且**不报错**。

**根因**：这两个是**常量名**，不是码值。`dsh-tools/lib/types/contracts.d.ts:250-252` 写的是
`TOOL_ABORTED = "ABORTED"`、`TOOL_ABORTED_BEFORE_DISPATCH = "ABORTED_BEFORE_DISPATCH"`；
`pipeline.js:231/483/939/958` 记到结果上的也是这个值，`metadata.errorCode` 里自然只有 `ABORTED`。
码表 miss 的既定行为是"保持原样文本"，所以键写错既不红也不崩，只是永远不生效。

**修法**：码表键用记录值；`locale-check` 钉住 `ABORTED`/`ABORTED_BEFORE_DISPATCH` 存在且
`TOOL_ABORTED*` 不存在（键写错会红），`tool-call-check` 用记录值跑用例。rc.1 与 rc.3 的值逐字相同，
所以无需版本门。

**顺带**：`tool/result.error` 的 `name`/`reason` 是 rc.1 就有的字段（rc.3 逐字相同），桥全量转发，
插件此前只读 `code`；补 `errorName`/`errorReason` 属于既有 metadata 透传，不是新协议字段。
`reason` 只在结果文本为空时兜底，否则同一个句子会打印两遍。

**验证（2026-11-14）**：`tool-call-check` 838、`timeline-check` 265、`locale-check` 793 全绿；
变异（删掉 `APPROVAL_REJECTED`、让未知码也出 hint）各 2 红后还原，sha256 与备份一致。

---

## 第三十一轮：DSH 0.2.2 的 `[Service.init]` 与「照着抄」的离线装配（2026-11-14）

### 104. 离线装配 DSH 的 agent 服务在 0.2.2 失效：接线搬进 `[Service.init]`，`factory-ownership-order-check` 全红

**症状**：`node harness/factory-ownership-order-check.mjs` 在 0.2.2-rc.1 上 exit 1，报
`no agent factory registered (load an agent-loop plugin)`（栈落在脚本的 `createSession`）；只修这一处后
改报 `Cannot read properties of undefined (reading 'stateOf')`；两处都修完，断言又红
`beginOwner must run before the session is published — true !== false`。这道门从升到 0.2.2 起就一直红，
实际什么都没守住。

**根因**（三处，同一轮 0.2.2 上游改动；报告里有逐版源码比对）：
1. 0.2.2 把 `dsh-agent-loop` 的 `agents.setFactory(this)` 与 `dsh-agent` 的 turn-boundary 投影句柄注册
   都搬进了 `async [Service.init]()`。该钩子**只在 Cordis 以插件方式构造类时执行**
   （`cordis/lib/index.js` 的 `Fiber._runner.execute` 里 `instance?.[symbols.init]?.()`），直接 `new`
   只完成 `ctx.reflect.provide`——服务看起来构造成功，实际半初始化。
2. 同上：`turnBoundaryOf()` 读的句柄由 `[Service.init]` 建，直连构造必拿 `undefined`。
3. 0.2.2 把会话发布移到 `setup` 之前（0.2.1 在 `publish()` 里、setup 之后），脚本「会话发布之前」那条
   代理断言随之失真。真正关闭捕获窗口的是 **agent 发布**：捕获从 `agent/created` 观察者里跑，这条在
   0.2.2 仍是 setup 之后。

**修法**（`harness/factory-ownership-order-check.mjs`）：`new AgentRegistry` →
`await ctx.plugin(AgentRegistry)`，并把 `new SessionProjectionRegistry(ctx)` 提到它之前（`AgentRegistry`
声明 `inject = ["sessionProjections"]`，先备依赖）；`new AgentLoop(ctx, {…, maxParallelToolCalls:
{get: () => 10}})` → `await ctx.plugin(AgentLoop, {…, maxParallelToolCalls: 10})`。**数字 10 不是风格问题**：
插件路径过 Config 校验（`z.number()`），schemastery 的 `volatile()` 再包成带 `.get()` 的持有者，正是消费点
要的形状；`{get}` 只在直连构造绕过校验时才「能跑」，混用立刻报 `invalid config:
$.maxParallelToolCalls expected number`。删掉「会话未发布」断言与只写不读的 `inSessionTable` 记录，保留
「agent 未发布」，并把这条装配规则写进脚本头部；`docs/HARNESS.md` 条目补同一句。**桥不用改**：
`beginOwner` 仍在默认 `setup` 末尾，0.2.2 下仍在「第一笔捕获之前、agent 发布之前」，只是不再在「会话进入
store 之前」——`dsh-bridge/lib/server.js` 那段注释按 0.2.2 的事实改准（只改注释），并重生成内嵌桥。

**检查**：`harness/factory-ownership-order-check.mjs` 在全局 0.2.2-rc.1 与临时前缀 0.2.2-rc.3 上都
**6/6 PASS、exit 0**；变异 m1（删掉桥默认 `setup` 里的 `beginOwner` 调用）→ 红
`createSession must call beginOwner exactly once (called 0 time(s))`；变异 m3（把它挪到 `agent/created`
之后）→ 红 `beginOwner must run before the agent is published`，均还原、`git diff` 干净。同批全绿：
`node --check`、`bridge-assets-check`、`bridge-server-check` 106/106、`harness-gates-check`、
`rewind-transaction-check` 28/28、`tsc --noEmit`。

**未验证**：本机没有完整 0.2.1 安装，`ctx.plugin` 在 0.2.1 走构造函数路径是源码推理（插件加载是宿主
路径，两条线都应通），未实测；本检查不起模型回合，真实 profile 下的表现不在其覆盖范围。

### 105. `rewind-e2e` 末两条判据随用户 profile 变红，而且取答写法本身能"空答案假绿"

**现象**：`harness/rewind-e2e.mjs` 在 HEAD 上 **10/12**，末两条（"模型仍知道 ALPHA"、"不再知道
BETA"）稳定红，第 3 回合答 `BETA`。初见像撤回坏了（撤回后模型还记得被撤内容），
`docs/REWIND.md` 的已知缺口把它挡成了"预期行为"，于是红就这样躺着。

**根因（两层，都是判据的错，不是撤回的）**：

1. **判据把第三方插件的状态算进来了**。用户 profile 里 `dsh-memory`（`dsh-prime-memory`）开着
   `live.capture/distill/recall`。第 2 回合（被撤回合）里模型自己调了 `memory_update`，把暗号写成
   BETA；撤回只折 DSH 的对话 surface 与工作区文件，**不撤记忆库**；第 3 回合起手时插件把它作为一条
   `user/message`（`source.kind = "plugin:memory"`）注入到用户问题之前。该注入行的 seq **在撤回
   标记之后**（标记：`source.kind = "paseo-rewind"` + `surfaceOp.replace`，本次区间 `[28,37]`，
   注入在 `seq 46`），重放折叠删不到它。对照实验：同一个克隆只把 `dsh-memory` 禁用 → 第 3 回合答
   `ALPHA`、`plugin:memory` 事件 0 条，末两条转绿。**这条脚本测的是桥的撤回，不该由用户额外装的
   第三方插件决定红绿。**
2. **取答写法本身有缺陷**（真正的"假绿"来源）。旧代码把**整条流**所有 `assistant/message` 的文本
   取 `.at(-1)` 当第 3 回合答案：既没按 `turn/start` 分回合（这一回合只出工具时，会拿上一回合的
   回答当答案——和 `AGENTS.md` 记的 `waitFor` 匹到陈旧事件同类），又没有"答案非空"这个前置断言。
   定位取证时把取答写错（给 `textOf` 传了 frame 而不是 event），答案变成空串，于是
   `and no longer knows BETA` **PASS**——**"模型什么都没答"被判成"不知道被撤内容"**。

**修法**：

- 取答下沉到 `harness/harness-gates.cjs#lastTurnAnswer`（纯函数，`harness-gates-check.mjs` 的
  T05 段守着）：记录最后一次 `turn/start` 的下标，只取它之后的 `assistant/message` 文本，空快照
  丢弃、多条拼接；没有回合边界时返回 `""` 而不是流的尾巴。`rewind-e2e` 先用
  `answer.trim() !== ""` 断言"这一回合答了"，再断言含 ALPHA、不含 BETA。
- 新增注入面判据：`paseo/history` 重放里不允许出现任何 `plugin:*` 来源、正文含被撤文本的
  `user/message`（`harness-gates.cjs#pluginInjectedUserTexts`，同样在 T05 段）。没有记忆类插件时
  自然通过；有插件时它就是把已知缺口钉成可观察行为的那条。
- `harness/isolated-dsh-home.cjs#sandboxClonedProfile` 加**仅作用于克隆**的 `disable: ["<行 id>"]`：
  在克隆的 `cordis.patch.yml` 里给那些 `- id:` 行加 `disabled: true`（缺键插入、`false` 改写真、
  没有该行返回 `absent` 且不算失败）。**是行 id 不是包名**，真实 home 与调用方自备的 `DSH_HOME`
  永不修改（`--allow-real-profile` 下请求列表只回显为 `disableRequested`）。`rewind-e2e` 默认传
  `dsh-memory`（`REWIND_E2E_DISABLE_ROWS` 可覆盖），首部打印"禁用了哪些行/哪行不存在/为什么没生效"。
- `--with-memory` 保留插件，把「被撤文本出现在 `plugin:memory` 注入行、模型据此作答」当**已知缺口
  的可观察行为**打印（`OBSERVED` / `KNOWN GAP` 行），不判红，也不掩盖其他判据。

**验证（2026-11-14，真 dsh `0.2.2-rc.1`、`--profile paseo`、每步一次性克隆 home）**：
`rewind-e2e` **14/14** 连跑 2 次；首部含 `profile rows disabled in the clone … dsh-memory`。
**先红后绿**：① 去掉禁用（`REWIND_E2E_DISABLE_ROWS=""`）→ 末两条 + 注入面 3 红、答案 `BETA`；
② 把取答换成恒返回空串 → "the third turn produced an answer" 红（旧写法这里会绿）；
③ 去掉回合边界过滤的构造：T05 用同一条事件流证明旧的整条流 `.at(-1)` 在"只出工具的一回合"上
返回上一回合的 `好`、新判据返回 `""`（真机上构造一回合无文本是不确定的，所以这条落在离线判据里）。
全部还原后 `git diff` 无残留。离线全绿：`node --check` 两个脚本、`harness-gates-check` **68/68**、
`isolated-home-bridge-check` **12/0**、`revert-check` **121/3**（3 条与未改 HEAD 的基线完全相同的
"共享子进程"环境红：本机 live daemon 的常驻 dsh 占着 `paseo` 端口，与本次改动无关）、
`rewind-transaction-check` **28/28**、`revert-shape-probe` **10/0**、`plugin-check.cjs` 完整一遍。

**教训**：① 判据里"取错了/取不到"必须显式判失败，否则最坏的情况（模型没答）会被读成最好的结论；
② 一条端到端脚本若把用户自己装的插件结果算进断言，它的红绿就不可重现——隔离要连**行为**一起隔离，
只沙盒数据目录和端口不算；③ 文档里写了"已知缺口"不等于判据可以继续超出契约，两边必须对上。

## 第三十二轮：预热把「新起的共享 dsh」当成「已服务的进程」（2026-11-14）

### 106. 插件重载 / daemon 重启后首开旧会话：日志停在回合中间的子代理永久显示「运行中」（PW-01）

**症状**：插件 reload 或 daemon 重启后第一次打开旧会话，那个被重启杀掉的子代理在 Paseo 里一直
转圈（「运行中」）——不报错、不崩，行也不会自己结束，只有关掉会话才消失。同一连接内的
refresh / close→reopen 状态是对的。界面不可信，证据打在协议层：重放时该子代理连一条
`session.turn` 都没有，工具行停在 `running`。

**根因（我们这一侧，`ae814f3` 引入）**：该提交把共享 child 改成「连接存活期内常驻」并在
`connect()` 里 `prewarmSharedDsh()` 预热，但 `#ensurePoolProcess` 的两条 join 分支都**无条件**
返回 `reused: true`：

1. child 已在池中——包括预热刚 publish、**一个会话都没服务过**的那个；
2. 预热的 spawn 仍在飞，首个 open 加入它（冷启动要 8–23 s，首开最常落在这个窗口，此时
   `#poolPrewarmed` 还没置位）。

`reused` 被 `DshSession` 记成 `#joinedLiveProcess`，重放子会话时
`adoptingProvesOpenTurn = (live || processKeptRunning) && turnOpen` 成立 → 提前返回：不发
`canceled` 回合、不 settle 悬着的工具行。DSH 不会为「进程已死」追加任何 durable 事实，所以之后
没有任何事件能再关闭它。

| 路径 | 进程状态 | 修前 | 正确行为 |
|---|---|---|---|
| 重载 / 重启后首开旧会话 | 预热刚起的 child，没服务过任何会话 | 当成 adoption → 保留 running | 冷启动 → canceled |
| 同一连接内 close→reopen（Paseo refresh） | child 一直在服务会话 | adoption | adoption（不变，`session.ts` 的规则不动） |

**修法（只改 `provider.ts`）**：把「joined a process that was already serving conversations」
收窄回它字面的意思，分类集中在一处（`#ensurePoolProcess`）：

- `existing` 分支 → `reused: !this.#poolPrewarmed`（`#addPoolClaim` 随即清掉该标记，所以之后的
  join 都报「已服务」）；
- 在飞 join 分支 → `reused: !this.#prewarmSpawn`。新字段 `#prewarmSpawn` 由
  `prewarmSharedDsh()` 在 spawn 期间置位、`finally` 复位：`#poolPrewarmed` 只能等 spawn 完成才置位，
  而这个窗口恰恰是首开最常见的位置。
- `#acquirePoolProcess` 不再二次判断（透传 classify 结果）；`envDiffering` **不**跟着收窄：
  env 有没有生效由 `#envDifference` 对着 child 真实的 spawn env 判断，在飞 join 的来源会话键确实
  不生效，必须仍然响亮（若跟着 `reused` 收窄，这条会静默）。

**验证（离线，2026-11-14）**：

- `harness/subagent-check.cjs` **97/97**（连跑 3 次 + 终版复跑）：冷启动用例改用**新连接**取得
  未服务过的 child——池按连接常驻后「关会话 + 睡 12 s」再也退休不掉它，旧写法实际在测
  adoption（同一条用例与 `an adopted reopen ...` 语义互斥）；那段 12 s 等待与
  TEMPORARY DIAGNOSTIC 块已删（无断言依赖）。
- `harness/pool-prewarm-check.mjs` **49/49**：新增 **j)** 段守住**真实 prewarm 路径**（脚本预置
  catalog 缓存，让预热真的发生——`subagent-check` 的一次性 home 没有缓存，预热永远 skip，守不住
  这条）。假桥 `replay` 模式的 `child-K` 日志停在回合中间、没有终态：预热**已完成**后首开必须
  结算 `canceled`（工具行同样 settle），预热**在飞**时首开同样如此；同一连接上第二个会话 open
  则保留 running（adoption）。断言读的是 `reused` 的唯一消费者（重放结算），不为测试给
  provider 加只读访问器。**先红后绿**：未改 HEAD 上 4 红（首开/在飞的 turns + tool 各两条）。
  变异：在飞 join 改回 `reused: true` → 2 红；已完成预热的 `existing` 分支改回 `reused: true`
  → 2 红（两处互不串台）；`session.ts` 的 `adoptingProvesOpenTurn` 强制 true → `subagent-check`
  3 红（94/97）。均还原，`git diff` 无残留。
- 同时全绿：`tsc --noEmit` exit 0、`plugin-build-check` 86/86、`plugin-check.cjs` **40/40**
  （默认一次性 `DSH_HOME`，首行 `DSH home: isolated (throwaway clone…)`）、`plugin-check --self-test`、
  `harness-gates-check` 52/52、`bridge-assets-check` 2/2（未动桥）、`session-state-check` 25/25、
  `catalog-cache-check` 12/12、`concurrent-open-check` 15/15、`multi-session-check` 49/49、
  `process-crash-check` 24/24、`child-crash-check` 14/14、`reload-port-race-check` 51/51；
  `revert-check` 121 过 + 3 条既有环境红（共享子进程段），与未改 HEAD 快照的失败集合逐条一致。

**未验证 / 边界**：① 真机端到端未做（本轮禁止重启 daemon / reload 插件 / 动 `~/.dsh`，真 Paseo UI
未复验）；② 触发前提是 profile `$DSH_HOME/paseo/catalog/` 有可用缓存——升级 / 换 key 后首次加载
缓存失效时预热会 skip（走首开 spawn，安全）——此前提来自代码路径，未在真机计时复现；
③ 「Paseo refresh 走同一 provider 连接」沿用既有池设计与既有用例，未重新抓帧确认，若 refresh
实际换连接则同连接 adoption 的覆盖面更小，冷启动问题不受影响。

## 第三十三轮：DSH 0.2.2-rc.3 的成员名册搬进 `subagent/catalog`（2026-11-15）

### 107. `send_message` / `interrupt_agent` 行显示英文 wire target：rc.3 的 `list_agents` 改答纯文本，旧 JSON 解析静默 return

**症状**：Paseo 里团队/子代理行的标题显示英文 wire target（如 `row-probe`），而不是成员的
**中文描述**。不报错、不崩，界面只是"名字不好看"——`client/team-roster.ts` 的 `labelFor`
对未命中的 target **按设计回落**，所以名册为空时整条链路完全静默。实测会话 `829f05cd` 的
`send_message` 行即如此。

**根因（rc.3 跟版 `a1677fe` 引入；与 `0a6790a` 回退子代理行第二行无关，那次回退一行没动）**：
服务端 `timeline.ts` 只从两条**旧版团队工具**学名册：

1. `spawn_teammate` 的输入 `{name, description}`——rc.3 已不参与派发（成员由 subagent 目录提供）；
2. `list_agents` 的**结果**：`JSON.parse` 后要求是**数组**、每项 `{target, description}`。

而 rc.3 的 `list_agents` 返回的是**纯文本行**（同一会话 3 次调用一致）：

```
lead [running] — root agent
impl-oneshot [inactive] — 删除子代理行第二行短名
row-probe [inactive] — 真机验证用最小子代理
```

`JSON.parse` 抛错 → `#absorbToolResultRoster` 的 `catch { return; }` **直接返回、不打日志**
（静默降级）→ 名册永远空 → 每行回落英文 target。

**修法**：改用 DSH 的 durable `subagent/catalog` **v3** 事实——`{version:3, childId,
childCreatedAt, mode, label, name}`，`name` = wire target、`label` = 中文描述；它写在
**父会话日志**里，所以重放也能恢复。

- `paseo-plugin/server/timeline.ts`：`#consumeOne` 新增 `case "subagent/catalog"` →
  `#absorbCatalogRoster`。只接受 `version === 3` 且 `name` 为非空字符串；`label` 交给既有
  `#absorbRosterEntry`，于是「缺失 = 保留已知」「显式空串 = 删除、回落 target」「同值不重写」
  三条语义原样生效——同一 child 的 catalog 来多次（版本递增）不会重复写，也不需要另建去重表。
  版本号不认识或字段形状不对**一律忽略**，不抛错、不写脏值。原 JSON 分支**保留**给老 DSH 与
  `dsh-experimental-agent-team`（那条路今天仍然有效），只是不再是 rc.3 的来源。
- `paseo-plugin/server/session.ts`：`#syncChildRosters()` 原先只在 `tool/call` /
  `tool/result` 触发。catalog 写在**父**日志，子代理自己发的 `send_message` 行走子会话
  builder，不同步的话子代理行仍是英文 target；事件类型加上 `subagent/catalog`。
- `dsh-bridge/lib/image-host-path.js`：`REPLAYED_EVENT_TYPES` 加入 `subagent/catalog`。
  桥的 `history()` 是一份**白名单**投影，不在名单里的事件重放时被静默丢弃——只改插件不改这条，
  「重载插件后名册不丢」在真机上不成立（离线假进程直接喂事件，会假绿）。桥改了，
  `bridge-assets.ts` 已用 `node paseo-plugin/scripts/generate-bridge-assets.mjs` 重生成，
  `harness/image-host-path-check.mjs` 的"精确集合"断言同步加一条。

**验证（离线，2026-11-15）**：

- `harness/timeline-check.cjs` **274/274**（新增 **9 条**）：catalog v3 不出行且给紧跟的
  `send_message` 行带上 `name → 中文 label`；客户端 `labelFor` 把 target 解读成中文、
  未知 target 回落自身；`label` 缺失不写条目（带**正控制**：同一形状带 label 时必须写，
  否则这条在旧代码上会假绿）；显式空串删除已学到的条目并回落 target；同名重复 catalog
  只留一条且取最新 label；非 v3 / 非字符串字段不抛错、不出行、不写脏值；**replay 路径**
  （历史日志里的 catalog + `send_message` 喂真实 `replayHistory()`）重放行与重放后的 live 行
  都带中文；**子会话同步**（live catalog 后子代理自己的 `send_message` 行带中文）。
  **先红后绿**：同一份新断言在 `1b4c914` 的旧代码上 **265 过 / 9 红**（一次性 worktree
  编译旧源码 + 新 harness），新代码 **274 过 / 0 红**。
- 同时全绿：`tsc --noEmit` exit 0；`tool-call-check` 854/854；`subagent-check.cjs` 131/131
  （动了 `session.ts`）；`bridge-assets-check` 2/2；`image-host-path-check` 46/46；
  `plugin-check.cjs` 40/40（隔离 `DSH_HOME`，首行 `isolated`）与 `--self-test` 通过。

**未验证 / 边界**：① **真机界面未复验**——「重载插件后行标题变中文」由用户做，本轮禁止
reload / daemon restart；② rc.3 之前的 DSH 仍走旧 JSON 分支，新断言只覆盖 rc.3 形状，
没有版本矩阵实测；③ `subagent/catalog` 确实出现在 `paseo/history` 里只有离线断言
（白名单 + 假进程），真实 reopen 的抓帧未做；④ 旧 JSON 分支对 rc.3 的纯文本结果仍然
**静默无视**（不打日志）——现在那是"形状不匹配的预期"，但名册一旦再次失去来源，日志里
同样查不到线索；⑤ 本轮 `plugin-check` 曾误用继承的 `DSH_HOME=~/.dsh` 跑了一次（首行
`explicit DSH_HOME`，因 live daemon 独占 profile 端口而超时失败）。它按 `ensurePaseoProfile()`
的固定路径动作，因此**确实触碰了 live home**：重写了共享锚点
`~/.dsh/profiles/node_modules/dsh-paseo-bridge`（这是 `bootstrap.ts` 的 `sharedBridgeDir`
设计位置，不是误写；改后与仓库 `dsh-bridge/` sha256 全等）、重写了 profile 生成的
`~/.dsh/profiles/paseo/cordis.yml`（内容与 `bootstrap.ts` 的常量逐字节相等，DSH 每次启动
本就会重写它）、并留下一条 `~/.dsh/paseo/catalog/<hash>.json` 模型目录缓存。三者均无功能
差异，`package.json` / `cordis.patch.yml` / profile 的 `node_modules` / 凭据都未被触碰。
改隔离 home 后 40/40 通过。**教训**：跑任何会起真 dsh 的脚本一律用一次性 `DSH_HOME`
（`harness/isolated-dsh-home.cjs`），继承来的 `DSH_HOME` 会被当成"显式 home"。
⑥ 另两处只由代码顺序推断、无断言：子代理自身**重放**行拿到父名册，靠
`provider.ts` 先 `replayHistory` 再 `replaySubagents` 加创建时快照合并；显式空 `label`
的删除不会传导到已学过的子 builder（`mergeTeamRoster` 只增不删）。

### 108. 建会话期间并发到达的 preset 选择：`createSession` 先读队列、后注册，回执声称已应用而实际没用

**症状**：用户在会话打开的同时（或紧随打开）切了 agent preset，Paseo 回执/composer 显示新
preset，但这一轮对话实际跑在创建时的旧 preset 上；重开会话后仍显示旧 preset（日志里的
`agentPreset` 头没有变）。

**窗口 / 根因（`dsh-bridge/lib/server.js`）**：`createSession` 在**创建之前**读一次队列
（`:5310` 新会话 / `:5377` 恢复分支），把解析出的 id 通过 `setup` 挂进
`ctx.agents.create` / `agents.resume`；而会话记录到 `:5480` 的 `this.sessions.set` 才发布。
`setPreset` 只在 `this.sessions.get(sessionId) === undefined` 时入队
（`:2070`–`:2075`），所以这中间到达的 configure 会**写进 `pendingPresets`**——但
`createSession` 已经读完了，不会再消费它。

`pendingPresets` 在这条路径上不会因为"已应用"被删（只有 `resolvePreset` 的两种终态失败、
`closeSession` 的 `#forgetSessionState` 会删），而 `currentPreset()` 又**优先**读它
（`:1975`）——于是：
- 回执/preset 查询用的是队列里的新 id；
- 真正 compose 的是创建时的旧 id，且没有为这个晚到的 id 追加
  `agent-preset/selected`（`resumeSetup` 的 `fellBack` 分支会追加，这里没有）；
- 冷重开按日志头重新 compose 旧 id，分歧跨重启保留。

这是本项目反复记的一类**静默降级**：把"没应用"报成"已应用"。

**可达性（推断，未实测）**：要求同一 sessionId 上，外部 `paseo/config/set`（preset）与本
进程的 `createSession` 在"读完队列 → `sessions.set` 发布"之间并发。这段包含
`ctx.agents.create`（挂 preset、挂 MCP、`beginOwner`），正常也要几十到几百毫秒，窗口不是
理论上的单指令；但 Paseo 侧的 preset 切换通常在会话打开后才可点，且我没有复现记录，所以
按**低概率、推断可达**记，不作为已确认缺陷。

**修法草案（照抄 `pendingPlanMode` 范式，约 10 行，`:5431`–`:5477` 是正确范式）**：在
`ctx.agents.create` / `agents.resume` 返回之后、`this.sessions.set` 之前重新读队列，若与
实际挂上的 id 不同，用 `setPreset` 同样的 `presets.select(handle.agent, lateId)` 立刻补上
（该 API 在首个回合开始前可用，正是 `setPreset` 的适用范围），并追加一条
`agent-preset/selected` 让日志与运行态一致；`select` 抛错时按 `pendingPlanMode` 的
`disposeUnpublished` 纪律**dispose `handle.agent`、把意图留在队列里**再抛，让下一次重试
还能拿到它，不要在发布之后才失败：

```js
    // after create/resume, before `this.sessions.set(sessionId, rec)`
    // `appliedPreset` 是两个分支各自**实际挂上**的 id（create 分支的 `agentPreset`，
    // resume 分支已经在算的 `resolvedId`）；比较必须用它，不要拿队列里的值比较。
    const latePreset = this.pendingPresets.get(sessionId);
    if (presets !== undefined && latePreset !== undefined && latePreset !== appliedPreset) {
      const disposeUnpublished = async () => { try { control.dispose?.(); } catch {}
        try { await handle.dispose?.(); } catch {} };      // pendingPlanMode 的同款清理
      try {
        await presets.select(handle.agent, latePreset);
        handle.agent.session.append('agent-preset/selected', { agentPreset: latePreset });
        appliedPreset = latePreset;
      } catch (error) { await disposeUnpublished(); throw error; }  // 队列保留，重试可再用
    }
```

**为什么本轮不做**：① 改 `dsh-bridge/` 必须跑 `node paseo-plugin/scripts/generate-bridge-assets.mjs`
重生成内嵌桥，并让**共享子进程**里所有会话都换到新桥——影响面远大于这个窗口本身；②
`presets.select` 在 `ctx.agents.create` 之后、首回合之前的真实行为（rc.3 与更早版本的返回值
形态、`meta.agentPreset` 与日志的同步）需要真机核；③ 没有可复现用例（要制造并发
configure），离线断言只能测到"代码形状"，按下述原则这不算验证。

**未验证**：无复现、无断言、未真机；修法草案里的 `presets.select` 时机与 dispose 顺序都只
按 `setPreset` / `pendingPlanMode` 的既有实现推断。


## 第三十四轮：重载后的固定端口竞态不是「旧 child 没退」，而是同类 child 之间没有串行（2026-11-15）

**现象（观察，daemon.log / DSH startup 日志）**：用户报「重载插件后 DSH 启动变慢、新会话响应慢」。
2026-11-15T05:49Z（本地 13:49）那次 daemon worker 重启：`Stopping plugin` → `Plugin stopped` 仅 72 ms；
旧 worker 在 13:49:28.966 因优雅关机超时被进程树 SIGKILL；新插件 13:49:34 就绪，13:49:38.775 打
`prewarm skipped: the profile's catalog is not on disk yet …`；13:50:03.793 新起的共享 dsh 在 profile
启动阶段报 `listen EADDRINUSE <host>:<port>` + `webserver (required)` →
`the shared DeepSeek Harness process exited (code 1)` → 13:50:03.86 第二次 spawn → 13:50:08.218
`dsh web: listening on <host>:<port>` 成功。用户可见的就是「首开失败/等十几秒、重试才好」。

**根因（两段，都有 file:line）**：

1. **固定端口 + 两类 profile child 没有互斥。** 用户的 `$DSH_HOME/profiles/paseo/cordis.patch.yml` 把
   `webserver` 钉在一个固定 host:port 上（该用户为书签/Cookie 复用故意固定，文件注释里自己写了
   「若将来并发多个 dsh 进程需改回 port: 0」），所以同一 home 同一 profile 同时只能有一个 `dsh`。插件却有两类
   都启动整台 profile 的 child：常驻共享 child（`provider.ts:1186` 起 `new DshProcess`，prod 路径）
   与一次性 probe（`provider.ts` 的 `probeProcess`，catalog/sessions/archive 用）。跨进程 record 等待
   原先只接在池 spawn 上（`#awaitPreviousSharedDsh`），probe 直接 spawn；而 `DshProcess.kill()`
   （`dsh-process.ts` `kill()`）只发 SIGTERM、`+4 s` 才 SIGKILL，**函数立即返回**，probe 的
   `finally probe.kill()` 之后 pool spawn 可以立刻落在 probe 还在关 profile 的窗口里。13:49:57.2
   三条 catalog 缓存被写入（probe 刚答完）→ 57.4 pool spawn → 03.79 bind 失败，正好复刻这个交接。
2. **冷 catalog 让预热退出，把这段窗口留给首个 open。** 03:39 的缓存条目指纹是
   `cordis.patch.yml=46256d8d…:8303`，13:33 用户编辑了 profile（备份 `cordis.patch.yml.bak-agy-133331`），
   05:49 新插件算出的指纹是 `b1582e69…:8496`——**按内容失效是正确的**（模型目录可能真的变了），
   但旧的 `prewarmSharedDsh` 把「缓存不可用」等同于「跳过预热」，于是首个 open 才 spawn，正好落在
   旧 worker 刚被 SIGKILL、probe 与 pool 又在交接的窗口里。旧 `#prewarmRoute` 只从磁盘 catalog 取
   route，因此无法预热。

**修法**：

- `provider.ts` 新增模块级串行门 `withProfileChildGate`（`profileChildGate` promise 链）：**所有**
  profile child 的 spawn 都在门内，直到 child 启动完成（池的 child 还会在门内 publish）；
  `withProfileProbe` 走同一道门，并且：① 门内先复用本连接已 publish 的常驻 child（一个 profile
  一个 listener，再起一个必定 EADDRINUSE），`awaitResident`（`#awaitPoolSpawn`）在门外等，避免与
  门的持有者互等死锁；② probe 也先做一次有界跨进程回收等待（`awaitPreviousSharedDshRecord`，
  从 `#awaitPreviousSharedDsh` 提取，断口语义不变）；③ probe start 之后一定 `kill()` 并
  `waitForExit(PROBE_EXIT_TIMEOUT_MS = 10 s)`（超时一行 stderr，不静默），让端口真的还回来。
- `dsh-process.ts` 新增 `DshProcessOptions.deferRoute` 与 `pinRoute()`：`start()` 在
  `deferRoute` 时跳过 process-level `initialize`（不读 route、因此不需要磁盘 catalog），首个会话
  在 `#acquirePoolProcess` 里先 `pinRoute(自己会话的 route)` 再 attach；`initializeRoute: false`
  （probe）语义不变。
- `provider.ts#prewarmSharedDsh` 冷缓存不再跳过：用 `FALLBACK_ROUTE` + `deferRoute:true` spawn，
  stderr 记「with no route: the profile's catalog is not on disk, so the first session pins its own
  route」。**没有**去放宽缓存指纹——profile 改了就该失效（FIELD-NOTES 58 的老教训：不要把陈旧的
  目录缓存成事实）。

**根因边界（推断，未真机复验）**：13:50:03.79 撞端口的那个「别人」到底是 probe 还是旧 worker 的
child，日志只能证明「新进程在 57.4 发起 pool spawn、03.79 bind 失败、04~05 之后端口自由」；record
等待在 57.4 时没有产生等待日志，说明当时没有可信的旧 child 记录（旧 worker 的 child 已在 13:49:39
前退出，否则 catalog probe 不可能在 57.2 成功 bind）。所以修法按「两类 child 都不许在端口被占时
spawn」而不是「只修旧 child 等待」来做，两种情况都覆盖。

**验证（离线，2026-11-15）**：新增 `harness/profile-child-gate-check.mjs`，假 `dsh` 真监听端口
（`DSH_FAKE_PORT`）、SIGTERM 后延迟退出（`DSH_FAKE_EXIT_HOLD_MS`）、退出日志（`DSH_FAKE_EXIT_LOG`）。
**未修复 HEAD 副本：7 failed / 6 passed**（connect 零 spawn 且 `prewarm skipped`；pool 在 probe 退出前
spawn、`listen EADDRINUSE`；orphan 未回收、无 SIGTERM 日志）；修复后 **14/14**。既有检查更新后
全绿：`reload-port-race-check` 51/51、`pool-prewarm-check` 49/49（g 改为冷缓存仍预热）、
`catalog-cache-check` 13/13（内存层由常驻 child 承接；新进程用例先关本进程连接）。`npx tsc --noEmit`
0 错。

**未验证/边界**：① 没有 running daemon / 真机 Paseo UI 复验（任务书禁止 reload/重启）；「重载后
首开不再撞端口、预热在冷 catalog 下也起」需要在真机再跑一次 reload 观察；② 真机冷缓存预热的
收益取决于 profile 冷启动时间（实测 spawn→listening +8.4 s、→可用 +23.2 s），本轮只把它从用户
窗口挪到插件加载窗口，未测真机端到端；③ 假桥的「固定端口」是 `127.0.0.1` 的一个真实 listener，
与用户 profile 的 `host:port` 在语义上等价（都是 bind 冲突），但不是同一个地址；④
`plugin-check.cjs` 的真实模型回合按任务书留给后续验证包。


**补记（2026-11-15 第二轮独立验证后的返修）**：

- **在飞预热 join 的确定性**（验证报告 P2）：首个会话撞上预热**在飞**的 spawn 时，旧补丁让它 join
  一个 env 为空的 child，非身份键只给警告；而预热**已发布**时同一会话走 `#retireUnusedPrewarmFor`
  退役重起、键生效——同一输入两种结果。修法：`#acquirePoolProcess` 先 `#awaitPoolSpawn()` 等预热
  发布，再走同一条退役路径；`#ensurePoolProcess` 在 publish（仍持有串行门）时就把
  `#poolPrewarmed` 置成 `#prewarmSpawn`，使“预热 continuation 还没跑”不再影响判定。冷缓存
  `deferRoute` 预热 `start()` 立即返回，所以这条等待对真实会话是毫秒级、不是整台 profile 启动。
  `multi-session-check.mjs` 回到 49/49（未改判据）。
- **`subagent-check.cjs` 一条断言随设计作废**（验证报告 P2）：`failopen` 拒的是 `pinRoute` 的进程级
  `initialize`，失败点在 `pinRoute()` 不在 `start()`；共享 child 保持存活（可能正在服务别的会话）
  是对的。断言改为「重试复用同一 child 并重发 `initialize`（route 重新 pin），不多起 child」+
  「close 后该 child 恰好退役一次」（检查总数仍 131）。**产品行为未改**。
- **M1 变异暴露检查漏洞并补齐**：删掉 `withProfileProbe` 的 `withProfileChildGate` 时，加场景前的
  `profile-child-gate-check` 仍 14/14（验证报告实测，原检查只有顺序请求）。新增「同一连接并发
  两条 catalog」场景，用 `DSH_FAKE_EXIT_HOLD_MS=1200` 让两个 probe 的 spawn/exit 区间必须不重叠；
  M1 红（`1 failed / 17 passed`：`…alive …1077→2326 | …alive …1081→1144`），还原后 18/18。
  **经验**：门/串行类的修复不能只靠顺序场景断言，必须有一个真正交叉的并发输入。
- **第二轮必跑**（均 `env -u DSH_HOME`，假 dsh/一次性 DSH_HOME）：`npx tsc --noEmit` 0；
  `bridge-assets` 2/2；`plugin-build` 86；`fake-bridge-multi` 23/23；`harness-gates` 68/68；
  `dsh-api-contract` 20/20；`concurrent-open` 15/15；`shared-process-cwd` 13/13；
  `identity-env` 17/17；`process-crash` 24/24；`open-degrade` 8/0；`reload-port-race` 51/51；
  `catalog-cache` 13/13；`steer` 34/34；`jobs-timeout` 13/13；`plugin-check --self-test` 通过；
  `style-check` 254/254；`multi-session` 49/49；`pool-prewarm` 49/49；`subagent-check` 131/131；
  `profile-child-gate` 18/18（含 M1 红/绿两次）。

## 第三十五轮：每次 open 都把全仓会话日志首帧解一遍（2026-11-15）

### 109. `paseo/subagents` 为一条归档血缘付全仓扫描 + 每次重读整棵子代理树：打开会话的固定 0.75s + 每子代理 0.3s

**症状**：重开有子代理的会话几乎都会撞插件 4s 预算（43 次命中里的 36 次配对到
`Agent resumed from persistence`；新建不命中但 `agent.create.request` p50 从 ~1.0s 涨到 2.2s）；
同一会话重复 `paseo/subagents` 每次都是 3.5–5.5s，与子代理数线性相关。

**根因（两条，都在桥内，与 DSH 无关）**：
1. `paseo/subagents` 要判「该子代理是否在某个已归档祖先之下」，旧实现为此调用
   `#sessionHeaders()` → `sessionPersistence.list()`，把**全仓每份会话日志的 zstd 首帧都解一遍**
   建 header 表；空仓 1–4ms、全量仓（2585 会话 / 178 项目目录）747–837ms，且**每次 open 都重做**，
   新建会话也照付。实际只需要 opened session 自己的 header（它是不是 subagent、父是谁）与
   其上祖先链——listing 行本来就带着每个后代的 catalog 父边。
2. 树读取 `subagents.listDescendants` 对每个节点 `observeSession`（读整份子日志算
   `subagentCatalog` 投影），桥每次重发、`sessionQuery` 的 observation 缓存容量只有 5，
   10 子代理 ≈ 3.0s、25 个 ≈ 5.4s，同一会话无变化再调也一样。

**修法**（`dsh-bridge/lib/server.js`）：归档血缘改「行边 + opened root 祖先链懒读」——
`archivedSessionIds` 为空时零 IO；非空时只对 opened root 及其祖先按 id `persistence.stat()`
取 header（子会话 header 一次都不读：`dsh-subagent` 的 `childSessionMeta` 保证 catalog 子会话
`origin:"subagent"` 且 `parentSession =` 行里的 `parentId`）。树读取加 LRU 缓存（8 个 root），
校验 token 分两类：cold 节点用 `stat().revision`、live 节点用本进程 `session/event` 里
`subagent/catalog` 维护的世代计数器（普通回合不冲缓存）；**归档状态绝不缓存**，每次从
`workspaceRegistry` 重读重算，所以归档根仍会在缓存命中路径下隐藏整棵树。缓存层任何失败只降级为
重新读树，不改答案。

**第二轮补修（缓存构建竞态）**：建缓存要跨两个 await——先读树，再逐 cold 节点 `stat()` 收校验 token
（实测 ~50ms/个）。若 `subagent/catalog` 事件落在**第二个**窗口，live 父的 token 会记下已 +1 的世代
而 rows 还是旧形状，下一次调用就拿新世代匹配上自己、把旧树钉住（新子代理行要等下一次 catalog
事件才出现 = 静默丢行）。修法：`subagentCatalogEvents` 单调计数器在两次 await 后各比一次，任一变过
就不缓存；检查里用「park 住 cold root 的 stat、期间触发 live 子会话的 catalog 事件」确定性复现，
旧实现红 132/134、修后 134/134。

**第三轮补修（token 不得晚于 rows）**：若「读树 → 收 token」之间**另一个 OS 进程**（用户手工
`dsh resume` 了树里一个在本进程 cold 的会话）向该节点追加 catalog 事实，token 记的是追加后
revision、rows 是追加前形状；进程内事件计数挡不住外部写者，旧行会被永久钉住（静默丢行）。
变体：root live:0 → close → 外部追加 → 同 id reopen，世代不增、旧 `live:0` 仍命中。
修法：缓存构建前先对 root + 上次已知节点集合取 **pre-token**，读树后取 **post-token**，只有
id 集相同且两样本逐项相等才写缓存（首次见到的节点没有 pre-token → 本次不建，下一次打开再建；
正常路径因此第 2 次建、第 3 次命中）；`session/close` 时清掉提到该 id 的缓存条目并删掉它的
live 世代（`#forgetSubagentListings`，顺带把世代表收敛为只含 live 会话，P3）。检查用可 park 假
`stat` 确定性地造「外部写者落在窗口内」与「close→追加→reopen」两种输入：pre-r3 实现红 9 条
（133/142），修后 142/142。

**实测**（一次性 DSH_HOME + 真实 2585 会话仓，零模型回合）：真实 open 顺序的新会话
755/702ms → **7/1ms**；无子代理会话活 root 746/703/684ms → **2/1/0ms**；10 子代理会话
3682/3611/3512ms → **3400/583/488ms**；12 子代理 2811 → **2674/566**。冷首次直接 RPC 的
122–166ms 残余是 DSH `findLog` 扫 178 个项目目录（~80ms）+ 首次惰性初始化，不是被修的扫描。

**为什么不顺手收紧 4s 预算**：冷树第一次仍要 ~3.4s（逐子日志读，缓存救不了第一次），插件随后
逐子读 history ~1.3s；收紧预算会让每次重载的每个会话在 ready 前放弃整棵树，而**已 settle 的
子代理在 ready 后没有 live 帧可补**（第 106 条同族）。预算保持 `4_000`，等冷树读取也降下来再谈。

**判据**：`harness/bridge-server-check.mjs` 新增 18 条（S1 不许再调 `sessionPersistence.list()`、
缓存命中不再 `listDescendants`、四类变化立即失效、归档命中路径仍隐藏、live catalog 事件失效），
先红后绿 122/131 → 131/131，第二轮竞态 3 条再红 132/134 → 134/134；`dsh-api-contract-check` 登记 `dsh-session-persistence` 的
`list`/`stat`/`open`。**动了 `subagents()` 的读取/缓存/归档判定必跑这两条 + `archived-lineage-check`
+ `archive-registry-check`。**


## 第三十六轮：Paseo 0.16 正式版的契约与检查入口（2026-11-16）

### 110. 宿主修复、公开 provider 能力与夹具更新是三件事

0.16.0 正式包保留子代理关闭前的 canceled/failed 状态，并串行处理 replace/Stop；
但历史重放仍在 `agent-manager.js:3508,3563` 丢掉 turnId，direct-provider SDK 也没有
`background_work` / stopBackgroundWork。不能把相邻修复当成已有自有实现的稳定等价替代，
jobs pill、shared DSH 回收与撤回提示仍保留。完整取舍在 [适配矩阵](PASEO-016-ADAPTATION.md)。

本轮把六个捕获句柄的旧 `server.on` hook 迁到正式 `addHook`，对应 fake server 也移除旧 on
入口，避免测试借兼容层通过却没有测试新契约。此前 profile gate 增加 pinRoute、桥入口增加
shellEnv 时遗漏了两个夹具，产生假红；因此新增 push/PR gate，和 upstream sync 共用
`harness/offline-checks.cjs`，不再等上游有新提交时才验证本仓改动。

公开文档曾把 doctor 描述为只读，但它已复用 DSH `--dump-config`，会重写生成的 cordis.yml；
文案已订正。完整验证与真机验收分别记录，离线通过不代表插件已经安装或发布。

### 111. 本机离线通过不等于 portable；聚合夹具也不能证明目录订阅可达

2026-11-16 复核发现三处问题：

- `offline-checks` 把 `mcp-stdio-check` 纳入无需 DSH 的清单，但后者必须加载已安装 DSH 的
  `dsh-subprocess`。GitHub Node 22 runner 因缺包报 ENOENT。本机装有 DSH 才会通过。
  修复将它从 portable 清单拆出，仍保留为 MCP stdio 改动的本机必跑项；不做缺包即跳过算绿。
- 三个 pill 未在 `agents.list` 目录订阅和分页传 `includeBackground`。徽标聚合器虽有后台 agent
  规则，真实目录默认不返回它们。两条查询路径都显式选择包含后台 agent；贡献函数回归用会过滤
  background 的目录夹具，断言首批和后页 agent 均建立订阅，且数据实际进入徽标 store。
- 已结束的订阅遇上「重连分页在飞 → live upsert → 后页返回该 agent」时，tombstone 会连恢复
  订阅一起跳过。现在只保护 metadata，不跳过当前 entry 的 ended 恢复；已经移除、不合资格或
  terminal 的 entry 仍不被复活。回归同时检查重开、实时 metadata 保留及反向的删除/关闭场景。

复核另纠正一处假宿主反例：直接调用已关闭流的答案回调会覆盖新数据，但 Paseo 0.16 SDK 的
`subscribePluginRpc` 在 `closed` 后丢弃事件。该反例绕过了真实封装，不能作为线上迟到帧缺陷的
证据；本轮没有为它另造一套流代号。测试要保留真实边界，不能用比宿主更宽的夹具证明线上故障。
## 第三十七轮：空闲回收否决、提问/拒绝路径与 DSH 插件页（2026-11-19，跟上游）

### 112. 宿主只认协商到的能力位：没声明 `session.can_stop_runtime`，Paseo 空闲回收直接释放会话

**症状**：会话空闲一小时后，DSH 进程里还在跑的后台 shell（jobs）、运行中的子代理、定时提醒
一起消失，界面上没有任何报错。用户看到的是「过一阵子我的任务就没了」。

**根因**：Paseo 0.16.1 的回收器先排除自己的前台工作（`runtimeHasNoPendingWork`，见
`@getpaseo/server/dist/server/server/agent/agent-manager.js:1284-1297`），再看 provider 有没有
协商 `session.can_stop_runtime`（`idle-runtime-cleanup/index.js:29-40`）：**没声明就不问直接回收**。
而「保留/释放」判定的是 DSH 进程这一侧看不见的工作——后台 shell、子代理、定时提醒都只存在于
DSH 进程内。宿主问到时，它只给 10 s（`plugin-provider.js:512-524`），超时或 `request.failed`
都按「保留运行时」处理。

**fork 与上游的结构差异**：上游（0.2.26）一个 bridge 进程只服务一个 root 会话，所以
`1867f0e` 让 root 问「本进程全部 live agent」。fork 的 provider 是一个进程池 —— 一个 DSH 子进程
服务同一连接的所有 root 会话，`#releasePoolProcess` 明确「最后一个 claim 归还也不回收子进程」。
因此释放一个 root 只会结束**该 root 的 agent 及其原生子代理子树**，其他 root 的会话不受影响：
桥的 `paseo/activity` 范围是「被释放的会话 + 它的子代理子树」，root 与 child 同一条规则。
子会话 id 映射也按 fork 结构走：Paseo 的 child provider id 是 `agentId:sub:<原生 id>`，桥侧只认
原生 id（`DshChildSession.nativeId`），root 用 `DshSession.dshId`。

**修法**：

- `dsh-bridge/lib/activity.js`：`runtimeActivity` 用 DSH 自己的归档准入
  `ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))` 回答每
  个范围内的会话，条目按 stdio 形状收窄（family 没有可识别 kind 也算活动）。缺 `ctx.waterfall`、
  缺 `ctx.agents.list`、waterfall 返回非数组都**抛错**；答案为空才表示「没有会丢的工作」。
- `dsh-bridge/lib/server.js`：新增 `paseo/activity`（只认本桥 initialize 过的 root 或已登记的
  原生 child，其他 id 一律 `unknown session`），分发表接线。范围来自桥自己的 `children` 表，
  表里没有的 live child 用其会话 header 的 `parentSession` 补链。
- `paseo-plugin/server/dsh-process.ts`：`activity(sessionId)`，8 s 超时（先于宿主的 10 s 失败，
  让日志说清原因），答复不是数组就抛错。
- `paseo-plugin/server/session.ts`：`canStopRuntime` 把 Paseo provider id 映射到原生 id，
  活动非空时写一行 `kept <id> running for DSH work: <kind> "<label>" (in <native id>)`；
  已关闭会话直接 `true`（进程都没了，没有可丢的工作）。child 的 `session.opened` 能力位必须
  一起带上——宿主对 child 的门控读的是 child 自己协商到的能力（`plugin-provider.js:1032`）。
- `paseo-plugin/server/provider.ts`：声明能力；`session.can_stop_runtime` 分支只回它自己的事件
  （`request.completed` 是无效答复），任何异常走 `send()` 的 `request.failed`。

**验证**：`paseo-plugin/test/runtime-activity.test.cjs` 15 例（桥范围/失败要响亮、桥
`paseo/activity` 的表、假 process 驱动的 `DshSession`、child 能力位、provider 对未知会话回
`request.failed`）；`harness/plugin-check.cjs` 新增真机段（空闲 `canStop:true` → 回合中 false →
中断后 true → 未知会话 `request.failed`）。变异：`canStopRuntime` 直接 `return true`、
waterfall 缺失时返回空、范围改成全部 live agent、child 能力位摘掉——各自使对应断言转红。

### 113. 多选回答按逗号切分：标签里的 ", " 被拆成假选项，"其他"文字被当成选项标签

**症状**：多选卡片选 "Red, warm" 与 "Blue" 时模型收到三个标签 `["Red","warm","Blue"]`；"其他"里输入
的文字同样被拆成若干"标签"。DSH 不校验标签是否真在选项里，所以没有报错、没有失败——只是模型被告知
了用户没选过的选项（静默降级）。

**根因**：Paseo 的多选卡片把所选标签与"其他"文字用 ", " 拼成一个字符串
（`updatedInput.answers[<header>]`），而 `selectAnswer` 对它 `split(",")`。标签本身可以含 ", "，
所以这个字符串**没有可靠的分隔边界**。

**修法**：按问题自己的选项标签读这个字符串（`readMultiSelect`）：每个位置取"最长、且后接 ', ' 或
正好到串尾"的标签，剩下的部分才是用户输入的文字（Paseo 总把"其他"追加在最后）。单选保持原逻辑：
完全等于某标签才算标签，否则进 `custom`；无选项的题一律按 `custom`。`deny` 分支（dismissal note
进 `custom`）与 `planAnswer` 不变。

**判据**：`paseo-plugin/test/question-answer.test.cjs`。旧实现红证据：`'Red, warm, Blue'` →
`["Red","warm","Blue"]`；无选项题 `"ship it"` → `["ship it"]`（应当是 `custom`）；修后 9/9 绿。
**动了 `selectAnswer` 必跑该测试。**

### 114. 拒绝并停止（`interrupt: true`）被忽略：用户点了停止，回合继续跑

**症状**：权限卡上"拒绝并停止"，宿主在 deny 回执里带 `interrupt: true`；插件只 resolve 卡片，
模型继续跑完。宿主把"停止"表达在权限回执里，没有第二条停止请求，所以插件不处理就没人处理。

**根因**：`resolvePermission` 不看 `interrupt`；卡片只完成了"回答"这一半。

**更正（2026-11-19，用户真机 + 宿主源码）**：Paseo 0.16.1 的界面**没有**"拒绝并停止"按钮。
web 端拒绝只发 `{behavior:"deny", selectedActionId, message:"Denied by user"}`，不带 `interrupt`；
`interrupt` 只出现在宿主协议 schema、Codex 适配器内部（MCP elicitation 取消）和测试夹具里。
所以上面的"症状"在 0.16.1 上用户触发不到，本修复是对协议字段的前向兼容处理，真机不可验。

**修法**：resolve 之后，若 `deny && interrupt === true`，中断**提出请求的那个会话**：root 卡走
`interrupt()`（它自有回执上限与本地兜底）；子会话提升上来的卡按 pending 记录里的 `sessionId`
找到 child，用其 native session id 发 `session/cancel`。中断失败写日志，不静默吞。

**边界（未验证）**：本 fork 的桥 `session/cancel` 只认 Paseo 根会话（native 子会话不在桥的
`sessions` 表里，`dsh-bridge/lib/server.js` 的 `cancel()`/`owns()`），上游 0ad6416 依赖的桥内子
会话分支在这里没有。所以 child 卡的中断请求今天会被真桥拒绝并留下失败日志；要真正生效必须改桥
（范围外，见第 43 条同族缺口）。另外 child 卡在真机上**不可达**，且是两层：① 真桥的提问/审批
转发都以 `owns()` 为门（提问 `dsh-bridge/lib/index.js:217-218`、审批 `dsh-bridge/lib/approval.js:10-12`），
native 子会话不在桥的 `sessions`/`sessionCreations` 里，子会话的提问与审批永不发给 Paseo；② 更前面，
DSH 0.2.2-rc.3 的 `user-questions` 服务对 `origin:"subagent"` 的 agent 直接抛 `DELEGATED_CALLER`
（`@deepseek-ai/dsh-user-questions/lib/index.js:539-543`；子会话 origin 由
`@deepseek-ai/dsh-subagent/lib/index.js:300` 写入）。因此让 child 卡真正生效不止要改桥（补
`subsessions` 分支），还要 DSH 允许子代理提问——后者不受本插件控制。插件侧先把协议形状发对，
假桥检查钉住"只取消那个 child、不碰 root"（只证插件路由，不证真机可达）。

**判据**：`question-answer.test.cjs` 集成两条：child 卡 deny+interrupt 只产生 `session/cancel`
(child native id)、root 卡 deny+interrupt 取消 root、不带 `interrupt` 不产生 cancel 帧（断言取
假桥请求日志的协议边界）。**动了 `resolvePermission` / `#interruptAfterDenial` 必跑。**

### 115. 两张待答卡片共用一个 id：后一张顶掉前一张（**防御性修正**）

**症状（结构性风险，非实测复现）**：`#pendingPermissions` 按卡片 id 做键；若同一会话真的同时存在
两张由同一字面量派生的待答卡，后注册的 promise 会**覆盖**前一张——被覆盖的 DSH 请求永远得不到
回答，只能等 DSH 自己的超时。

**根因（已按 VB 订正，2026-11-19）**：问题/计划卡的 id 由 DSH 请求的 tool-call id 派生；本 fork 的桥
profile 以**无 config** 方式装配 `tool-ask-user`（`dsh-bridge/cordis.patch.yml:29-31`），于是走该工具
的 **legacy** 默认模式（`@deepseek-ai/dsh-tool-ask-user/lib/index.js:212-222`）；legacy 的 `execute`
调 `ctx.userQuestions.ask({ questions, agent, signal })` **不带 `wait`**（同文件 `:304-315`），桥组帧
时 `callId: request.wait?.callId === undefined ? null : …`（`dsh-bridge/lib/index.js:224`）→ 该会话
所有 legacy 问题卡都派生 `${sessionId}:question`。

> **原文保留 + 更正**：本条最初把 `callId: null` 归因于"带 timeout 的 `ask_user_question` 走
> `askTimed`、请求不带 `wait`"。**该归因已被独立验证（VB §5）推翻**：`askTimed` 在服务层调
> `ask()` 前自行注入 `wait: { callId, timed: true }`（`@deepseek-ai/dsh-user-questions/lib/index.js:621-638`），
> 桥对 timed 请求拿到的是**真实 callId**（`callId:null` 只发生在 legacy 路径）。

**可达性（未验证，倾向不可达）**：`ask_user_question` 未声明 `isConcurrencySafe`，DSH 工具流水线
只把**显式返回 true** 的调用判为 parallel，其余一律 exclusive（`@deepseek-ai/dsh-tools/lib/pipeline.js:284-289`），
而 legacy ask 会阻塞它所在的 step，所以正常流程下同会话看不到两张同时 pending 的 legacy 卡。要出现
同 id 需非常规路径（例如请求被放弃后插件 pending 未清、下一张卡再取同一字面量），本包**未构造出该
场景、未做真机复现**。root/child 之间冲突在本 fork 不成立：id 带会话前缀，`harness/subagent-check.cjs:240-250`
用假桥钉住了两卡 id 不同（该用例只证插件路由，不代表 child 卡真机可达，见 114）。

**修法（保留，定位为防御）**：生成 id 时对已 pending 的 id 加数字后缀（`uniqueCardId` + `#nextCardId`），
第三张跳过已用的后缀；会话前缀照旧。工具审批不走这里：它的 id 带桥的每请求 UUID
（`dsh-bridge/lib/approval.js` 的 `randomUUID()`），本来唯一，而 abort 路径要按这个确切 id 回写。
上游 e320298 加后缀的动机里还包含"**sibling sessions** 可撞同一 tool-call id"——那一刻上游卡 id
不带会话前缀，本 fork 已用 `${sessionId}:` 前缀消除该类别。

**判据**：`question-answer.test.cjs` 的 `uniqueCardId` 四组（无冲突原样返回、冲突加后缀、第三张
跳过已用后缀、本身像后缀的 id 仍再加后缀）先红（导出不存在）后绿。这是 **id 派生层的判据，不证明
真实可达性**；可达性按上文记为未验证。


### 116. `dsh plugin` 不是 pnpm 转发：它是 plugin-manager（自带锁、自带 bundle 激活）

2026-11-18 移植上游 0.2.22 的「DSH Plugins 页」时，按任务书核对本机 DSH `0.2.2-rc.3` 的
`dsh plugin` 子命令与锁文件形状，上游注释里的两个假设都要修正（都是「照文档/照 help 写会
静默坏」的类型）：

- **`dsh plugin` 的 help 仍写「forwarding the remaining arguments to pnpm」**，实现却调
  `@deepseek-ai/dsh-plugin-manager` 的 `runPluginCommand`：它在 120s 等待窗口内持有
  `<profile>/package.json.lock`（`@deepseek-ai/dsh-atomic-write` 的 `withFileLock`，`wx`
  创建、内容 `` `${pid}\n` ``），安装完成后把新 bundle 追加进 `dsh.profile.bundles`，
  没有 `dsh.bundle` 的包只当普通依赖并在 stderr 告警。所以「安装后还要用户手动启用」
  这一推断是错的：只有普通依赖需要用户理解它不生效。`view <name> version --json`
  返回 JSON 字符串（`"4.6.7"`），`view <spec> --json` 返回 registry 文档。
- **死持有者的锁来自异常终止（如 SIGKILL），不是正常初始化。**（2026-11-19 复核更正，VD 推翻
  原成因）验证代理在 6 个全新的一次性 `DSH_HOME` 里各跑一次 `dsh plugin view`，命令退出后
  **都没有**残留 `package.json.lock`；20ms 轮询的 128 次采样中 120 次看到锁、8 次没有，进程
  退出后 `AFTER=no`——锁只在命令执行期间存在。只有**强杀**（SIGKILL，exit 137）才残留一把
  持有者已退出的锁。证据：`/tmp/paseo-dsh-orch/verify-D/evidence/v4-lock-matrix.log`、
  `v4-profile-probe.log`、`v4-lock-poll.log`、`v4-kill.log`（验证报告
  `/tmp/paseo-dsh-orch/verify-D.md` V4 节）。
  页面的「死持有者锁回收」逻辑**保留**，作为异常终止的防御：否则一次 SIGKILL 会让下一次写
  白等满 120s 再报 `lock-timeout`——用户看到的是「锁超时」，而不是真正的原因。
  **原文保留（成因错误，作对照）：**「profile 初始化会留下死持有者的锁。在一次性 `DSH_HOME`
  里 `dsh plugin --profile probe view zod@4.4.3 --json` 之后，profile 目录里留下一个
  `package.json.lock`，内容是已退出进程的 pid；下一次 `dsh plugin add` 由 DSH 自己接管该
  锁。」— 该观察不成立，不是正常初始化产生的。
- **释放语义两侧不同，别照抄。** DSH 的 `withFileLock` 在 `finally` 里无条件 `rm`；页面采用
  更严格的「只释放自己仍持有的锁」，因为页面写可能被杀、随后 DSH 接管；无条件 unlink 会删掉
  新持有者的锁并让两个写者同时进 manifest。这个差值写在 `server/dsh-plugins.ts` 的注释里，
  由 `paseo-plugin/test/dsh-plugins.test.cjs` 的「锁在写入期间被接管时不得删除」钉住。
- 复现与验证命令在 `harness/plugins-lock-check.cjs` 头部；注意 `dsh plugin view` 一次就会
  初始化 profile 文件（**但不留锁**，残留锁来自异常终止），核对时一律用一次性 `DSH_HOME`。

### 117. DSH 插件页把正常工作的包标成「缺失」：只查了 profile 自己的 node_modules

2026-11-18 合入插件页后用户真机发现：真实 profile（`~/.dsh/profiles/paseo`）里
`dsh-paseo-bridge`、`@deepseek-ai/dsh-web-app`、`@deepseek-ai/dsh-experimental-*` 全显示
「缺失」，而它们都被 DSH 正常加载（doctor 全绿）。根因在 `server/dsh-plugins.ts` 的
`#describe`/`readInstalledPackage`：只查 `<profile>/node_modules/<name>`，且只把
`@deepseek-ai/dsh-base` 当官方包。

DSH 自己的解析（`@deepseek-ai/dsh-app-boot/src/profile.ts:629-637` `packageDirFromAnchor`、
`:651-662` `resolveBundleDir`）是**先安装锚点、后 profile 锚点**：

- 安装锚点 = 运行中 dsh 包自己的 `package.json`（launcher 用
  `new URL("../package.json", import.meta.url)` 得到）。所以 in-box 的 `@deepseek-ai/*`
  bundle 永远从**运行中的安装**加载，profile 里即使也装了一份，加载的仍是安装那份
  （README 明写这个 installation-first 是契约）。
- profile 锚点 = `<profile>/package.json`，用 Node 原生 node_modules 链：先
  `<profile>/node_modules`（pnpm 依赖），再 `$DSH_HOME/profiles/node_modules`（桥的共享锚点），
  再往上到祖先 node_modules。
- 实测（只读）：真实 profile 锚点只解析到 `dsh-paseo-bridge`（共享锚）与
  `dsh-prime-memory` 等 profile 依赖；`@deepseek-ai/dsh-web-app`/`dsh-base`/`experimental-*`
  只有安装锚点能解析到——这正是显示「缺失」的原因。

修法：`DshPlugins.resolveBundlePackage()` 用 `createRequire(anchor).resolve.paths(name)` 按
上述顺序（安装→profile）解析；`official` 的判据从「名字是 dsh-base」改成「解析来自安装锚点」。
官方包显示安装副本的版本，且不可卸载/不可更新（它们跟随 DSH 升级）；共享 `profiles/node_modules`
与 profile 的包同等对待；三处都解析不到才显示「缺失」。安装锚点从本页要 spawn 的 `dsh` 可执行
文件推出（POSIX 走 npm 全局 symlink 的 `realpath`，Windows 复用 `server/dsh-command.mjs` 给
的包内入口）；认不出的 wrapper 降级为只按 profile 解析（base 行保留回退，避免误报缺失）。

没有复用 DSH 内部函数：`dsh-app-boot` 不是本插件依赖，动态 require 安装树里的内部符号属于
新增内部服务依赖（且 `dsh-api-contract-check` 只能按 import 检查）；这里复用的是**顺序**这个
契约，注释写明了对应 DSH 的 file:line。未新增任何 DSH 内部 import，契约检查不变（27/27）。

回归：`paseo-plugin/test/dsh-plugins.test.cjs` 新增 5 条（profile 自己的 node_modules、共享
`profiles/node_modules`、安装目录、安装副本优先于 profile 副本、真缺失仍为 missing）；
先红后绿（前四条里共享/安装/优先三条在旧实现上红，profile 与真缺失两条是既有行为的对照）。
真实 profile 只读清单（`new DshPlugins().list()` + 逐包 `resolveBundlePackage()`）11/11 行
installed，0 行 missing，5 个官方包 version `0.2.2-rc.3`、origin `installation`。

### 118. Paseo 0.17.3 扫描内嵌桥时耗尽调用栈

2026-11-24，本机从 Paseo 0.17.1 升到 0.17.3 后，daemon 仍在运行，`dsh-paseo` 加载失败，
`deepseek-harness-native` 未能注册。宿主报 `paseo-plugin-server-runtime-boundary` 的
`Maximum call stack size exceeded`。用 0.17.3 的 `compileDirectoryPlugin` 对照编译，升级前
的提交 `fe97ecc` 连同 0.17.1 SDK 也报同样的错。升级期间的 provider 改动无需参与复现。

第 47 条为防止工作区 diff 卡住，把 Base64 切成 76 字符一行，再用 `+` 串起来。0.17.3 的
`compiler-imports.js` 用 `ts.forEachChild` 递归扫描语法树，长串二元表达式耗尽了调用栈。
生成器保留分块，将长字符串改为数组 `.join("")`。24 个桥文件和配置模板的载荷保持一致，
最长行 85 字符。升级验收需要用目标宿主的编译器打包服务端和客户端入口，`tsc --noEmit`
与仓库自己的 `plugin-build.cjs` 走的是不同的编译路径。

恢复时只重载 `dsh-paseo`。0.17.3 的宿主编译通过，daemon worker PID 保持一致，插件状态
恢复为 `running`，模型目录返回 5 个模型，原会话历史可读取。通过生产 provider 发起的新会话
完成了真实模型回合。

### 119. 已生效的全局开关让下一次建会话重新冷启动

2026-12-12，运行中的 DSH 已经应用开关，并把新值写入 `cordis.patch.yml`。共享进程仍持有
启动时的完整配置指纹。最后一个会话关闭后，下一次读取模型目录发现指纹不符，回收空闲进程。
原先的目录查询路径没有打印回收原因，容易误判为子进程自行退出。

`settingsSet()` 收到桥回读的成功结果后，核对命名空间、字段路径、请求值和原值，再通知所属
连接。`catalog-cache.ts` 复用 `doctor-core.mjs` 的 `loadYaml`，通过 `yaml.parseDocument`
定位唯一条目里的布尔标量。用源文本范围在内存中还原这个值，保留注释、格式和其他字节。
对同一批输入计算当前和还原后的两个完整指纹。只有还原结果与该进程原指纹相同，且发出回执的
进程和 profile 仍匹配，才更新进程指纹。缓存继续按完整指纹校验。仅收到设置变化通知、
解析器缺少源码范围、配置有歧义或存在其他变动时，继续使用原有的失效保护。

**隔离复测**：使用 `prepareDshHome()` 为前后两个构建分别克隆 profile，打开会话，发送
`session.configure` 将开关从关切到开，确认成功后关闭最后一个会话，再查询 `catalog`、新建
会话并发送相同的简短问候。计时从查询目录开始，分别取 `session.ready` 和首条有文字的
`assistant_message`。本次修复前为 5065 / 7088 ms，切换后另起了一个进程。修复后为
890 / 2051 ms，全程同一 PID。时间包含模型和本机负载波动，回归判据是设置生效且不增加进程。

### 120. 原生流式高度滑行固定 60Hz，撤掉 120Hz 档（**依据未经实测**）

`90d7394` 曾让 ProMotion 设备在高度滑行速度超过 84pt/s 时按 120Hz 提交容器高度。撤掉的
理由是：长会话里每次高度提交都会触发虚拟列表 `onItemSizeChanged`，120Hz 会使重排次数翻倍。
这是按代码路径做的推断，撤除时没有在真机上测过重排次数、掉帧率或耗电。现在高度与正文共用
60Hz 节拍，离线回归在 `assistant-stream.test.cjs` 固定 500ms 内约 30 次高度更新。

**要恢复 120Hz 时**：先在高刷真机的长会话里对比两档的掉帧与列表重排次数。
