/**
 * Layer 1 automatic localization & semantic icon inference for third-party MCP
 * tools (DSH native `mcp__<server>__<tool>`, DSH gateway `mcp_call_tool`,
 * Paseo 0.20.3+ `server.tool`, and Antigravity `mcp_<server>_<tool>` /
 * `call_mcp_tool`).
 *
 * Pure, zero-dependency module:
 * - Synthesizes natural Chinese action phrases when every meaningful token in
 *   the bare tool name matches a high-confidence verb/noun lexicon (0ms, free).
 * - Returns `undefined` when any token is unrecognized so esoteric/jargon tool
 *   names fall through cleanly to Layer 2 (fast-model translation with
 *   persistent disk + client cache) instead of producing awkward half-translated
 *   strings.
 * - Infers a verified Paseo Lucide icon name from verb/domain tokens so new MCP
 *   tools get contextual glyphs instead of a wall of generic wrenches.
 *
 * @module dsh-paseo/client/mcp-auto-label
 */

export interface GenericMcpToolTarget {
  /** Outer MCP server name when known (e.g. `"openviking"`, `"magpie-hub"`). */
  server: string;
  /** Optional inner namespace inside a hub (e.g. `"context7"`, `"magpie-image"`). */
  namespace: string;
  /** Leaf tool name stripped of server/hub prefixes (e.g. `"query-docs"`, `"generate_image"`). */
  bareTool: string;
  /** Stable lowercase cache key for Layer 2 persistence (e.g. `"magpie-hub:context7__query-docs"`). */
  cacheKey: string;
}

/**
 * Exact whole-tool Chinese overrides for common single-word or idiomatic MCP
 * tool names whose meaning is clearer as a dedicated action phrase than literal
 * token concatenation.
 */
const EXACT_TOOL_LABELS_ZH: Readonly<Record<string, string>> = {
  remember: "写入记忆",
  forget: "删除记忆",
  find: "检索",
  search: "搜索",
  read: "读取",
  write: "写入",
  edit: "编辑",
  list: "列出",
  tree: "查看目录树",
  grep: "正则搜索",
  glob: "路径匹配",
  download: "下载",
  upload: "上传",
  health: "健康检查",
  ping: "连通检测",
  status: "查看状态",
  whoami: "查看当前账号",
  hf_whoami: "查看 HuggingFace 账号",
  session_history: "查看会话历史",
  generation_result: "查询生成结果",
  get_acl: "查看访问权限",
  set_acl: "设置访问权限",
  run_code: "运行代码",
  get_workflow: "获取工作流",
  get_quick_reference: "查看速查表",
  get_checklist_rules: "获取检查清单",
  find_mcp_tools: "查找 MCP 工具",
  invoke_mcp_tool: "调用 MCP 工具",
  resolve_library_id: "解析库 ID",
  query_docs: "查询文档",
  privacy_tree: "查看隐私规则树",
  privacy_resolve: "解析隐私权限",
  privacy_upsert: "更新隐私规则",
  hub_repo_details: "查看仓库详情",
  hf_fs: "浏览 HF 文件系统",
  set_setting: "修改设置",
  set_agent_model: "设置智能体模型",
  find_tools: "查找工具",
  call_tool: "调用工具",
  workbuddy_tasks_status: "查看任务状态",
  workbuddy_tasks_list: "列出任务",
  workbuddy_tasks_run: "执行任务",
  workbuddy_tasks_wait: "等待任务",
  workbuddy_tasks_claim: "领取任务奖励",
  workbuddy_tasks_streak: "查看连签",
  workbuddy_tasks_unfreeze: "解除任务冻结",
  workbuddy_tasks_campaign: "查看活动任务",
};

