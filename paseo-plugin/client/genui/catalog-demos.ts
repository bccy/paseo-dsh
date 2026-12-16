import { COMPONENTS, type CatalogComponentSpec, type ComponentName } from "../../shared/genui/core/catalog";

export interface ComponentLocalizedMeta {
  readonly label: string;
  readonly summary: string;
  readonly keywords?: readonly string[];
}

/** Pure DSL call signature without the raw English catalog summary suffix. */
export function pureComponentSignature(name: ComponentName): string {
  const spec: CatalogComponentSpec = COMPONENTS[name];
  const params = spec.params
    .map((p) => {
      const opt = p.optional ? "?" : "";
      if (p.kind === "enum" && p.values) return `${p.name}:${p.values.join("|")}${opt}`;
      return `${p.name}${opt}`;
    })
    .join(", ");
  return `${name}(${params})`;
}

/** Complete zh-CN labels, descriptions, and search aliases for all 88 GenUI components. */
export const COMPONENT_META_ZH: Readonly<Record<ComponentName, ComponentLocalizedMeta>> = {
  // Layout (8)
  Card: { label: "卡片容器", summary: "带标题和边框的内容分组容器", keywords: ["卡片", "容器", "面板"] },
  Row: { label: "横向行", summary: "等宽横向排布并支持自动换行", keywords: ["横排", "并列", "行"] },
  Stack: { label: "纵向堆叠", summary: "按垂直方向依次排列子元素", keywords: ["竖排", "堆叠", "列"] },
  Grid: { label: "网格宫格", summary: "按指定列数均匀排布磁贴卡片", keywords: ["网格", "宫格", "多列"] },
  Tabs: { label: "标签页", summary: "通过顶部标签切换多个内容视图", keywords: ["选项卡", "分页", "切换"] },
  Details: { label: "折叠区块", summary: "可展开与收起的次要信息面板", keywords: ["折叠", "手风琴", "展开"] },
  Divider: { label: "分割线", summary: "分隔上下内容的轻量细线", keywords: ["分隔线", "横线"] },
  Carousel: { label: "横向轮播", summary: "支持左右滑动浏览的一排卡片", keywords: ["轮播", "横滑", "画廊"] },

  // Content (13)
  Text: { label: "文本段落", summary: "支持 Markdown 格式的正文内容", keywords: ["文字", "正文", "段落", "markdown"] },
  Callout: { label: "提示横幅", summary: "强调提示、警告或重要结论的信息框", keywords: ["提示", "告警", "通知", "横幅"] },
  Draft: { label: "可编辑草稿", summary: "供审阅、修改并一键复制/附带的草稿文本", keywords: ["草稿", "编辑", "文案", "回复"] },
  Metric: { label: "关键指标", summary: "突出展示核心数值、趋势或注释", keywords: ["指标", "数字", "KPI", "统计"] },
  Badge: { label: "状态徽标", summary: "1–3 个字的紧凑状态标签", keywords: ["徽章", "标签", "状态"] },
  Icon: { label: "语义图标", summary: "渲染内置 Lucide 矢量图标", keywords: ["图标", "符号"] },
  KeyValue: { label: "键值对列表", summary: "整齐展示名称与对应属性信息", keywords: ["属性", "键值", "详情", "参数"] },
  Image: { label: "图片展示", summary: "显示工作区本地图片或外链图片", keywords: ["图片", "照片", "截图", "图像"] },
  File: { label: "文件芯片", summary: "点击可在桌面端打开指定工作区文件或行号", keywords: ["文件", "路径", "源码链接"] },
  Entity: { label: "实体资料卡", summary: "展示产品、地点、人物或组织详情卡", keywords: ["实体", "名片", "资料卡", "地点"] },
  Sources: { label: "参考来源", summary: "集中展示相关网页链接与来源备注", keywords: ["来源", "链接", "引用", "参考"] },
  List: { label: "条目列表", summary: "支持图标、状态值、备注与行级批注的列表", keywords: ["列表", "清单", "条目"] },

  // Media (4)
  ImageSearch: { label: "联网搜图", summary: "按关键词联网检索并展示带署名的图片", keywords: ["搜图", "找图", "网络图片"] },
  Gallery: { label: "多图画册", summary: "按多列网格展示一组图片与图注", keywords: ["相册", "图集", "多图", "画册"] },
  Map: { label: "交互地图", summary: "标注地点坐标并支持按顺序绘制路线", keywords: ["地图", "路线", "坐标", "定位"] },
  Hotspots: { label: "图片热点标注", summary: "在图片百分比坐标上放置编号说明点", keywords: ["热点", "标点", "图钉", "标注"] },

  // Data (15)
  Table: { label: "数据表格", summary: "支持横滑与移动端卡片切换的结构化表格", keywords: ["表格", "数据表", "行列"] },
  Chart: { label: "统计图表", summary: "支持柱状、折线、面积、饼图、散点、雷达、漏斗与热力图", keywords: ["图表", "柱状图", "折线图", "饼图", "可视化"] },
  Sparkline: { label: "迷你趋势线", summary: "紧凑展示一组数值的走势曲线", keywords: ["趋势线", "迷你图", "折线"] },
  Progress: { label: "进度条", summary: "直观展示任务完成百分比或比率", keywords: ["进度", "百分比", "完成度"] },
  Steps: { label: "步骤清单", summary: "分阶段展示已完成、进行中与阻塞步骤", keywords: ["步骤", "流程", "阶段"] },
  Timeline: { label: "时间线", summary: "按时间顺序记录关键事件与状态", keywords: ["时间线", "事件流", "日志"] },
  Tree: { label: "层级树", summary: "展示目录路径或父子层级结构", keywords: ["树", "目录", "文件树", "层级"] },
  Code: { label: "代码块", summary: "带语法标识与等宽字体的源码展示框", keywords: ["代码", "源码", "程序"] },
  Snippet: { label: "文件代码片段", summary: "按 1-based 行号读取并展示工作区文件片段", keywords: ["代码片段", "源码片段", "行号"] },
  Diff: { label: "代码差异对比", summary: "渲染单文件的 Unified Diff 增删对比", keywords: ["差异", "对比", "补丁", "diff"] },
  Diagram: { label: "流程图/架构图", summary: "渲染 Mermaid 流程图、时序图、类图等并支持节点点击说明", keywords: ["流程图", "架构图", "mermaid", "图表"] },
  Calendar: { label: "月历日程", summary: "在月视图日历网格上标注事件日期", keywords: ["日历", "日程", "排期", "日期"] },
  Gauge: { label: "仪表盘", summary: "指针式刻度盘展示当前数值与上限", keywords: ["仪表盘", "表盘", "评分"] },
  CalendarHeatmap: { label: "日历热力图", summary: "按日期展示每日活跃度热力色块", keywords: ["热力图", "活跃度", "贡献图"] },
  SegmentedBar: { label: "分段占比条", summary: "在同一横条上展示各部分所占份额", keywords: ["占比条", "比例条", "构成"] },

  // Inputs (18)
  Slider: { label: "数值滑块", summary: "拖动选择区间内的数值并实时联动状态", keywords: ["滑块", "拖动", "数值"] },
  Stepper: { label: "步进计数器", summary: "通过加减按钮微调整数或步进计数", keywords: ["计数器", "步进", "加减"] },
  Toggle: { label: "布尔开关", summary: "切换开启/关闭状态并绑定变量", keywords: ["开关", "切换", "布尔"] },
  Choice: { label: "紧凑单选", summary: "适合少量短选项的胶囊单选组", keywords: ["单选", "选择", "选项"] },
  Radio: { label: "带说明单选列表", summary: "每项可附详细说明的单选列表", keywords: ["单选框", "单选列表"] },
  Select: { label: "下拉选择框", summary: "适合选项较多时的紧凑下拉选择器", keywords: ["下拉", "选择器", "菜单"] },
  Checklist: { label: "多选清单", summary: "支持同时勾选多个选项绑定到列表状态", keywords: ["多选", "复选框", "勾选"] },
  ListEditor: { label: "列表编辑器", summary: "支持动态增删和编辑字符串列表", keywords: ["列表编辑", "标签编辑", "动态列表"] },
  Input: { label: "单行输入框", summary: "输入短文本并实时绑定状态变量", keywords: ["输入框", "文本输入", "单行"] },
  TextArea: { label: "多行文本框", summary: "输入较长说明、备注或多行文本", keywords: ["多行输入", "文本框", "备注"] },
  DateInput: { label: "日期输入", summary: "输入或选择 yyyy-mm-dd 格式日期", keywords: ["日期选择", "日期输入"] },
  Rating: { label: "星级评分", summary: "交互式星级/分值打分控件", keywords: ["评分", "打分", "星星"] },
  Button: { label: "操作按钮", summary: "触发发送、状态更新、复制、入队或外链操作", keywords: ["按钮", "点击", "操作"] },
  Form: { label: "多字段表单", summary: "收集多个输入项并一次性提交汇总回复", keywords: ["表单", "提交", "问卷"] },
  Other: { label: "自定义补充输入", summary: "展开自由输入框并将内容加入待发送队列", keywords: ["其他", "自由输入", "补充"] },
  OptionCards: { label: "图文选项卡", summary: "带图标/配图与说明的单选或多选卡片", keywords: ["选项卡", "卡片选择"] },
  Swatches: { label: "色卡选择器", summary: "展示配色色块并支持点选绑定颜色值", keywords: ["色卡", "颜色", "配色"] },
  EditableTable: { label: "可编辑表格", summary: "在表内直接增删行、编辑文本/数字/布尔值", keywords: ["编辑表格", "账单", "明细表"] },
  FollowUps: { label: "推荐追问", summary: "展示一组建议问题，点击直接发送", keywords: ["追问", "快捷问题", "建议"] },

  // Widgets (4)
  Timer: { label: "计时器/秒表", summary: "支持倒计时或正计时秒表工具", keywords: ["计时器", "倒计时", "秒表"] },
  Quiz: { label: "互动测验", summary: "多题选择题测验并即时展示解析", keywords: ["测验", "答题", "题库"] },
  Flashcards: { label: "记忆闪卡", summary: "支持翻转查看正反面的记忆卡片", keywords: ["闪卡", "背诵", "翻转卡"] },
  Walkthrough: { label: "分步引导", summary: "逐步展开说明与代码的互动讲解器", keywords: ["引导", "教程", "分步讲解"] },

  // Project (6)
  Changes: { label: "工作区变更", summary: "读取当前分支的文件改动与增删行数", keywords: ["变更", "改动", "git", "diff"] },
  Commits: { label: "提交记录", summary: "展示当前分支相对默认分支的提交列表", keywords: ["提交", "commit", "git历史"] },
  PullRequest: { label: "拉取请求 PR", summary: "展示 PR 状态、CI 检查与审查结果", keywords: ["PR", "合并请求", "拉取请求"] },
  Threads: { label: "子会话状态", summary: "展示关联会话与子线程的实时运行状态", keywords: ["会话", "线程", "子线程"] },
  Tests: { label: "测试报告", summary: "展示单元测试通过、失败与跳过详情", keywords: ["测试", "单测", "测试结果"] },
  Json: { label: "JSON 浏览器", summary: "可折叠展开的结构化 JSON 查看器", keywords: ["json", "数据结构", "对象"] },

  // Dev (9)
  Logs: { label: "命令日志", summary: "展示构建或命令的标准输出与退出码", keywords: ["日志", "终端输出", "构建日志"] },
  StackTrace: { label: "错误堆栈", summary: "高亮解析异常信息与调用栈帧", keywords: ["堆栈", "报错", "异常", "崩溃"] },
  Findings: { label: "审查发现卡", summary: "按严重级别展示代码审查/Lint/类型问题与修复建议", keywords: ["审查", "缺陷", "告警", "lint", "问题列表"] },
  Coverage: { label: "覆盖率报告", summary: "展示代码行/分支测试覆盖率汇总", keywords: ["覆盖率", "测试覆盖"] },
  Dependencies: { label: "依赖检查", summary: "对比依赖包当前版本与最新版本或安全状态", keywords: ["依赖", "包更新", "漏洞"] },
  Pipeline: { label: "CI 流水线", summary: "展示 CI/CD 任务阶段与作业状态", keywords: ["流水线", "CI", "构建状态"] },
  Benchmark: { label: "性能基准对比", summary: "对比优化前后的耗时或吞吐指标变化", keywords: ["基准", "性能", "压测", "耗时"] },
  Waterfall: { label: "瀑布流时序", summary: "按开始时间与持续时长展示层级 Span 耗时", keywords: ["瀑布图", "耗时分析", "追踪"] },
  Treemap: { label: "矩形树图", summary: "按面积比例直观展示文件或包体积分布", keywords: ["树图", "体积分析", "占比"] },

  // Manage (7)
  Board: { label: "看板视图", summary: "按状态分列展示任务卡片的看板", keywords: ["看板", "任务板", "kanban"] },
  Roadmap: { label: "路线图甘特", summary: "按起止日期与泳道展示阶段排期", keywords: ["路线图", "甘特图", "排期"] },
  Status: { label: "工作流健康度", summary: "汇总各工作项进度、负责人与风险状态", keywords: ["健康度", "进展", "项目状态"] },
  Plan: { label: "执行计划卡", summary: "列出待确认的实施步骤、风险与工时估算", keywords: ["计划", "方案", "实施步骤"] },
  Decision: { label: "方案决策卡", summary: "多维度打分并支持用户实时调节权重的方案对比", keywords: ["决策", "决策卡", "方案对比", "选型"] },
  Estimate: { label: "三点工时估算", summary: "基于乐观/最可能/悲观工时计算 P50 与 P90 总量", keywords: ["估算", "工时", "排期评估"] },
  Environments: { label: "工作树环境", summary: "列出当前项目的 Git Worktree、分支与改动状态", keywords: ["环境", "工作树", "worktree"] },

  // Evidence (4)
  Acceptance: { label: "验收清单", summary: "逐项展示已通过、失败、阻塞或待验状态", keywords: ["验收", "核验", "交付清单"] },
  Compare: { label: "图像差异对比", summary: "支持滑动卷帘、闪烁与像素差异的视觉对比器", keywords: ["视觉对比", "截图对比", "前后对比"] },
  Transcript: { label: "语音转写对比", summary: "展示多轨转写文本与词错误率对比", keywords: ["转写", "字幕", "语音"] },
  Provenance: { label: "构建溯源链", summary: "从源码到部署环境核对分支、SHA 与版本一致性", keywords: ["溯源", "发布核对", "版本一致"] },
};

