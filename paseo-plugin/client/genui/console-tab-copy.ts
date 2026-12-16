import { COMPONENTS, type ComponentGroup, type ComponentName } from "../../shared/genui/core/catalog";
import { GALLERY_ORDER, searchComponents } from "../../shared/genui/logic/gallery-search";

export type GenUiSectionId = "settings" | "gallery" | "playground";

interface PendingGenUiSection {
  readonly section: GenUiSectionId;
  readonly seq: number;
}

let genUiSectionSeq = 0;
let pendingGenUiSection: PendingGenUiSection | null = null;
const sectionListeners = new Set<(req: PendingGenUiSection) => void>();

/** Request the integrated DSH Console `GenUI` tab to switch to a specific sub-section. */
export function requestGenUiSection(section: GenUiSectionId): number {
  genUiSectionSeq += 1;
  const req: PendingGenUiSection = { section, seq: genUiSectionSeq };
  pendingGenUiSection = req;
  for (const listener of sectionListeners) {
    try {
      listener(req);
    } catch {
      // Listener errors must never block navigation requests.
    }
  }
  return req.seq;
}

export function consumePendingGenUiSection(): PendingGenUiSection | null {
  const next = pendingGenUiSection;
  pendingGenUiSection = null;
  return next;
}

export function subscribeGenUiSection(
  listener: (req: PendingGenUiSection) => void,
): () => void {
  sectionListeners.add(listener);
  return () => {
    sectionListeners.delete(listener);
  };
}

export function resetGenUiSectionRequestsForTests(): void {
  pendingGenUiSection = null;
  sectionListeners.clear();
}

const GROUP_LABELS_ZH: Readonly<Record<ComponentGroup, string>> = {
  Layout: "布局",
  Content: "内容",
  Media: "媒体",
  Data: "数据与图表",
  Inputs: "交互输入",
  Widgets: "小工具",
  Project: "项目与 Git",
  Dev: "开发与日志",
  Manage: "计划与管理",
  Evidence: "核验与证据",
};

const GROUP_LABELS_EN: Readonly<Record<ComponentGroup, string>> = {
  Layout: "Layout",
  Content: "Content",
  Media: "Media",
  Data: "Data",
  Inputs: "Inputs",
  Widgets: "Widgets",
  Project: "Project",
  Dev: "Dev",
  Manage: "Manage",
  Evidence: "Evidence",
};

export function galleryGroupLabel(group: ComponentGroup, locale: string): string {
  return locale === "zh-CN" ? GROUP_LABELS_ZH[group] : GROUP_LABELS_EN[group];
}

export interface PlaygroundTemplate {
  readonly id: string;
  readonly label: string;
  readonly code: string;
}

const PLAYGROUND_TEMPLATES_ZH: readonly PlaygroundTemplate[] = [
  {
    id: "calculator",
    label: "交互计算器",
    code: `$seats = 12
$plan = "专业版"
price = $plan == "专业版" ? 29 : 12
Card("互动报价计算器", [
  Row([Choice($plan, ["基础版", "专业版"]), Slider($seats, 1, 50, label: "席位数")]),
  Row([
    Metric("单席位", "¥" + fmt(price)),
    Metric("月度总计", "¥" + fmt(price * $seats), tone: "good")
  ]),
  Button("确认选择 " + $plan + "（" + $seats + " 席位）", Send("已选择 " + $plan + "，" + $seats + " 个席位"), variant: "primary")
])`,
  },
  {
    id: "metrics-table",
    label: "指标与状态表",
    code: `Card("服务巡检总览", [
  Row([
    Metric("在线节点", "4 / 4", note: "全部健康", tone: "good"),
    Metric("平均延迟", "42 ms", note: "P95 68 ms", tone: "info"),
    Metric("告警数", "1", note: "磁盘待清理", tone: "warn")
  ]),
  Table(
    ["服务模块", "状态", "说明"],
    [
      ["网关代理", Badge("正常", tone: "good"), "吞吐稳定，零 5xx"],
      ["模型路由", Badge("正常", tone: "good"), "多账号池余额充足"],
      ["日志归档", Badge("关注", tone: "warn"), "本地缓存目录占比 82%"]
    ]
  )
])`,
  },
  {
    id: "decision",
    label: "方案决策卡",
    code: `Decision([
  {name: "本机单插件融合", scores: [5, 5, 4], pros: ["单一入口零割裂", "共享帧率与主题门控"], cons: ["需按上游变化同步"]},
  {name: "多插件分别安装", scores: [3, 2, 5], pros: ["上游独立升级"], cons: ["入口分散、样式割裂"]}
], ["体验一体感", "省电与性能", "上游跟进成本"])`,
  },
  {
    id: "form",
    label: "多字段表单",
    code: `$channels = ["站内通知"]
$note = ""
Card("发布前确认", [
  Form([
    Checklist($channels, ["站内通知", "移动推送", "邮件摘要"], label: "需要开启的通知渠道"),
    TextArea($note, label: "补充说明", placeholder: "输入本次发布注意事项…")
  ], submit: "提交配置")
])`,
  },
];