/** Leading action verbs (lowercase normalized) -> concise Chinese verb. */
const VERB_LABELS_ZH: Readonly<Record<string, string>> = {
  list: "列出",
  ls: "列出",
  get: "获取",
  fetch: "获取",
  read: "读取",
  view: "查看",
  show: "查看",
  inspect: "查看",
  describe: "查看",
  browse: "浏览",
  open: "打开",
  search: "搜索",
  find: "查找",
  query: "查询",
  lookup: "查询",
  grep: "搜索",
  glob: "匹配",
  match: "匹配",
  create: "创建",
  add: "添加",
  new: "新建",
  insert: "插入",
  register: "注册",
  write: "写入",
  save: "保存",
  store: "保存",
  put: "写入",
  set: "设置",
  update: "更新",
  edit: "编辑",
  modify: "修改",
  patch: "修改",
  change: "修改",
  rename: "重命名",
  replace: "替换",
  upsert: "更新",
  delete: "删除",
  remove: "移除",
  rm: "删除",
  drop: "删除",
  clear: "清空",
  clean: "清理",
  purge: "清理",
  reset: "重置",
  cancel: "取消",
  stop: "停止",
  abort: "中止",
  kill: "终止",
  close: "关闭",
  pause: "暂停",
  resume: "恢复",
  start: "启动",
  run: "运行",
  exec: "执行",
  execute: "执行",
  invoke: "调用",
  call: "调用",
  trigger: "触发",
  send: "发送",
  post: "发送",
  publish: "发布",
  push: "推送",
  pull: "拉取",
  sync: "同步",
  refresh: "刷新",
  reload: "重载",
  check: "检查",
  verify: "校验",
  validate: "校验",
  test: "测试",
  audit: "审计",
  review: "审查",
  lint: "检查",
  analyze: "分析",
  analyse: "分析",
  diagnose: "诊断",
  debug: "调试",
  fix: "修复",
  repair: "修复",
  resolve: "解析",
  parse: "解析",
  format: "格式化",
  convert: "转换",
  transform: "转换",
  translate: "翻译",
  explain: "解释",
  summarize: "总结",
  summarise: "总结",
  generate: "生成",
  gen: "生成",
  render: "渲染",
  build: "构建",
  compile: "编译",
  deploy: "部署",
  install: "安装",
  uninstall: "卸载",
  enable: "启用",
  disable: "禁用",
  download: "下载",
  upload: "上传",
  export: "导出",
  import: "导入",
  copy: "复制",
  move: "移动",
  clone: "克隆",
  merge: "合并",
  diff: "对比",
  compare: "对比",
  watch: "监听",
  subscribe: "订阅",
  unsubscribe: "取消订阅",
  remember: "记住",
  forget: "遗忘",
  recall: "召回",
  archive: "归档",
  restore: "恢复",
  navigate: "访问",
  click: "点击",
  hover: "悬停",
  scroll: "滚动",
  screenshot: "截图",
  capture: "捕获",
  snapshot: "快照",
  evaluate: "执行",
  wait: "等待",
  count: "统计",
  stat: "统计",
  stats: "统计",
  pin: "固定",
  unpin: "取消固定",
  spawn: "创建",
  fork: "派生",
  interrupt: "中断",
  sleep: "等待",
  followup: "跟进",
  suggest: "推荐",
  notify: "通知",
  report: "汇报",
  assign: "分配",
  delegate: "委派",
  present: "交付",
  compact: "压缩",
  rewind: "撤回",
  undo: "撤销",
  redo: "重做",
  rollback: "回滚",
  scan: "扫描",
  probe: "探测",
  preview: "预览",
  focus: "聚焦",
  select: "选择",
  submit: "提交",
  approve: "批准",
  reject: "拒绝",
  confirm: "确认",
  ask: "提问",
  answer: "回答",
  reply: "回复",
  speak: "朗读",
  monitor: "监听",
  claim: "领取",
  unfreeze: "解冻",
};