const DEMO_BEFORE_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAA7UlEQVR42u3ZoQ2AQBREQTwNoCgASwUkl1DBdYDB0wU90CIKj0UhLhj+TfIq2JHbzHlV4BoTVAHc9YOCBRiwAAuwAAuwAAswYNULfB3t7wIMGDBgwIABAwYMGDBgwIABAwYMGDBgwIABAwbsLhRgwBYBLMACLMACLMCAAQN+dqakgsYpfx5gwIABAwYswIABAwYMGDBgwIABAxZgAQYMGDBgwA5/hz9gwAIswAIswAIswIBVH/Cy7XoJMGDAgAEDBgwYMGDAgAUYMGDAgAEDBuxscDYIsAALsAALsAADBgxYgAVYgAVYpcCKGuDg3a5+AsEsqCdqAAAAAElFTkSuQmCC";

const DEMO_AFTER_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAA6UlEQVR42u3csQmAMBCG0YwgDhAcIoW4nWNkFAuncBlLK5vUgnD34JvgXvnDlXZ1Ba44QQrgeakKFmDAAizAAizAAizAgJUXeDr2kAEGDBgwYMCAAQMGDBgwYMCAAQMGDBgwYMCAAQM2F5oLBViABViABViAAQMGrDzAfz0hqFvTEGDAgAEDBgwYMGDAgAELMGDAgAEDBgwYMGDAgAEDBmzwN/gDBizAAizAAizAAgxY+YDX89aHAQYMGDBgwIABAwYswAIMGDBgwIABA5Y1SYAFWIAFWIABC7AAC7AAC7AAA36BFTXAwXsAbIaTapVwEbkAAAAASUVORK5CYII=";

