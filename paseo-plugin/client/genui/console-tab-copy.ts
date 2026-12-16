import {
  COMPONENTS,
  type CatalogComponentSpec,
  type ComponentGroup,
  type ComponentName,
} from "../../shared/genui/core/catalog";
import { GALLERY_ORDER, searchComponents } from "../../shared/genui/logic/gallery-search";
import {
  COMPONENT_DEMOS_EN,
  COMPONENT_DEMOS_ZH,
  COMPONENT_META_ZH,
  pureComponentSignature,
  type ComponentLocalizedMeta,
} from "./catalog-demos";

export { COMPONENT_DEMOS_EN, COMPONENT_DEMOS_ZH, COMPONENT_META_ZH, pureComponentSignature, type ComponentLocalizedMeta };

export type GenUiSectionId = "settings" | "gallery" | "playground";

export function parseGenUiSection(value: unknown): GenUiSectionId | undefined {
  if (value === "settings" || value === "gallery" || value === "playground") return value;
  return undefined;
}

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

export function componentDisplayMeta(
  name: ComponentName,
  locale: string,
): { readonly title: string; readonly summary: string | null } {
  if (locale === "zh-CN") {
    const meta = COMPONENT_META_ZH[name];
    return {
      title: `${meta.label} · ${name}`,
      summary: meta.summary,
    };
  }
  const spec: CatalogComponentSpec = COMPONENTS[name];
  return {
    title: name,
    summary: spec.summary ?? null,
  };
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
    code: COMPONENT_DEMOS_ZH.Decision,
  },
  {
    id: "form",
    label: "多字段表单",
    code: COMPONENT_DEMOS_ZH.Form,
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
    code: COMPONENT_DEMOS_EN.Decision,
  },
  {
    id: "form",
    label: "Form",
    code: COMPONENT_DEMOS_EN.Form,
  },
];

export function getPlaygroundTemplates(locale: string): readonly PlaygroundTemplate[] {
  return locale === "zh-CN" ? PLAYGROUND_TEMPLATES_ZH : PLAYGROUND_TEMPLATES_EN;
}

/**
 * Returns a runnable, target-rendering starter ```ui spec for any of the 88
 * catalog components in `zh-CN` or `en`.
 */
export function buildComponentStarterSpec(name: ComponentName, locale: string): string {
  return locale === "zh-CN" ? COMPONENT_DEMOS_ZH[name] : COMPONENT_DEMOS_EN[name];
}

/**
 * Ranked bilingual search across English component names, localized Chinese
 * labels/aliases/summaries, Chinese/English group labels, and offline examples.
 */