/** Common object / domain nouns (singular & plural normalized) -> concise Chinese noun. */
const NOUN_LABELS_ZH: Readonly<Record<string, string>> = {
  user: "用户",
  users: "用户",
  group: "分组",
  groups: "分组",
  team: "团队",
  teams: "团队",
  member: "成员",
  members: "成员",
  role: "角色",
  roles: "角色",
  account: "账号",
  accounts: "账号",
  profile: "配置档",
  profiles: "配置档",
  acl: "权限",
  permission: "权限",
  permissions: "权限",
  auth: "认证",
  token: "令牌",
  tokens: "令牌",
  key: "密钥",
  keys: "密钥",
  secret: "密钥",
  secrets: "密钥",
  privacy: "隐私",
  policy: "策略",
  policies: "策略",
  rule: "规则",
  rules: "规则",
  checklist: "检查清单",
  category: "分类",
  categories: "分类",
  tag: "标签",
  tags: "标签",
  label: "标签",
  labels: "标签",
  doc: "文档",
  docs: "文档",
  document: "文档",
  documents: "文档",
  page: "页面",
  pages: "页面",
  note: "笔记",
  notes: "笔记",
  reference: "参考",
  guide: "指南",
  library: "库",
  libraries: "库",
  package: "包",
  packages: "包",
  module: "模块",
  modules: "模块",
  plugin: "插件",
  plugins: "插件",
  skill: "技能",
  skills: "技能",
  tool: "工具",
  tools: "工具",
  mcp: "MCP",
  resource: "资源",
  resources: "资源",
  template: "模板",
  templates: "模板",
  prompt: "提示词",
  prompts: "提示词",
  workflow: "工作流",
  workflows: "工作流",
  task: "任务",
  tasks: "任务",
  job: "任务",
  jobs: "任务",
  schedule: "定时任务",
  schedules: "定时任务",
  watch: "监听",
  watches: "监听",
  event: "事件",
  events: "事件",
  issue: "问题",
  issues: "问题",
  ticket: "工单",
  tickets: "工单",
  bug: "缺陷",
  bugs: "缺陷",
  pr: "PR",
  pull: "拉取请求",
  commit: "提交",
  commits: "提交",
  branch: "分支",
  branches: "分支",
  repo: "仓库",
  repos: "仓库",
  repository: "仓库",
  repositories: "仓库",
  project: "项目",
  projects: "项目",
  workspace: "工作区",
  workspaces: "工作区",
  code: "代码",
  file: "文件",
  files: "文件",
  dir: "目录",
  directory: "目录",
  folder: "文件夹",
  folders: "文件夹",
  path: "路径",
  paths: "路径",
  tree: "目录树",
  content: "内容",
  text: "文本",
  line: "行",
  lines: "行",
  snippet: "代码片段",
  diff: "差异",
  patch: "补丁",
  log: "日志",
  logs: "日志",
  history: "历史",
  session: "会话",
  sessions: "会话",
  thread: "会话",
  threads: "会话",
  message: "消息",
  messages: "消息",
  comment: "评论",
  comments: "评论",
  chat: "对话",
  memory: "记忆",
  memories: "记忆",
  context: "上下文",
  knowledge: "知识",
  graph: "图谱",
  node: "节点",
  nodes: "节点",
  relation: "关系",
  relations: "关系",
  index: "索引",
  vector: "向量",
  embedding: "向量",
  image: "图片",
  images: "图片",
  img: "图片",
  photo: "照片",
  picture: "图片",
  video: "视频",
  videos: "视频",
  audio: "音频",
  voice: "语音",
  speech: "语音",
  media: "媒体",
  screenshot: "截图",
  url: "链接",
  urls: "链接",
  link: "链接",
  links: "链接",
  web: "网页",
  site: "网站",
  html: "HTML",
  css: "CSS",
  dom: "DOM",
  tab: "标签页",
  tabs: "标签页",
  window: "窗口",
  browser: "浏览器",
  network: "网络",
  request: "请求",
  requests: "请求",
  response: "响应",
  api: "API",
  endpoint: "接口",
  server: "服务",
  servers: "服务",
  service: "服务",
  services: "服务",
  host: "主机",
  hosts: "主机",
  database: "数据库",
  db: "数据库",
  table: "数据表",
  tables: "数据表",
  record: "记录",
  records: "记录",
  row: "行",
  rows: "行",
  schema: "结构",
  sql: "SQL",
  config: "配置",
  configuration: "配置",
  setting: "设置",
  settings: "设置",
  option: "选项",
  options: "选项",
  env: "环境",
  model: "模型",
  models: "模型",
  provider: "提供方",
  providers: "提供方",
  agent: "智能体",
  agents: "智能体",
  subagent: "子智能体",
  status: "状态",
  state: "状态",
  health: "健康状态",
  metric: "指标",
  metrics: "指标",
  usage: "用量",
  quota: "额度",
  cost: "费用",
  result: "结果",
  results: "结果",
  output: "输出",
  report: "报告",
  summary: "摘要",
  detail: "详情",
  details: "详情",
  info: "信息",
  metadata: "元数据",
  id: "ID",
  ids: "ID",
  name: "名称",
  title: "标题",
  version: "版本",
  time: "时间",
  date: "日期",
  calendar: "日历",
  mail: "邮件",
  email: "邮件",
  notification: "通知",
  notifications: "通知",
  alert: "告警",
  alerts: "告警",
  quick: "快速",
  all: "全部",
  active: "活跃",
  recent: "最近",
  current: "当前",
  local: "本地",
  remote: "远程",
  batch: "批量",
  generation: "生成",
  plan: "计划",
  plans: "计划",
  step: "步骤",
  steps: "步骤",
  todo: "待办",
  todos: "待办",
  goal: "目标",
  goals: "目标",
  worktree: "工作树",
  notebook: "笔记本",
  symbol: "符号",
  symbols: "符号",
  outline: "大纲",
  slice: "片段",
  slices: "片段",
  terminal: "终端",
  shell: "命令",
  command: "命令",
  commands: "命令",
  finding: "发现",
  findings: "发现",
  wakeup: "唤醒",
  cron: "定时",
  brief: "简报",
  design: "设计",
  artifact: "产物",
  artifacts: "产物",
  subagents: "子智能体",
  teammate: "队友",
  swarm: "蜂群",
  board: "公告板",
  budget: "预算",
  input: "输入",
  stdin: "输入",
  error: "错误",
  errors: "错误",
  warning: "警告",
  warnings: "警告",
  hook: "钩子",
  hooks: "钩子",
  slot: "槽位",
  slots: "槽位",
  conflict: "冲突",
  conflicts: "冲突",
  room: "房间",
  rooms: "房间",
  scene: "场景",
  receipt: "凭证",
  receipts: "凭证",
  clock: "时钟",
  timer: "计时器",
  telemetry: "遥测",
  security: "安全",
  ast: "语法树",
  repl: "交互环境",
};