export const BUILTIN_GALLERY_IMAGES: Readonly<Record<string, { readonly dataUrl: string; readonly width: number; readonly height: number }>> = {
  "__builtin__/demo-before.png": { dataUrl: DEMO_BEFORE_PNG_DATA_URL, width: 160, height: 90 },
  "__builtin__/demo-after.png": { dataUrl: DEMO_AFTER_PNG_DATA_URL, width: 160, height: 90 },
};

export const BUILTIN_GALLERY_FILES: Readonly<Record<string, string>> = {
  "__builtin__/demo-snippet.ts": [
    "// GenUI 内置示例源码片段",
    "export interface StreamBudget {",
    "  readonly fpsCap: number;",
    "  readonly inkBloomHz: number;",
    "}",
    "",
    "export const DEFAULT_BUDGET: StreamBudget = {",
    "  fpsCap: 60,",
    "  inkBloomHz: 30,",
    "};",
    "",
    "export function frameIntervalMs(hz: number): number {",
    "  return Math.max(8, Math.round(1000 / Math.max(1, hz)));",
    "}",
  ].join("\n"),
};

/** Runnable zh-CN demos that compile, evaluate, and render the exact target component for all 88 entries. */
export const COMPONENT_DEMOS_ZH: Readonly<Record<ComponentName, string>> = {
  Card: `Card("卡片容器示例", [
  Text("卡片用于把相关内容收拢在统一视觉框架内。"),
  Badge("已就绪", tone: "good")
])`,
  Row: `Card("横向自适应排布", [
  Row([
    Metric("CPU 占用", "18%", tone: "good"),
    Metric("内存占用", "412 MB", tone: "info")
  ])
])`,
  Stack: `Card("纵向堆叠示例", [
  Stack([
    Badge("第一步", tone: "info"),
    Text("纵向堆叠按从上到下的顺序整齐排列子元素。")
  ])
])`,
  Grid: `Card("网格宫格示例", [
  Grid([
    Metric("延迟", "42 ms", tone: "good"),
    Metric("吞吐", "1.8k/s", tone: "info"),
    Metric("错误率", "0.0%", tone: "good"),
    Metric("活跃节点", "4", tone: "neutral")
  ], columns: 2)
])`,
  Tabs: `Card("标签页示例", [
  Tabs(["概览", "配置"], [
    Text("这是「概览」标签中的内容。"),
    KeyValue([["插件", "dsh-paseo"], ["状态", "运行中"]])
  ])
])`,
  Details: `Card("折叠区块示例", [
  Details("展开查看详细说明", [
    Text("适合收纳次要日志、补充依据或长段细节。")
  ], open: true)
])`,
  Divider: `Card("分割线示例", [
  Text("上方主要结论"),
  Divider(),
  Text("下方补充说明")
])`,
  Carousel: `Carousel([
  Card("卡片一", [Metric("通过率", "100%", tone: "good")]),
  Card("卡片二", [Metric("待处理 P1", "0", tone: "good")]),
  Card("卡片三", [Metric("内置组件", "88", tone: "info")])
])`,
  Text: `Card("文本段落示例", [
  Text("支持 **加粗**、\`行内代码\` 与普通说明文本，也可按语义着重提示。", tone: "info")
])`,
  Callout: `Callout("可在「偏好设置」中随时关闭联网查询，关闭后地图与联网搜图会自动停用。", tone: "info", title: "提示横幅")`,
  Draft: `Draft("各位好，已完成本轮时间流与控制台 GenUI 一体化整合，离线单测与真机编译均已通过。", title: "发布说明草稿")`,
  Metric: `Row([
  Metric("单测通过", "231 / 231", note: "12 套全绿", tone: "good"),
  Metric("阻断问题", "0", note: "P0 / P1 清零", tone: "good")
])`,
  Badge: `Card("状态徽标示例", [
  Row([
    Badge("正常", tone: "good"),
    Badge("信息", tone: "info"),
    Badge("告警", tone: "warn"),
    Badge("异常", tone: "bad")
  ])
])`,
  Icon: `Card("语义图标示例", [
  Row([
    Icon("check", tone: "good"),
    Icon("git-branch", tone: "info"),
    Icon("alert-triangle", tone: "warn"),
    Icon("layers", tone: "neutral")
  ])
])`,
  KeyValue: `Card("键值对列表示例", [
  KeyValue([
    ["当前插件", "dsh-paseo"],
    ["目标宿主", "Paseo 0.21.5"],
    ["控制台入口", "单一统一入口"]
  ])
])`,
  Image: `Card("图片展示示例", [
  Image("__builtin__/demo-after.png", alt: "内置矢量示意图")
])`,
  File: `Card("文件芯片示例", [
  File("paseo-plugin/client/genui/gallery.tsx", line: 1)
])`,
  Entity: `Entity("Paseo", kind: "product", note: "跨端多 Agent 协同工作台", facts: {"架构": "Daemon + Native App", "插件": "dsh-paseo"})`,
  Sources: `Card("参考来源示例", [
  Sources([
    {url: "https://github.com/getpaseo/paseo", title: "Paseo 上游仓库", note: "宿主与插件 SDK"},
    {url: "https://github.com/bccy/paseo-dsh", title: "paseo-dsh 仓库", note: "一体化融合分支"}
  ])
])`,
  List: `Card("条目列表示例", [
  List([
    {title: "时间流线性推屏", detail: "60Hz 推屏 + 30Hz 墨晕", icon: "check", value: "已上线", tone: "good"},
    {title: "控制台 GenUI 一体化", detail: "偏好设置、画廊与调试台合一", icon: "layers", value: "已整合", tone: "info"}
  ])
])`,
  ImageSearch: `Card("联网搜图示例", [
  ImageSearch("Minimalist workspace desk", alt: "极简桌面参考图", aspect: "wide")
])`,
  Gallery: `Card("多图画册示例", [
  Gallery([
    {src: "__builtin__/demo-before.png", caption: "优化前布局示意"},
    {src: "__builtin__/demo-after.png", caption: "优化后布局示意"}
  ], columns: 2)
])`,
  Map: `Card("交互地图示例", [
  Map([
    {name: "上海外滩", lat: 31.2400, lng: 121.4900, note: "起点"},
    {name: "陆家嘴", lat: 31.2397, lng: 121.4998, note: "终点"}
  ], route: true)
])`,
  Hotspots: `Card("图片热点标注示例", [
  Hotspots("__builtin__/demo-after.png", [
    {x: 27, y: 50, title: "核心节点", text: "点击编号查看对应区域说明"},
    {x: 68, y: 36, title: "状态条", text: "展示实时运行健康度"}
  ])
])`,
  Table: `Table(
  ["组件", "分类", "特性"],
  [
    ["Table", "数据与图表", Badge("支持横滑与卡片切换", tone: "good")],
    ["Decision", "计划与管理", Badge("支持权重调优", tone: "info")]
  ]
)`,
  Chart: `Card("统计图表示例", [
  Chart("bar", ["周一", "周二", "周三", "周四", "周五"], {"完成项": [5, 8, 6, 11, 9]}, unit: "项")
])`,
  Sparkline: `Card("迷你趋势线示例", [
  Sparkline([12, 18, 15, 24, 29, 27, 36], tone: "good")
])`,
  Progress: `Card("进度条示例", [
  Progress(88, label: "回归测试覆盖度", tone: "good")
])`,
  Steps: `Card("步骤清单示例", [
  Steps([
    {title: "静态类型与契约检查", detail: "tsc --noEmit + 生命周期钩子审计", status: "done"},
    {title: "Hermes 字节码验证", detail: "确保移动端零语法错误", status: "done"},
    {title: "推送远端仓库", detail: "等待用户最终确认", status: "current"}
  ])
])`,
  Timeline: `Card("时间线示例", [
  Timeline([
    {time: "05:30", title: "完成时间流优化", detail: "省电与 60Hz 线性推屏", tone: "good"},
    {time: "06:00", title: "三轮复审通过", detail: "P0=0 / P1=0", tone: "good"}
  ])
])`,
  Tree: `Card("层级树示例", [
  Tree([
    {label: "paseo-plugin", children: [
      {label: "client/genui", note: "画廊与调试台"},
      {label: "server/genui", note: "RPC 与自动修复"}
    ]}
  ])
])`,
  Code: `Card("代码块示例", [
  Code("const total = items.reduce((acc, n) => acc + n, 0);\\nconsole.log(total);", language: "typescript")
])`,
  Snippet: `Card("文件代码片段示例", [
  Snippet("__builtin__/demo-snippet.ts", 1, 14)
])`,
  Diff: `Card("代码差异对比示例", [
  Diff("--- a/config.ts\\n+++ b/config.ts\\n@@ -1,3 +1,3 @@\\n-export const fps = 120;\\n+export const fps = 60;\\n export const smooth = true;")
])`,
  Diagram: `Card("流程图示例", [
  Diagram("flowchart LR\\n  A[DSH 控制台] --> B[GenUI Tab]\\n  B --> C[偏好设置]\\n  B --> D[组件画廊]\\n  B --> E[在线调试]")
])`,
  Calendar: `Card("月历日程示例", [
  Calendar([
    {date: "2026-12-17", title: "控制台融合验收", tone: "good"},
    {date: "2026-12-20", title: "上游同步巡检", tone: "info"}
  ], month: "2026-12")
])`,
  Gauge: `Card("仪表盘示例", [
  Gauge(94, label: "稳定性评分", tone: "good")
])`,
  CalendarHeatmap: `Card("日历热力图示例", [
  CalendarHeatmap([
    {date: "2026-12-13", value: 3},
    {date: "2026-12-14", value: 6},
    {date: "2026-12-15", value: 2},
    {date: "2026-12-16", value: 8},
    {date: "2026-12-17", value: 5}
  ], label: "近期提交活跃度", tone: "good")
])`,
  SegmentedBar: `Card("分段占比条示例", [
  SegmentedBar([
    {label: "客户端", value: 52, tone: "info"},
    {label: "服务端", value: 30, tone: "good"},
    {label: "单测", value: 18, tone: "warn"}
  ], unit: "%")
])`,
  Slider: `$fps = 60
Card("数值滑块示例", [
  Slider($fps, 15, 60, step: 15, label: "帧率上限（Hz）"),
  Metric("当前帧率", fmt($fps) + " Hz")
])`,
  Stepper: `$count = 2
Card("步进计数器示例", [
  Stepper($count, min: 1, max: 10, step: 1, label: "并发工作节点"),
  Text("当前节点数：" + fmt($count))
])`,
  Toggle: `$compact = true
Card("布尔开关示例", [
  Toggle($compact, "启用移动端紧凑排版"),
  Text($compact ? "当前状态：已开启紧凑排版" : "当前状态：标准留白")
])`,
  Choice: `$mode = "均衡"
Card("紧凑单选示例", [
  Choice($mode, ["省电", "均衡", "流畅"], label: "动画档位"),
  Text("当前档位：" + $mode)
])`,
  Radio: `$target = "console"
Card("带说明单选列表示例", [
  Radio($target, [
    {value: "console", detail: "全部设置与画廊集中到 DSH 控制台单一入口"},
    {value: "split", detail: "拆分为多个独立侧边栏和设置页"}
  ], label: "入口组织方式")
])`,
  Select: `$theme = "暗色"
Card("下拉选择框示例", [
  Select($theme, ["跟随系统", "暗色", "浅色"], label: "外观主题"),
  Text("已选主题：" + $theme)
])`,
  Checklist: `$items = ["时间流优化", "画廊汉化"]
Card("多选清单示例", [
  Checklist($items, ["时间流优化", "画廊汉化", "远程推送"], label: "本次包含项目"),
  Text("已勾选：" + fmt($items.length) + " 项")
])`,
  ListEditor: `$folders = ["~/dev/reports", "/tmp/exports"]
Card("列表编辑器示例", [
  ListEditor($folders, label: "允许读取的额外目录", placeholder: "输入路径后回车添加")
])`,
  Input: `$name = "dsh-paseo"
Card("单行输入框示例", [
  Input($name, label: "插件标识", placeholder: "输入插件名称"),
  Text("当前输入：" + $name)
])`,
  TextArea: `$memo = "已完成移动端与桌面端排版核对。"
Card("多行文本框示例", [
  TextArea($memo, label: "发布备注", placeholder: "输入详细说明…")
])`,
  DateInput: `$due = "2026-12-20"
Card("日期输入示例", [
  DateInput($due, label: "目标发布日期"),
  Text("已选日期：" + $due)
])`,
  Rating: `$score = 5
Card("星级评分示例", [
  Rating($score, max: 5, label: "当前手感评分"),
  Text("评分：" + fmt($score) + " / 5")
])`,
  Button: `Card("操作按钮示例", [
  Row([
    Button("主操作按钮", Send("点击了主操作按钮"), variant: "primary", icon: "check"),
    Button("次要按钮", Copy("已复制示例文本"), variant: "secondary", icon: "copy")
  ])
])`,
  Form: `$channels = ["站内通知"]
$note = ""
Card("多字段表单示例", [
  Form([
    Checklist($channels, ["站内通知", "移动推送", "邮件摘要"], label: "通知渠道"),
    TextArea($note, label: "补充说明", placeholder: "输入备注…")
  ], submit: "提交表单")
])`,
  Other: `Card("自定义补充输入示例", [
  Row([
    Button("按推荐方案执行", Send("按推荐方案执行"), variant: "primary"),
    Other(label: "补充其他意见…", placeholder: "输入自定义要求")
  ])
])`,
  OptionCards: `$pick = "unified"
Card("图文选项卡示例", [
  OptionCards($pick, [
    {value: "unified", title: "单插件融合", detail: "单一控制台入口，零割裂感", icon: "layers"},
    {value: "modular", title: "分插件独立", detail: "各自维护入口与升级周期", icon: "puzzle"}
  ], label: "选择部署形态")
])`,
  Swatches: `$accent = "#8ba4ff"
Card("色卡选择器示例", [
  Swatches([
    {value: "#8ba4ff", name: "星蓝"},
    {value: "#6cb17b", name: "松绿"},
    {value: "#d8b47b", name: "琥珀"},
    {value: "#d8847b", name: "珊瑚"}
  ], $accent, label: "强调色"),
  Text("当前色值：" + $accent)
])`,
  EditableTable: `$rows = [{item: "域名续费", amount: 88, paid: true}, {item: "云服务器", amount: 160, paid: false}]
Card("可编辑表格示例", [
  EditableTable($rows, [{key: "item", label: "项目"}, {key: "amount", label: "金额", type: "number"}, {key: "paid", label: "已付", type: "boolean"}]),
  Metric("合计", "¥" + fmt(sum($rows.map(r => r.amount))))
])`,
  FollowUps: `Card("推荐追问示例", [
  FollowUps(["如何关闭地图与联网搜图？", "帮我生成一张性能对比表", "把最新改动推送到远端"])
])`,
  Timer: `Card("计时器示例", [
  Timer(90, label: "构建倒计时")
])`,
  Quiz: `Card("互动测验示例", [
  Quiz([
    {q: "在控制台哪一处可以关闭 GenUI 联网搜图与地图？", options: ["DSH 控制台 → GenUI → 偏好设置", "必须手动修改源码"], answer: 0, why: "在偏好设置关闭「允许联网查询」即可立即生效。"}
  ])
])`,
  Flashcards: `Card("记忆闪卡示例", [
  Flashcards([
    {front: "GenUI 代码块如何双向绑定交互控件？", back: "以 $ 前缀声明状态变量（如 $seats = 10），再传给 Slider / Choice / Toggle。"},
    {front: "如何避免手机端长卡片整屏瞬弹？", back: "通过 200ms 渐进编译配合 60Hz 线性高度展开实现平滑过渡。"}
  ])
])`,
  Walkthrough: `Card("分步引导示例", [
  Walkthrough([
    {title: "第 1 步：声明状态", body: "用 $ 开头的变量声明界面可交互状态。", code: "$seats = 10", language: "text"},
    {title: "第 2 步：组合组件", body: "把输入控件与 Metric 放进 Card。", code: "Card(\\"报价\\", [Slider($seats, 1, 50), Metric(\\"总价\\", fmt($seats * 29))])", language: "text"}
  ])
])`,
  Changes: `Card("工作区变更示例", [
  Changes()
])`,
  Commits: `Card("提交记录示例", [
  Commits(limit: 5)
])`,
  PullRequest: `Card("拉取请求示例", [
  PullRequest()
])`,
  Threads: `Card("子会话状态示例", [
  Threads()
])`,
  Tests: `Tests([
  {name: "设置页空闲渲染零循环", status: "passed", file: "test/genui-audit-fixes.test.cjs", line: 1000},
  {name: "88 组件试玩模板求值断言", status: "passed", file: "test/genui-audit-fixes.test.cjs", line: 1120},
  {name: "待测真机推送场景", status: "skipped"}
], title: "测试报告示例")`,
  Json: `Json({plugin: "dsh-paseo", version: "0.21.5", tabs: ["usage", "antigravity", "plugins", "genui", "settings"]}, label: "插件配置快照")`,
  Logs: `Logs("[06:00:01] tsc --noEmit: OK\\n[06:00:05] tests: 231 passed, 0 failed\\n[06:00:08] hermesc: OK", command: "npm run verify", exit: 0)`,
  StackTrace: `StackTrace("Error: 示例调用栈\\n    at renderCard (client/genui/live-ui.tsx:520:11)\\n    at evaluate (shared/genui/core/eval.ts:88:5)", title: "异常堆栈示例")`,
  Findings: `Findings([
  {severity: "low", title: "示例审查发现", file: "client/genui/gallery.tsx", line: 1, detail: "支持展示代码位置、问题说明与修复建议。", fix: "保持按需懒加载与清晰错误态", status: "fixed"}
], title: "代码审查结果")`,
  Coverage: `Coverage({total: {lines: {covered: 914, total: 1000}, branches: {covered: 421, total: 500}, functions: {covered: 93, total: 100}}})`,
  Dependencies: `Dependencies([
  {name: "@getpaseo/plugin", current: "0.21.5", latest: "0.21.5"},
  {name: "zod", current: "4.6.7", latest: "4.6.7"}
])`,
  Pipeline: `Pipeline([
  {name: "静态检查与单测", status: "passed", jobs: [{name: "tsc --noEmit", status: "passed"}, {name: "unit-tests", status: "passed"}]},
  {name: "Hermes 字节码验证", status: "passed", jobs: [{name: "hermesc", status: "passed"}]}
])`,
  Benchmark: `Benchmark([
  {name: "流式刷新频率", before: 120, after: 60, better: "lower", context: "iOS 电池优化"},
  {name: "设置页空闲渲染次数", before: 67, after: 1, better: "lower", context: "修复死循环后"}
], unit: "次")`,
  Waterfall: `Waterfall([
  {name: "解析 Markdown 围栏", start: 0, duration: 4, depth: 0},
  {name: "编译 UI DSL", start: 4, duration: 9, depth: 1},
  {name: "布局与首帧绘制", start: 13, duration: 7, depth: 1}
], unit: "ms")`,
  Treemap: `Treemap([
  {path: "client/genui/components", size: 680},
  {path: "client/antigravity", size: 420},
  {path: "server/provider", size: 310}
], unit: "KB")`,
  Board: `Board([
  {title: "移除独立画廊入口", status: "Done"},
  {title: "补齐 88 组件真实模板", status: "In Progress"},
  {title: "推送至 origin/main", status: "Todo"}
], columns: ["Todo", "In Progress", "Done"])`,
  Roadmap: `Roadmap([
  {title: "时间流省电与丝滑推屏", start: "2026-12-15", end: "2026-12-16", lane: "体验", status: "done"},
  {title: "控制台一体化与全量汉化", start: "2026-12-16", end: "2026-12-17", lane: "架构", status: "in_progress"}
])`,
  Status: `Status([
  {name: "时间流优化", status: "done", progress: 100, note: "真机体验已确认"},
  {name: "控制台 GenUI 融合", status: "on-track", progress: 95, note: "等待复核放行"}
])`,
  Plan: `Plan([
  {title: "收敛控制台单入口", detail: "移除重复设置页与画廊独立入口", risk: "low", estimate: "15m"},
  {title: "补齐 88 组件真实中文模板", detail: "画廊支持按需展开预览与一键试玩", risk: "low", estimate: "30m"}
])`,
  Decision: `Decision([
  {name: "本机单插件融合", scores: [5, 5, 4], pros: ["单一入口零割裂", "共享帧率与主题门控"], cons: ["需按上游变化同步"]},
  {name: "多插件分别安装", scores: [3, 2, 5], pros: ["上游独立升级"], cons: ["入口分散、样式割裂"]}
], ["体验一体感", "省电与性能", "上游跟进成本"])`,
  Estimate: `Estimate([
  {title: "模板编写与汉化", low: 0.5, likely: 1, high: 1.5},
  {title: "求值测试与复核", low: 0.5, likely: 1, high: 1.5}
], "h")`,
  Environments: `Card("工作树环境示例", [
  Environments()
])`,
  Acceptance: `Acceptance([
  {name: "88/88 组件真实可运行模板", status: "passed"},
  {name: "Playground 状态隔离与重置", status: "passed"},
  {name: "中英文检索与完整汉化", status: "passed"}
])`,
  Compare: `Card("图像差异对比示例", [
  Compare([
    {src: "__builtin__/demo-before.png", label: "优化前"},
    {src: "__builtin__/demo-after.png", label: "优化后"}
  ])
])`,
  Transcript: `Transcript([
  {name: "参考文本", text: "时间流上移丝滑且省电"},
  {name: "识别结果", text: "时间流上移丝滑且省电"}
])`,
  Provenance: `Provenance([
  {name: "本地源码", status: "ok", facts: {branch: "main", sha: "3f5c363"}},
  {name: "本机 Paseo 插件", status: "ok", facts: {branch: "main", sha: "3f5c363"}}
])`,
};