export function filterGalleryComponents(
  query: string,
  locale: string,
  byComponent: ReadonlyMap<ComponentName, readonly string[]> = new Map(),
): ComponentName[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];

  const ranked = new Map<ComponentName, number>();
  const record = (name: ComponentName, rank: number) => {
    const prev = ranked.get(name);
    if (prev === undefined || rank < prev) ranked.set(name, rank);
  };

  for (const name of GALLERY_ORDER) {
    const lowerName = name.toLowerCase();
    const zhMeta = COMPONENT_META_ZH[name];
    const zhLabel = zhMeta.label.toLowerCase();
    const zhSummary = zhMeta.summary.toLowerCase();
    const zhKeywords = (zhMeta.keywords ?? []).map((kw) => kw.toLowerCase());
    const zhGroup = GROUP_LABELS_ZH[COMPONENTS[name].group].toLowerCase();

    if (lowerName === needle || zhLabel === needle || zhKeywords.some((kw) => kw === needle)) {
      record(name, 0);
    } else if (
      lowerName.startsWith(needle) ||
      zhLabel.startsWith(needle) ||
      zhKeywords.some((kw) => kw.startsWith(needle))
    ) {
      record(name, 1);
    } else if (
      lowerName.includes(needle) ||
      zhLabel.includes(needle) ||
      zhKeywords.some((kw) => kw.includes(needle))
    ) {
      record(name, 2);
    } else if (zhSummary.includes(needle)) {
      record(name, 3);
    } else if (locale === "zh-CN" && zhGroup.includes(needle)) {
      record(name, 4);
    }
  }

  for (const match of searchComponents(query, byComponent)) {
    const baseRank = match.kind === "prefix" ? 1 : match.kind === "name" ? 2 : match.kind === "group" ? 4 : 5;
    record(match.name, baseRank);
  }

  return [...ranked.entries()]
    .sort((a, b) => a[1] - b[1] || GALLERY_ORDER.indexOf(a[0]) - GALLERY_ORDER.indexOf(b[0]))
    .map(([name]) => name);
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
  readonly expandPreview: string;
  readonly collapsePreview: string;
  readonly tryInPlayground: string;
  readonly showPrimaryExample: string;
  readonly showAllExamples: (count: number) => string;
  readonly loadingExample: (file: string) => string;
  readonly exampleLoadFailed: (file: string) => string;
  readonly loadErrorTitle: string;
  readonly retry: string;
  readonly openPlayground: string;
  readonly noOfflineExamplesNote: string;
  readonly playgroundHint: string;
  readonly templatesLabel: string;
  readonly restoreDraft: string;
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
          : `${componentCount} 个内置组件 · 全部自带可运行示例 · 统一管理设置与调试`,
      tabSettings: "偏好设置",
      tabGallery: "组件画廊",
      tabPlayground: "在线调试",
      quickLinksTitle: "内置画廊与调试",
      quickGalleryLabel: "浏览 GenUI 组件画廊",
      quickGalleryHint: (componentCount) =>
        `支持中英文检索全部 ${componentCount} 个内置组件，支持就地展开预览或一键载入调试台。`,
      quickGalleryAction: "进入画廊",
      quickPlaygroundLabel: "打开在线 ```ui 调试台",
      quickPlaygroundHint: "内置交互计算器、表格、决策卡与表单模板，所改即所得。",
      quickPlaygroundAction: "开始调试",
      searchPlaceholder: (componentCount) =>
        `搜索 ${componentCount} 个组件（支持中英文，如 决策、表格、按钮、图表、Form）…`,
      noSearchResults: "未找到匹配的组件，试试其他关键词或清空搜索。",
      clearSearch: "清空搜索",
      allInGroupHint: "点击组件芯片可聚焦单个组件并自动展开预览，再次点击取消筛选",
      expandPreview: "预览",
      collapsePreview: "收起",
      tryInPlayground: "试玩",
      showPrimaryExample: "仅看主示例",
      showAllExamples: (count) => `展开全部 ${count} 个示例`,
      loadingExample: (file) => `正在加载示例 ${file}…`,
      exampleLoadFailed: (file) => `示例 ${file} 加载失败`,
      loadErrorTitle: "离线示例列表加载失败",
      retry: "重试",
      openPlayground: "去在线调试",
      noOfflineExamplesNote: "当前未安装额外离线示例包，已为全部 88 个组件内置可运行实时预览——点「预览」就地查看，点「试玩」进入调试台。",
      playgroundHint: "直接编辑下方 ```ui 代码或切换快捷模板，实时预览卡片交互效果：",
      templatesLabel: "快捷模板",
      restoreDraft: "恢复上次草稿",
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
        : `${componentCount} components · built-in live demos · unified settings & playground`,
    tabSettings: "Settings",
    tabGallery: "Gallery",
    tabPlayground: "Playground",
    quickLinksTitle: "Gallery & Playground",
    quickGalleryLabel: "Browse Component Gallery",
    quickGalleryHint: (componentCount) =>
      `Search all ${componentCount} built-in components with inline live previews and Playground starters.`,
    quickGalleryAction: "Browse",
    quickPlaygroundLabel: "Open Live ```ui Playground",
    quickPlaygroundHint: "Edit specs interactively with starter templates and instant live preview.",
    quickPlaygroundAction: "Open",
    searchPlaceholder: (componentCount) =>
      `Search ${componentCount} components (e.g. Chart, Diagram, Table, Decision)…`,
    noSearchResults: "No components match your search. Try another keyword or clear the filter.",
    clearSearch: "Clear search",
    allInGroupHint: "Tap a component chip to focus it and expand its live preview; tap again to reset",
    expandPreview: "Preview",
    collapsePreview: "Hide",
    tryInPlayground: "Try live",
    showPrimaryExample: "Primary example",
    showAllExamples: (count) => `Show all ${count} examples`,
    loadingExample: (file) => `Loading ${file}…`,
    exampleLoadFailed: (file) => `Could not load ${file}`,
    loadErrorTitle: "Could not load gallery examples",
    retry: "Retry",
    openPlayground: "Open Playground",
    noOfflineExamplesNote: "No external gallery pack installed. Built-in runnable demos are ready for all 88 components — tap Preview inline or Try live in Playground.",
    playgroundHint: "Edit the ```ui spec below or pick a starter template to preview live:",
    templatesLabel: "Templates",
    restoreDraft: "Restore previous draft",
    sourceHeader: "```ui source",
    copySource: "Copy",
    copiedToast: "Source copied",
    copyFailedToast: "Could not copy",
    resetTemplate: "Reset",
    livePreviewLabel: "Live preview",
    previewSendToast: (msg) => `Preview mode: would send "${msg}"`,
  };
}