/** Stop words that can safely be elided inside Chinese verb+noun phrases. */
const IGNORED_CONNECTORS = new Set(["a", "an", "the", "of", "for", "to", "by", "from", "in", "on", "with"]);

/** Split snake_case / kebab-case / camelCase / dotted identifiers into lowercase tokens. */
export function tokenizeToolName(raw: string): string[] {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/gu, " ")
    .trim();
  if (spaced === "") return [];
  return spaced.toLowerCase().split(/\s+/u).filter(Boolean);
}

/**
 * Unwrap nested hub prefixes (e.g. `context7__query-docs`,
 * `magpie-image__generate_image`) into `{ namespace, bareTool }`.
 * Also strips a redundant `<outerServer>_` prefix when a client emits
 * single-underscore names like `mcp_context7_context7_resolve-library-id`.
 */
function unwrapHubNamespace(
  rawTool: string,
  outerServer = "",
): { namespace: string; bareTool: string } {
  const idx = rawTool.lastIndexOf("__");
  if (idx > 0 && idx + 2 < rawTool.length) {
    return {
      namespace: rawTool.slice(0, idx).toLowerCase(),
      bareTool: rawTool.slice(idx + 2),
    };
  }
  const server = outerServer.trim().toLowerCase();
  if (server !== "") {
    const prefix = `${server}_`;
    if (rawTool.toLowerCase().startsWith(prefix) && rawTool.length > prefix.length) {
      return {
        namespace: server,
        bareTool: rawTool.slice(prefix.length),
      };
    }
  }
  return { namespace: "", bareTool: rawTool };
}