const PLAYGROUND_TEMPLATES_EN: readonly PlaygroundTemplate[] = [
  {
    id: "calculator",
    label: "Calculator",
    code: `$seats = 12
$plan = "Pro"
price = $plan == "Pro" ? 29 : 12
Card("Interactive Pricing Calculator", [
  Row([Choice($plan, ["Basic", "Pro"]), Slider($seats, 1, 50, label: "Seats")]),
  Row([
    Metric("Per seat", "$" + fmt(price)),
    Metric("Monthly total", "$" + fmt(price * $seats), tone: "good")
  ]),
  Button("Select " + $plan + " (" + $seats + " seats)", Send("Selected " + $plan + " with " + $seats + " seats"), variant: "primary")
])`,
  },
  {
    id: "metrics-table",
    label: "Metrics & Table",
    code: `Card("Service Health", [
  Row([
    Metric("Nodes", "4 / 4", note: "Healthy", tone: "good"),
    Metric("Latency", "42 ms", note: "P95 68 ms", tone: "info"),
    Metric("Alerts", "1", note: "Disk cleanup", tone: "warn")
  ]),
  Table(
    ["Module", "Status", "Notes"],
    [
      ["Gateway", Badge("OK", tone: "good"), "Zero 5xx responses"],
      ["Router", Badge("OK", tone: "good"), "Pool quota healthy"],
      ["Archiver", Badge("Watch", tone: "warn"), "Cache volume at 82%"]
    ]
  )
])`,
  },
  {
    id: "decision",
    label: "Decision",
    code: `Decision([
  {name: "Unified Plugin", scores: [5, 5, 4], pros: ["Single entry & shared theme", "Unified animation budget"], cons: ["Track upstream PRs"]},
  {name: "Separate Plugins", scores: [3, 2, 5], pros: ["Independent updates"], cons: ["Fragmented UI & entries"]}
], ["Cohesion", "Battery & FPS", "Upstream sync"])`,
  },
  {
    id: "form",
    label: "Form",
    code: `$channels = ["Push"]
$note = ""
Card("Release checklist", [
  Form([
    Checklist($channels, ["Push", "Email", "Digest"], label: "Notification channels"),
    TextArea($note, label: "Notes", placeholder: "Anything else to include…")
  ], submit: "Send answers")
])`,
  },
];

export function getPlaygroundTemplates(locale: string): readonly PlaygroundTemplate[] {
  return locale === "zh-CN" ? PLAYGROUND_TEMPLATES_ZH : PLAYGROUND_TEMPLATES_EN;
}