/** Runnable en demos that compile, evaluate, and render the exact target component for all 88 entries. */
export const COMPONENT_DEMOS_EN: Readonly<Record<ComponentName, string>> = {
  Card: `Card("Card Container", [
  Text("Groups related elements inside a clean bordered frame."),
  Badge("Ready", tone: "good")
])`,
  Row: `Card("Responsive Row", [
  Row([
    Metric("CPU", "18%", tone: "good"),
    Metric("Memory", "412 MB", tone: "info")
  ])
])`,
  Stack: `Card("Vertical Stack", [
  Stack([
    Badge("Step 1", tone: "info"),
    Text("Arranges child nodes vertically with consistent spacing.")
  ])
])`,
  Grid: `Card("Tile Grid", [
  Grid([
    Metric("Latency", "42 ms", tone: "good"),
    Metric("Throughput", "1.8k/s", tone: "info"),
    Metric("Errors", "0.0%", tone: "good"),
    Metric("Nodes", "4", tone: "neutral")
  ], columns: 2)
])`,
  Tabs: `Card("Tabbed Views", [
  Tabs(["Overview", "Config"], [
    Text("Content inside the Overview tab."),
    KeyValue([["Plugin", "dsh-paseo"], ["Status", "Running"]])
  ])
])`,
  Details: `Card("Collapsible Section", [
  Details("Expand details", [
    Text("Keep secondary diagnostics collapsed until needed.")
  ], open: true)
])`,
  Divider: `Card("Section Divider", [
  Text("Primary summary above"),
  Divider(),
  Text("Secondary notes below")
])`,
  Carousel: `Carousel([
  Card("Slide 1", [Metric("Pass rate", "100%", tone: "good")]),
  Card("Slide 2", [Metric("Open P1", "0", tone: "good")]),
  Card("Slide 3", [Metric("Components", "88", tone: "info")])
])`,
  Text: `Card("Markdown Text", [
  Text("Supports **bold**, \`inline code\`, and semantic tones.", tone: "info")
])`,
  Callout: `Callout("Disable Web lookups in Settings anytime to turn off Map tiles and ImageSearch.", tone: "info", title: "Tip")`,
  Draft: `Draft("Timeline and Console GenUI integration is complete and verified.", title: "Release Note Draft")`,
  Metric: `Row([
  Metric("Unit tests", "231 / 231", note: "12 suites green", tone: "good"),
  Metric("Blockers", "0", note: "P0 / P1 clear", tone: "good")
])`,
  Badge: `Card("Status Badges", [
  Row([
    Badge("OK", tone: "good"),
    Badge("Info", tone: "info"),
    Badge("Warn", tone: "warn"),
    Badge("Error", tone: "bad")
  ])
])`,
  Icon: `Card("Lucide Icons", [
  Row([
    Icon("check", tone: "good"),
    Icon("git-branch", tone: "info"),
    Icon("alert-triangle", tone: "warn"),
    Icon("layers", tone: "neutral")
  ])
])`,
  KeyValue: `Card("Key-Value Pairs", [
  KeyValue([
    ["Plugin", "dsh-paseo"],
    ["Host", "Paseo 0.21.5"],
    ["Entry", "Single Console"]
  ])
])`,
  Image: `Card("Image Preview", [
  Image("__builtin__/demo-after.png", alt: "Embedded SVG sample")
])`,
  File: `Card("Workspace File Chip", [
  File("paseo-plugin/client/genui/gallery.tsx", line: 1)
])`,
  Entity: `Entity("Paseo", kind: "product", note: "Cross-platform multi-agent workspace", facts: {"Architecture": "Daemon + Native App", "Plugin": "dsh-paseo"})`,
  Sources: `Card("Reference Sources", [
  Sources([
    {url: "https://github.com/getpaseo/paseo", title: "Paseo Upstream", note: "Host and plugin SDK"},
    {url: "https://github.com/bccy/paseo-dsh", title: "paseo-dsh", note: "Unified plugin fork"}
  ])
])`,
  List: `Card("Structured List", [
  List([
    {title: "Linear stream glide", detail: "60Hz glide + 30Hz ink bloom", icon: "check", value: "Live", tone: "good"},
    {title: "Unified GenUI tab", detail: "Settings, Gallery & Playground", icon: "layers", value: "Ready", tone: "info"}
  ])
])`,
  ImageSearch: `Card("Web Image Search", [
  ImageSearch("Minimalist workspace desk", alt: "Workspace reference", aspect: "wide")
])`,
  Gallery: `Card("Image Gallery", [
  Gallery([
    {src: "__builtin__/demo-before.png", caption: "Before layout"},
    {src: "__builtin__/demo-after.png", caption: "After layout"}
  ], columns: 2)
])`,
  Map: `Card("Interactive Map", [
  Map([
    {name: "The Bund", lat: 31.2400, lng: 121.4900, note: "Start"},
    {name: "Lujiazui", lat: 31.2397, lng: 121.4998, note: "Destination"}
  ], route: true)
])`,
  Hotspots: `Card("Image Hotspots", [
  Hotspots("__builtin__/demo-after.png", [
    {x: 27, y: 50, title: "Core node", text: "Tap numbered pins for details"},
    {x: 68, y: 36, title: "Status bar", text: "Displays live health"}
  ])
])`,
  Table: `Table(
  ["Component", "Group", "Feature"],
  [
    ["Table", "Data", Badge("Horizontal scroll + card toggle", tone: "good")],
    ["Decision", "Manage", Badge("Live weight tuning", tone: "info")]
  ]
)`,
  Chart: `Card("Bar Chart", [
  Chart("bar", ["Mon", "Tue", "Wed", "Thu", "Fri"], {Completed: [5, 8, 6, 11, 9]}, unit: "tasks")
])`,
  Sparkline: `Card("Sparkline", [
  Sparkline([12, 18, 15, 24, 29, 27, 36], tone: "good")
])`,
  Progress: `Card("Progress Bar", [
  Progress(88, label: "Regression coverage", tone: "good")
])`,
  Steps: `Card("Execution Steps", [
  Steps([
    {title: "Static checks", detail: "tsc --noEmit + hook audit", status: "done"},
    {title: "Hermes bytecode check", detail: "Zero syntax errors on mobile", status: "done"},
    {title: "Push branch", detail: "Awaiting confirmation", status: "current"}
  ])
])`,
  Timeline: `Card("Event Timeline", [
  Timeline([
    {time: "05:30", title: "Timeline optimization", detail: "Battery & 60Hz glide", tone: "good"},
    {time: "06:00", title: "Review sign-off", detail: "P0=0 / P1=0", tone: "good"}
  ])
])`,
  Tree: `Card("Directory Tree", [
  Tree([
    {label: "paseo-plugin", children: [
      {label: "client/genui", note: "Gallery & Playground"},
      {label: "server/genui", note: "RPC & auto-repair"}
    ]}
  ])
])`,
  Code: `Card("Code Block", [
  Code("const total = items.reduce((acc, n) => acc + n, 0);\\nconsole.log(total);", language: "typescript")
])`,
  Snippet: `Card("File Snippet", [
  Snippet("__builtin__/demo-snippet.ts", 1, 14)
])`,
  Diff: `Card("Unified Diff", [
  Diff("--- a/config.ts\\n+++ b/config.ts\\n@@ -1,3 +1,3 @@\\n-export const fps = 120;\\n+export const fps = 60;\\n export const smooth = true;")
])`,
  Diagram: `Card("Flow Diagram", [
  Diagram("flowchart LR\\n  A[Console] --> B[GenUI Tab]\\n  B --> C[Settings]\\n  B --> D[Gallery]\\n  B --> E[Playground]")
])`,
  Calendar: `Card("Monthly Calendar", [
  Calendar([
    {date: "2026-12-17", title: "Console integration", tone: "good"},
    {date: "2026-12-20", title: "Upstream sync", tone: "info"}
  ], month: "2026-12")
])`,
  Gauge: `Card("Gauge Dial", [
  Gauge(94, label: "Stability score", tone: "good")
])`,
  CalendarHeatmap: `Card("Calendar Heatmap", [
  CalendarHeatmap([
    {date: "2026-12-13", value: 3},
    {date: "2026-12-14", value: 6},
    {date: "2026-12-15", value: 2},
    {date: "2026-12-16", value: 8},
    {date: "2026-12-17", value: 5}
  ], label: "Recent commit activity", tone: "good")
])`,
  SegmentedBar: `Card("Segmented Share Bar", [
  SegmentedBar([
    {label: "Client", value: 52, tone: "info"},
    {label: "Server", value: 30, tone: "good"},
    {label: "Tests", value: 18, tone: "warn"}
  ], unit: "%")
])`,
  Slider: `$fps = 60
Card("Numeric Slider", [
  Slider($fps, 15, 60, step: 15, label: "Frame cap (Hz)"),
  Metric("Current", fmt($fps) + " Hz")
])`,
  Stepper: `$count = 2
Card("Counter Stepper", [
  Stepper($count, min: 1, max: 10, step: 1, label: "Workers"),
  Text("Count: " + fmt($count))
])`,
  Toggle: `$compact = true
Card("Boolean Toggle", [
  Toggle($compact, "Enable compact mobile layout"),
  Text($compact ? "Compact layout ON" : "Standard spacing")
])`,
  Choice: `$mode = "Balanced"
Card("Short Choice", [
  Choice($mode, ["Battery", "Balanced", "Smooth"], label: "Animation profile"),
  Text("Selected: " + $mode)
])`,
  Radio: `$target = "console"
Card("Radio Options", [
  Radio($target, [
    {value: "console", detail: "Keep settings and gallery inside one Console tab"},
    {value: "split", detail: "Expose separate sidebar and settings entries"}
  ], label: "Navigation style")
])`,
  Select: `$theme = "Dark"
Card("Dropdown Select", [
  Select($theme, ["System", "Dark", "Light"], label: "Theme"),
  Text("Selected: " + $theme)
])`,
  Checklist: `$items = ["Timeline", "Gallery"]
Card("Multi-select Checklist", [
  Checklist($items, ["Timeline", "Gallery", "Push"], label: "Included items"),
  Text("Checked: " + fmt($items.length))
])`,
  ListEditor: `$folders = ["~/dev/reports", "/tmp/exports"]
Card("List Editor", [
  ListEditor($folders, label: "Extra allowed folders", placeholder: "Add a folder path")
])`,
  Input: `$name = "dsh-paseo"
Card("Text Input", [
  Input($name, label: "Plugin ID", placeholder: "Enter plugin id"),
  Text("Value: " + $name)
])`,
  TextArea: `$memo = "Verified on both mobile and desktop layouts."
Card("Multi-line TextArea", [
  TextArea($memo, label: "Release notes", placeholder: "Enter notes…")
])`,
  DateInput: `$due = "2026-12-20"
Card("Date Input", [
  DateInput($due, label: "Target date"),
  Text("Selected: " + $due)
])`,
  Rating: `$score = 5
Card("Star Rating", [
  Rating($score, max: 5, label: "Smoothness rating"),
  Text("Score: " + fmt($score) + " / 5")
])`,
  Button: `Card("Action Buttons", [
  Row([
    Button("Primary action", Send("Primary clicked"), variant: "primary", icon: "check"),
    Button("Copy sample", Copy("Sample copied"), variant: "secondary", icon: "copy")
  ])
])`,
  Form: `$channels = ["Push"]
$note = ""
Card("Multi-field Form", [
  Form([
    Checklist($channels, ["Push", "Email", "Digest"], label: "Channels"),
    TextArea($note, label: "Notes", placeholder: "Anything else…")
  ], submit: "Submit")
])`,
  Other: `Card("Free-form Other Box", [
  Row([
    Button("Proceed", Send("Proceed"), variant: "primary"),
    Other(label: "Other…", placeholder: "Add custom feedback")
  ])
])`,
  OptionCards: `$pick = "unified"
Card("Option Cards", [
  OptionCards($pick, [
    {value: "unified", title: "Unified plugin", detail: "One Console entry with cohesive styling", icon: "layers"},
    {value: "modular", title: "Separate plugins", detail: "Independent entries and update cycles", icon: "puzzle"}
  ], label: "Architecture")
])`,
  Swatches: `$accent = "#8ba4ff"
Card("Color Swatches", [
  Swatches([
    {value: "#8ba4ff", name: "Blue"},
    {value: "#6cb17b", name: "Green"},
    {value: "#d8b47b", name: "Amber"},
    {value: "#d8847b", name: "Coral"}
  ], $accent, label: "Accent color"),
  Text("Selected: " + $accent)
])`,
  EditableTable: `$rows = [{item: "Domain", amount: 12, paid: true}, {item: "VPS", amount: 24, paid: false}]
Card("Editable Table", [
  EditableTable($rows, [{key: "item", label: "Item"}, {key: "amount", label: "Cost", type: "number"}, {key: "paid", label: "Paid", type: "boolean"}]),
  Metric("Total", "$" + fmt(sum($rows.map(r => r.amount))))
])`,
  FollowUps: `Card("Suggested Follow-ups", [
  FollowUps(["How do I disable web lookups?", "Build a benchmark comparison", "Push commits to origin"])
])`,
  Timer: `Card("Countdown Timer", [
  Timer(90, label: "Build timer")
])`,
  Quiz: `Card("Interactive Quiz", [
  Quiz([
    {q: "Where can you disable GenUI web lookups?", options: ["DSH Console -> GenUI -> Settings", "Only by editing source code"], answer: 0, why: "Toggle Web lookups directly inside the GenUI tab."}
  ])
])`,
  Flashcards: `Card("Flashcards", [
  Flashcards([
    {front: "How do GenUI inputs bind state?", back: "Declare a $state variable (e.g. $seats = 10) and pass it to Slider, Choice, or Toggle."},
    {front: "How is mobile full-screen pop avoided?", back: "Throttled 200ms progressive compile paired with a 60Hz linear height reveal."}
  ])
])`,
  Walkthrough: `Card("Step Walkthrough", [
  Walkthrough([
    {title: "Step 1: State", body: "Declare interactive state with a $ prefix.", code: "$seats = 10", language: "text"},
    {title: "Step 2: Render", body: "Combine controls and metrics inside a Card.", code: "Card(\\"Quote\\", [Slider($seats, 1, 50), Metric(\\"Total\\", fmt($seats * 29))])", language: "text"}
  ])
])`,
  Changes: `Card("Workspace Changes", [
  Changes()
])`,
  Commits: `Card("Branch Commits", [
  Commits(limit: 5)
])`,
  PullRequest: `Card("Pull Request", [
  PullRequest()
])`,
  Threads: `Card("Related Threads", [
  Threads()
])`,
  Tests: `Tests([
  {name: "Settings idle mount renders once", status: "passed", file: "test/genui-audit-fixes.test.cjs", line: 1000},
  {name: "All 88 component demos evaluate target node", status: "passed", file: "test/genui-audit-fixes.test.cjs", line: 1120},
  {name: "Optional remote push", status: "skipped"}
], title: "Test Results")`,
  Json: `Json({plugin: "dsh-paseo", version: "0.21.5", tabs: ["usage", "antigravity", "plugins", "genui", "settings"]}, label: "Plugin Snapshot")`,
  Logs: `Logs("[06:00:01] tsc --noEmit: OK\\n[06:00:05] tests: 231 passed, 0 failed\\n[06:00:08] hermesc: OK", command: "npm run verify", exit: 0)`,
  StackTrace: `StackTrace("Error: Sample stack trace\\n    at renderCard (client/genui/live-ui.tsx:520:11)\\n    at evaluate (shared/genui/core/eval.ts:88:5)", title: "Stack Trace")`,
  Findings: `Findings([
  {severity: "low", title: "Sample review finding", file: "client/genui/gallery.tsx", line: 1, detail: "Shows file, line, explanation, and suggested fix.", fix: "Keep lazy gallery loading and explicit error states", status: "fixed"}
], title: "Review Findings")`,
  Coverage: `Coverage({total: {lines: {covered: 914, total: 1000}, branches: {covered: 421, total: 500}, functions: {covered: 93, total: 100}}})`,
  Dependencies: `Dependencies([
  {name: "@getpaseo/plugin", current: "0.21.5", latest: "0.21.5"},
  {name: "zod", current: "4.6.7", latest: "4.6.7"}
])`,
  Pipeline: `Pipeline([
  {name: "Static checks & tests", status: "passed", jobs: [{name: "tsc --noEmit", status: "passed"}, {name: "unit-tests", status: "passed"}]},
  {name: "Hermes bytecode", status: "passed", jobs: [{name: "hermesc", status: "passed"}]}
])`,
  Benchmark: `Benchmark([
  {name: "Streaming frame cap", before: 120, after: 60, better: "lower", context: "iOS battery"},
  {name: "Idle settings renders", before: 67, after: 1, better: "lower", context: "Loop fixed"}
], unit: "count")`,
  Waterfall: `Waterfall([
  {name: "Parse markdown fences", start: 0, duration: 4, depth: 0},
  {name: "Compile UI DSL", start: 4, duration: 9, depth: 1},
  {name: "Layout & paint", start: 13, duration: 7, depth: 1}
], unit: "ms")`,
  Treemap: `Treemap([
  {path: "client/genui/components", size: 680},
  {path: "client/antigravity", size: 420},
  {path: "server/provider", size: 310}
], unit: "KB")`,
  Board: `Board([
  {title: "Remove standalone entries", status: "Done"},
  {title: "Ship 88 runnable demos", status: "In Progress"},
  {title: "Push to origin/main", status: "Todo"}
], columns: ["Todo", "In Progress", "Done"])`,
  Roadmap: `Roadmap([
  {title: "Timeline smoothness & battery", start: "2026-12-15", end: "2026-12-16", lane: "UX", status: "done"},
  {title: "Unified Console GenUI tab", start: "2026-12-16", end: "2026-12-17", lane: "Arch", status: "in_progress"}
])`,
  Status: `Status([
  {name: "Timeline polish", status: "done", progress: 100, note: "Verified on device"},
  {name: "Console GenUI tab", status: "on-track", progress: 95, note: "Ready for final review"}
])`,
  Plan: `Plan([
  {title: "Consolidate console entry", detail: "Remove duplicate gallery & settings entries", risk: "low", estimate: "15m"},
  {title: "Add 88 runnable demos", detail: "On-demand gallery previews and playground starters", risk: "low", estimate: "30m"}
])`,
  Decision: `Decision([
  {name: "Unified Plugin", scores: [5, 5, 4], pros: ["Single entry & shared theme", "Unified animation budget"], cons: ["Track upstream PRs"]},
  {name: "Separate Plugins", scores: [3, 2, 5], pros: ["Independent updates"], cons: ["Fragmented UI & entries"]}
], ["Cohesion", "Battery & FPS", "Upstream sync"])`,
  Estimate: `Estimate([
  {title: "Templates & i18n", low: 0.5, likely: 1, high: 1.5},
  {title: "Verification & review", low: 0.5, likely: 1, high: 1.5}
], "h")`,
  Environments: `Card("Worktree Environments", [
  Environments()
])`,
  Acceptance: `Acceptance([
  {name: "88/88 runnable component demos", status: "passed"},
  {name: "Playground state isolation & reset", status: "passed"},
  {name: "Bilingual search & full localization", status: "passed"}
])`,
  Compare: `Card("Visual Compare", [
  Compare([
    {src: "__builtin__/demo-before.png", label: "Before"},
    {src: "__builtin__/demo-after.png", label: "After"}
  ])
])`,
  Transcript: `Transcript([
  {name: "Reference", text: "Smooth linear scroll and low battery usage"},
  {name: "Hypothesis", text: "Smooth linear scroll and low battery usage"}
])`,
  Provenance: `Provenance([
  {name: "Local checkout", status: "ok", facts: {branch: "main", sha: "3f5c363"}},
  {name: "Installed plugin", status: "ok", facts: {branch: "main", sha: "3f5c363"}}
])`,
};