function isBuiltinServer(server: string): boolean {
  const s = server.trim().toLowerCase();
  return s === "paseo" || s.startsWith("paseo_") || s === "agy-fast" || s === "agy-fast_fast" || s === "fast";
}

/**
 * Extract the third-party MCP server/tool identity from a `ToolCallData` row,
 * returning `undefined` for built-in non-MCP tools or Paseo/agy-fast tools
 * that already have curated translations.
 */
export function extractGenericMcpToolFromRow(data: {
  name: string;
  label: string;
  headline: string;
  summary: string;
}): GenericMcpToolTarget | undefined {
  const name = data.name.trim();
  const lowerName = name.toLowerCase();
  if (PASEO_RESERVED_RE.test(lowerName) || RENDER_UI_RESERVED_RE.test(lowerName)) {
    return undefined;
  }

  // 1. Proxied meta-tool calls (`mcp_call_tool` from DSH gateway, `call_mcp_tool` from Antigravity).
  if (lowerName === "mcp_call_tool" || lowerName === "call_mcp_tool") {
    const rawTarget = (data.headline || data.summary).trim();
    const lowerTarget = rawTarget.toLowerCase();
    if (
      rawTarget === "" ||
      PASEO_RESERVED_RE.test(lowerTarget) ||
      RENDER_UI_RESERVED_RE.test(lowerTarget)
    ) {
      return undefined;
    }
    const slash = /^([a-z0-9_.-]+)[/:.]([a-z0-9_.:-]+)$/iu.exec(rawTarget);
    if (slash !== null) {
      const server = slash[1]!.toLowerCase();
      if (isBuiltinServer(server)) return undefined;
      const rawTool = slash[2]!;
      const { namespace, bareTool } = unwrapHubNamespace(rawTool);
      return {
        server,
        namespace,
        bareTool,
        cacheKey: `${server}:${rawTool.toLowerCase()}`,
      };
    }
    const { namespace, bareTool } = unwrapHubNamespace(rawTarget);
    if (namespace !== "" && isBuiltinServer(namespace)) return undefined;
    return {
      server: "",
      namespace,
      bareTool,
      cacheKey: rawTarget.toLowerCase(),
    };
  }

  // 2. DSH native MCP wire name: `mcp__<server>__<tool>` (including nested hub `mcp__hub__sub__tool`).
  if (lowerName.startsWith("mcp__")) {
    const rest = name.slice(5);
    const sep = rest.indexOf("__");
    if (sep <= 0 || sep + 2 >= rest.length) return undefined;
    const server = rest.slice(0, sep).toLowerCase();
    if (isBuiltinServer(server)) return undefined;
    const rawTool = rest.slice(sep + 2);
    const { namespace, bareTool } = unwrapHubNamespace(rawTool);
    return {
      server,
      namespace,
      bareTool,
      cacheKey: `${server}:${rawTool.toLowerCase()}`,
    };
  }

  // 3. Antigravity eager MCP wire name: `mcp_<server>_<tool>` (e.g. `mcp_magpie-hub_context7__query-docs`).
  // Exclude DSH's own gateway meta-tools (`mcp_list_tools`, `mcp_tool_schema`).
  if (
    lowerName.startsWith("mcp_") &&
    !lowerName.startsWith("mcp__") &&
    lowerName !== "mcp_list_tools" &&
    lowerName !== "mcp_tool_schema"
  ) {
    const rest = name.slice(4);
    const sep = rest.indexOf("_");
    if (sep <= 0 || sep + 1 >= rest.length) return undefined;
    const server = rest.slice(0, sep).toLowerCase();
    if (isBuiltinServer(server)) return undefined;
    const rawTool = rest.slice(sep + 1);
    const { namespace, bareTool } = unwrapHubNamespace(rawTool, server);
    return {
      server,
      namespace,
      bareTool,
      cacheKey: `${server}:${rawTool.toLowerCase()}`,
    };
  }

  // 4. Paseo 0.20.3+ `item.mcp` rows where `toolCallData` set `data.label = "${server}.${tool}"`.
  // Split at the last dot so dotted server names like `com.acme.tools.search_issues`
  // resolve cleanly to `server = "com.acme.tools"`, `bareTool = "search_issues"`.
  const label = data.label.trim();
  const lowerLabel = label.toLowerCase();
  if (PASEO_RESERVED_RE.test(lowerLabel) || RENDER_UI_RESERVED_RE.test(lowerLabel)) {
    return undefined;
  }
  const dotted = /^([a-z0-9_.-]+)\.([a-z0-9_:-]+)$/iu.exec(label);
  if (dotted !== null) {
    const server = dotted[1]!.toLowerCase();
    if (isBuiltinServer(server)) return undefined;
    const rawTool = dotted[2]!;
    const { namespace, bareTool } = unwrapHubNamespace(rawTool);
    return {
      server,
      namespace,
      bareTool,
      cacheKey: `${server}:${rawTool.toLowerCase()}`,
    };
  }

  return undefined;
}