const COMPONENT_STARTER_ZH: Partial<Record<ComponentName, string>> = {
  Card: `Card("示例卡片", [
  Text("这里可以放置正文、指标、表格或交互控件。"),
  Badge("已就绪", tone: "good")
])`,
  Row: `Card("横向自适应排布", [
  Row([
    Metric("CPU 占用", "18%", tone: "good"),
    Metric("内存", "412 MB", tone: "info")
  ])
])`,
  Stack: `Card("纵向堆叠", [
  Stack([
    Badge("步骤一", tone: "info"),
    Text("按垂直方向整齐排列子元素。")
  ])
])`,
  Tabs: `Card("多标签切换", [
  Tabs(["概览", "详情"], [
    Text("这是「概览」标签内容。"),
    KeyValue([["版本", "0.21.5"], ["状态", "运行中"]])
  ])
])`,
  Details: `Card("可折叠区块", [
  Details("展开查看详细说明", [
    Text("适合收纳次要日志或补充说明，默认不占用主视图空间。")
  ], open: true)
])`,
  Callout: `Callout("可以在「偏好设置」里随时关闭联网查询，从而隐藏地图与外链搜图能力。", tone: "info", title: "提示")`,
  Metric: `Row([
  Metric("通过率", "100%", note: "230 / 230 单测", tone: "good"),
  Metric("严重问题", "0", note: "P0 / P1 清零", tone: "good")
])`,
  Badge: `Card("状态徽标", [
  Row([
    Badge("正常", tone: "good"),
    Badge("提示", tone: "info"),
    Badge("告警", tone: "warn"),
    Badge("异常", tone: "bad")
  ])
])`,
  KeyValue: `Card("键值对摘要", [
  KeyValue([
    ["当前插件", "dsh-paseo"],
    ["运行模式", "一体化融合控制台"],
    ["目标平台", "iOS / Web / Desktop"]
  ])
])`,
  Table: `Table(
  ["组件", "分类", "状态"],
  [
    ["Table", "数据与图表", Badge("支持横滑与卡片切换", tone: "good")],
    ["Decision", "计划与管理", Badge("支持权重调优", tone: "info")]
  ]
)`,
  Chart: `Card("周活跃趋势", [
  Chart("bar", ["周一", "周二", "周三", "周四", "周五"], {"完成任务": [5, 8, 6, 11, 9]}, unit: "项")
])`,
  Progress: `Card("任务进度", [
  Progress(85, label: "回归测试覆盖度", tone: "good")
])`,
  Steps: `Card("发布流程", [
  Steps([
    {title: "静态类型与契约检查", detail: "tsc --noEmit + 生命周期钩子审计", status: "done"},
    {title: "Hermes 字节码验证", detail: "确认移动端真机兼容", status: "done"},
    {title: "推送至远端分支", detail: "等待手动确认授权", status: "current"}
  ])
])`,
  Timeline: `Card("变更时间线", [
  Timeline([
    {time: "05:40", title: "完成 GenUI 融合", detail: "单插件统一承载", tone: "good"},
    {time: "06:00", title: "三轮复审通过", detail: "P0=0 / P1=0", tone: "good"}
  ])
])`,
  Diagram: `Card("请求流向", [
  Diagram("flowchart LR\\n  A[DSH 控制台] --> B[GenUI Tab]\\n  B --> C[偏好设置]\\n  B --> D[组件画廊]\\n  B --> E[在线调试]")
])`,
  Gauge: `Card("健康度仪表", [
  Gauge(94, label: "稳定性评分", tone: "good")
])`,
  SegmentedBar: `Card("耗时占比", [
  SegmentedBar([
    {label: "网络", value: 45, tone: "info"},
    {label: "编译", value: 30, tone: "good"},
    {label: "渲染", value: 25, tone: "warn"}
  ], unit: "%")
])`,
  Slider: `$n = 30
Card("滑块控制", [
  Slider($n, 10, 60, step: 5, label: "帧率上限（Hz）"),
  Metric("当前设置", fmt($n) + " Hz")
])`,
  Toggle: `$enabled = true
Card("开关控件", [
  Toggle($enabled, "启用紧凑模式"),
  Text($enabled ? "当前：紧凑模式已开启" : "当前：标准留白模式")
])`,
  Choice: `$mode = "均衡"
Card("单项选择", [
  Choice($mode, ["省电", "均衡", "流畅"], label: "动画档位"),
  Text("已选择档位：" + $mode)
])`,
  Form: PLAYGROUND_TEMPLATES_ZH[3]!.code,
  Decision: PLAYGROUND_TEMPLATES_ZH[2]!.code,
  Plan: `Plan([
  {title: "统一控制台入口", detail: "移除重复的侧边栏与独立设置页", risk: "low", estimate: "15m"},
  {title: "汉化画廊与调试台", detail: "完整中文化分类、检索与示例模板", risk: "low", estimate: "30m"}
])`,
  Findings: `Findings([
  {severity: "low", title: "示例审查项", file: "client/genui/gallery.tsx", line: 1, detail: "支持展示定位、原因与建议修复。", status: "fixed"}
], title: "代码审查结果")`,
  Acceptance: `Acceptance([
  {name: "单入口收敛", status: "passed"},
  {name: "中文化画廊与调试台", status: "passed"},
  {name: "P0 / P1 问题清零", status: "passed"}
])`,
  Estimate: `Estimate([
  {title: "排版设计", low: 0.5, likely: 1, high: 1.5},
  {title: "联调与验收", low: 0.5, likely: 1, high: 2}
], "h")`,
  Status: `Status([
  {name: "时间流优化", status: "done", progress: 100, note: "真机验证通过"},
  {name: "控制台融合", status: "on-track", progress: 95, note: "等待最终复核"}
])`,
};