const CJK_CHAR_RE = /[\u3400-\u9fff]/u;
const ASCII_TOOL_IDENT_RE = /^[A-Za-z][A-Za-z0-9_.:/-]{1,120}$/u;
const PASEO_RESERVED_RE = /^(?:mcp__paseo(?:_[a-z0-9-]+)*__|mcp_paseo_|paseo(?:_[a-z0-9-]+)*[.:/])/iu;
const RENDER_UI_RESERVED_RE = /^(?:(?:mcp__(?:paseo|dsh-paseo|genui)__|(?:paseo|dsh-paseo|genui)[.:/]))?render_ui$/iu;
const NON_AUTO_BARE_NAMES = new Set([
  "agent_message",
  "mcp_list_tools",
  "mcp_tool_schema",
  "mcp_call_tool",
  "call_mcp_tool",
  "tool",
]);

function ownDictGet(dict: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : undefined;
}

/**
 * Extract an auto-localization target for BOTH third-party MCP rows and any
 * unrecognized bare English built-in/plugin tool name (Codex, Claude, DSH,
 * Antigravity, or future provider extensions), while keeping Paseo-owned
 * tools (`mcp__paseo*`), `render_ui`, slash commands (`/compact`), and
 * already-localized labels untouched.
 */
export function extractAutoLabelTargetFromRow(data: {
  name: string;
  label: string;
  headline: string;
  summary: string;
}): GenericMcpToolTarget | undefined {
  const mcpTarget = extractGenericMcpToolFromRow(data);
  if (mcpTarget !== undefined) return mcpTarget;

  const rawName = data.name.trim();
  const lower = rawName.toLowerCase();
  const lowerLabel = data.label.trim().toLowerCase();
  if (
    rawName === "" ||
    rawName.startsWith("/") ||
    NON_AUTO_BARE_NAMES.has(lower) ||
    CJK_CHAR_RE.test(rawName) ||
    PASEO_RESERVED_RE.test(lower) ||
    RENDER_UI_RESERVED_RE.test(lower) ||
    PASEO_RESERVED_RE.test(lowerLabel) ||
    RENDER_UI_RESERVED_RE.test(lowerLabel)
  ) {
    return undefined;
  }

  // Respect labels already resolved to Chinese (e.g. via detail.type fallback
  // or host-prefixed `<host>: <label>`).
  if (data.label !== "" && data.label !== rawName && CJK_CHAR_RE.test(data.label)) {
    return undefined;
  }

  if (!ASCII_TOOL_IDENT_RE.test(rawName)) return undefined;

  // Handle namespaced provider tools like Codex `multi_agent_v1__custom_op`
  // or dotted namespaces like `web.open_link` / `clock.curr_time`.
  const { namespace, bareTool } = unwrapHubNamespace(rawName);
  if (namespace !== "") {
    if (isBuiltinServer(namespace)) return undefined;
    return {
      server: "",
      namespace,
      bareTool,
      cacheKey: `builtin:${lower}`,
    };
  }
  const dotIdx = rawName.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx + 1 < rawName.length) {
    const ns = rawName.slice(0, dotIdx).toLowerCase();
    if (isBuiltinServer(ns)) return undefined;
    return {
      server: "",
      namespace: ns,
      bareTool: rawName.slice(dotIdx + 1),
      cacheKey: `builtin:${lower}`,
    };
  }
  return {
    server: "",
    namespace: "",
    bareTool: rawName,
    cacheKey: `builtin:${lower}`,
  };
}

/**
 * Layer 1 pure local label synthesis for a third-party MCP bare tool name.
 *
 * Returns `undefined` in `zh-CN` if any meaningful token is unknown so Layer 2
 * (persistent fast-model translation) handles esoteric jargon cleanly.
 */
export function inferMcpToolLabel(bareTool: string, locale: "zh-CN" | "en"): string | undefined {
  if (locale !== "zh-CN") return undefined;
  const normalizedSnake = tokenizeToolName(bareTool).join("_");
  if (normalizedSnake === "") return undefined;

  const exact = ownDictGet(EXACT_TOOL_LABELS_ZH, normalizedSnake);
  if (exact !== undefined) return exact;

  const tokens = tokenizeToolName(bareTool).filter((t) => !IGNORED_CONNECTORS.has(t));
  if (tokens.length === 0) return undefined;

  // Single token: check verb then noun.
  if (tokens.length === 1) {
    const only = tokens[0]!;
    return ownDictGet(VERB_LABELS_ZH, only) ?? ownDictGet(NOUN_LABELS_ZH, only);
  }

  // Multi-token: expect leading verb + noun chain, OR pure noun phrase (e.g. `session_history`).
  const first = tokens[0]!;
  const firstVerb = ownDictGet(VERB_LABELS_ZH, first);
  const parts: string[] = [];

  if (firstVerb !== undefined) {
    parts.push(firstVerb);
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      const mapped = ownDictGet(NOUN_LABELS_ZH, tok) ?? ownDictGet(VERB_LABELS_ZH, tok);
      if (mapped === undefined) return undefined;
      parts.push(mapped);
    }
  } else {
    // Allow noun-verb (e.g. `privacy_resolve` -> `解析隐私`, `rule_search` -> `搜索规则`)
    // when the trailing token is a verb and earlier tokens are known nouns.
    const last = tokens[tokens.length - 1]!;
    const lastVerb = ownDictGet(VERB_LABELS_ZH, last);
    if (lastVerb !== undefined) {
      const nouns: string[] = [];
      for (let i = 0; i < tokens.length - 1; i += 1) {
        const mapped = ownDictGet(NOUN_LABELS_ZH, tokens[i]!);
        if (mapped === undefined) return undefined;
        nouns.push(mapped);
      }
      parts.push(lastVerb, ...nouns);
    } else {
      for (const tok of tokens) {
        const mapped = ownDictGet(NOUN_LABELS_ZH, tok);
        if (mapped === undefined) return undefined;
        parts.push(mapped);
      }
    }
  }

  const joined = parts.join("");
  return joined === "" ? undefined : joined;
}

/**
 * Layer 1 semantic icon inference for third-party MCP tools.
 *
 * Every icon name returned here is a Lucide export verified present in Paseo's
 * host icon bundle (`TOOL_NAME_ICONS` / `PASEO_MCP_ICONS` / `antigravity/`).
 */