/**
 * Generates a runnable starter ```ui spec for any catalog component so users can
 * immediately preview/experiment in the integrated Playground even without bundled
 * offline gallery files.
 */
export function buildComponentStarterSpec(name: ComponentName, locale: string): string {
  const customZh = locale === "zh-CN" ? COMPONENT_STARTER_ZH[name] : undefined;
  if (customZh) return customZh;
  const spec = COMPONENTS[name];
  const groupLabel = galleryGroupLabel(spec.group, locale);
  if (locale === "zh-CN") {
    return `Card("${name} 组件调试模板", [
  KeyValue([
    ["组件名", "${name}"],
    ["所属分类", "${groupLabel}"]
  ]),
  Text("可参考上方语法签名直接在此处编写 \`${name}(...)\` 并实时预览效果。")
])`;
  }
  return `Card("${name} Starter", [
  KeyValue([
    ["Component", "${name}"],
    ["Group", "${groupLabel}"]
  ]),
  Text("Edit this spec using the signature above to try \`${name}(...)\` live.")
])`;
}

/**
 * Bilingual search across component names, English/Chinese group names,
 * summaries, and any available offline example file names.
 */
export function filterGalleryComponents(
  query: string,
  locale: string,
  byComponent: ReadonlyMap<ComponentName, readonly string[]> = new Map(),
): ComponentName[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const baseMatches = searchComponents(query, byComponent).map((m) => m.name);
  const seen = new Set<ComponentName>(baseMatches);
  if (locale === "zh-CN") {
    for (const name of GALLERY_ORDER) {
      if (seen.has(name)) continue;
      const zhGroup = GROUP_LABELS_ZH[COMPONENTS[name].group].toLowerCase();
      if (zhGroup.includes(needle)) {
        seen.add(name);
        baseMatches.push(name);
      }
    }
  }
  return baseMatches;
}

export interface GenUiConsoleCopy {
  readonly title: string;
  readonly subtitle: (componentCount: number, exampleCount: number) => string;
  readonly tabSettings: string;
  readonly tabGallery: string;
  readonly tabPlayground: string;
  readonly quickLinksTitle: string;
  readonly quickGalleryLabel: string;
  readonly quickGalleryHint: (componentCount: number) => string;
  readonly quickGalleryAction: string;
  readonly quickPlaygroundLabel: string;
  readonly quickPlaygroundHint: string;
  readonly quickPlaygroundAction: string;
  readonly searchPlaceholder: (componentCount: number) => string;
  readonly noSearchResults: string;
  readonly clearSearch: string;
  readonly allInGroupHint: string;
  readonly tryInPlayground: string;
  readonly showPrimaryExample: string;
  readonly showAllExamples: (count: number) => string;
  readonly loadingExample: (file: string) => string;
  readonly loadErrorTitle: string;
  readonly retry: string;
  readonly openPlayground: string;
  readonly noOfflineExamplesNote: string;
  readonly playgroundHint: string;
  readonly templatesLabel: string;
  readonly sourceHeader: string;
  readonly copySource: string;
  readonly copiedToast: string;
  readonly copyFailedToast: string;
  readonly resetTemplate: string;
  readonly livePreviewLabel: string;
  readonly previewSendToast: (msg: string) => string;
}

export function getGenUiConsoleCopy(locale: string): GenUiConsoleCopy {
  if (locale === "zh-CN") {
    return {
      title: "GenUI 交互组件",
      subtitle: (componentCount, exampleCount) =>
        exampleCount > 0
          ? `${componentCount} 个内置组件 · ${exampleCount} 个离线示例 · 统一管理设置与调试`
          : `${componentCount} 个内置组件 · 10 个分类 · 统一管理设置、画廊与在线调试`,
      tabSettings: "偏好设置",
      tabGallery: "组件画廊",
      tabPlayground: "在线调试",
      quickLinksTitle: "内置画廊与调试",
      quickGalleryLabel: "浏览 GenUI 组件画廊",
      quickGalleryHint: (componentCount) =>
        `按分类检索全部 ${componentCount} 个内置组件签名，支持一键载入调试台预览。`,
      quickGalleryAction: "进入画廊",
      quickPlaygroundLabel: "打开在线 ```ui 调试台",
      quickPlaygroundHint: "内置交互计算器、表格、决策卡与表单模板，所改即所得。",
      quickPlaygroundAction: "开始调试",
      searchPlaceholder: (componentCount) =>
        `搜索 ${componentCount} 个组件（支持中英文，如 图表、决策、Table、Form）…`,
      noSearchResults: "未找到匹配的组件，试试其他关键词或清空搜索。",
      clearSearch: "清空搜索",
      allInGroupHint: "点击组件芯片可聚焦单个组件，再次点击取消筛选",
      tryInPlayground: "试玩",
      showPrimaryExample: "仅看主示例",
      showAllExamples: (count) => `展开全部 ${count} 个示例`,
      loadingExample: (file) => `正在加载示例 ${file}…`,
      loadErrorTitle: "离线示例列表加载失败",
      retry: "重试",
      openPlayground: "去在线调试",
      noOfflineExamplesNote: "当前精简版未内置离线示例文件；下方可查阅全部组件签名，点右侧「试玩」即可在调试台实时预览。",
      playgroundHint: "直接编辑下方 ```ui 代码或切换快捷模板，实时预览卡片交互效果：",
      templatesLabel: "快捷模板",
      sourceHeader: "```ui 源码",
      copySource: "复制",
      copiedToast: "已复制源码",
      copyFailedToast: "复制失败",
      resetTemplate: "重置",
      livePreviewLabel: "实时预览",
      previewSendToast: (msg) => `演示模式：将发送「${msg}」`,
    };
  }

  return {
    title: "Generative UI",
    subtitle: (componentCount, exampleCount) =>
      exampleCount > 0
        ? `${componentCount} components · ${exampleCount} examples · unified settings & playground`
        : `${componentCount} components in 10 groups · unified settings, catalog & playground`,
    tabSettings: "Settings",
    tabGallery: "Gallery",
    tabPlayground: "Playground",
    quickLinksTitle: "Gallery & Playground",
    quickGalleryLabel: "Browse Component Gallery",
    quickGalleryHint: (componentCount) =>
      `Search all ${componentCount} built-in component signatures and launch any starter in Playground.`,
    quickGalleryAction: "Browse",
    quickPlaygroundLabel: "Open Live ```ui Playground",
    quickPlaygroundHint: "Edit specs interactively with starter templates and instant live preview.",
    quickPlaygroundAction: "Open",
    searchPlaceholder: (componentCount) =>
      `Search ${componentCount} components (e.g. Chart, Diagram, Table, Decision)…`,
    noSearchResults: "No components match your search. Try another keyword or clear the filter.",
    clearSearch: "Clear search",
    allInGroupHint: "Tap a component chip to focus it, or tap again to show the full group",
    tryInPlayground: "Try live",
    showPrimaryExample: "Primary example",
    showAllExamples: (count) => `Show all ${count} examples`,
    loadingExample: (file) => `Loading ${file}…`,
    loadErrorTitle: "Could not load gallery examples",
    retry: "Retry",
    openPlayground: "Open Playground",
    noOfflineExamplesNote: "No bundled offline examples installed. Browse all component signatures below or tap \"Try live\" to open a starter in Playground.",
    playgroundHint: "Edit the ```ui spec below or pick a starter template to preview live:",
    templatesLabel: "Templates",
    sourceHeader: "```ui source",
    copySource: "Copy",
    copiedToast: "Source copied",
    copyFailedToast: "Could not copy",
    resetTemplate: "Reset",
    livePreviewLabel: "Live preview",
    previewSendToast: (msg) => `Preview mode: would send "${msg}"`,
  };
}