export function inferMcpToolIcon(bareTool: string, contextHint = ""): string {
  const toolTokens = new Set(tokenizeToolName(bareTool));
  const ctxTokens = new Set(tokenizeToolName(contextHint));
  const has = (...words: string[]): boolean => words.some((w) => toolTokens.has(w));
  const hasCtx = (...words: string[]): boolean => words.some((w) => toolTokens.has(w) || ctxTokens.has(w));

  // Media / creative generation
  if (has("image", "images", "img", "photo", "picture", "screenshot")) return "Image";
  if (has("video", "videos", "media")) return "Play";
  if (has("audio", "voice", "speech", "speak")) return "Volume2";

  // Security / privacy / permissions
  if (has("acl", "privacy", "permission", "permissions", "auth", "policy", "policies", "secret", "secrets")) {
    return "ShieldCheck";
  }

  // Memory / knowledge
  if (has("remember", "forget", "recall", "memory", "memories", "knowledge")) return "Brain";

  // Destructive / lifecycle stops
  if (has("delete", "remove", "rm", "drop", "purge", "clear", "clean")) return "Trash2";
  if (has("cancel", "stop", "abort", "kill", "close")) return "CircleStop";
  if (has("pause")) return "Pause";

  // Search / query / lookup
  if (has("grep", "lsp")) return "SearchCode";
  if (has("search", "find", "query", "lookup", "glob", "match")) return "Search";

  // Docs / guides / skills / rules / audits
  if (has("doc", "docs", "document", "documents", "guide", "reference", "skill", "skills", "explain")) {
    return "BookOpen";
  }
  if (has("audit", "review", "check", "verify", "validate", "lint", "checklist")) return "FileCheck";

  // Code / execution
  if (has("code", "script", "eval", "evaluate", "compile", "build", "snippet")) return "Code";
  if (has("run", "exec", "execute", "shell", "command", "terminal")) return "SquareTerminal";

  // Files / folders / trees / transfers
  if (has("tree", "dir", "directory", "folder", "folders", "fs")) return "FolderTree";
  if (has("download", "pull")) return "Download";
  if (has("upload", "push", "publish")) return "Upload";
  if (has("import")) return "Import";
  if (has("schema", "json")) return "FileJson";

  // Write / edit / create
  if (has("edit", "write", "update", "modify", "patch", "replace", "fix", "repair", "upsert", "set")) {
    return "Pencil";
  }
  if (has("create", "add", "new", "insert", "register")) return "Plus";

  // Web / browser / URLs
  if (has("url", "urls", "link", "links", "web", "browser", "site", "navigate", "fetch", "http")) {
    return "Globe";
  }

  // People / groups / accounts
  if (has("user", "users", "group", "groups", "team", "teams", "member", "members", "whoami", "account", "accounts")) {
    return "Users";
  }

  // Config / settings / models / agents
  if (has("setting", "settings", "config", "configuration", "profile", "profiles")) return "UserCog";
  if (has("model", "models", "provider", "providers", "embedding", "vector")) return "Cpu";
  if (has("agent", "agents", "subagent")) return "Bot";

  // Monitoring / health / history / lists
  if (has("health", "ping", "watch", "watches", "status", "state", "metric", "metrics", "activity")) {
    return "Activity";
  }
  if (has("history", "schedule", "schedules", "time", "date", "wait")) return "Clock";
  if (has("log", "logs", "report")) return "ScrollText";
  if (has("sync", "refresh", "reload", "convert", "transform", "translate")) return "RefreshCw";
  if (has("send", "post", "message", "messages", "comment", "comments")) return "Send";
  if (has("read", "view", "show", "inspect", "get", "detail", "details", "info")) return "Eye";
  if (has("list", "ls", "category", "categories", "index")) return "List";
  if (has("claim", "streak", "campaign", "unfreeze")) return "Sparkles";

  // Server/namespace context fallback before generic puzzle icon
  if (hasCtx("image", "photo")) return "Image";
  if (hasCtx("workbuddy")) return "ListTodo";
  if (hasCtx("memory", "viking", "openviking", "kioku")) return "Brain";
  if (hasCtx("context7", "docs")) return "BookOpen";
  if (hasCtx("git", "github", "repo", "huggingface", "hf")) return "Cloud";
  if (hasCtx("browser", "web")) return "Globe";
  if (hasCtx("checklist", "lint")) return "FileCheck";
  if (hasCtx("settings", "config")) return "UserCog";

  return "Puzzle";
}
