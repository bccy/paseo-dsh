import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { estimateGenUiPromptStats } from "../../shared/genui/instructions";
import {
  GENUI_PROMPT_PROFILES,
  genuiSettings,
  parseFolders,
  type GenUiPromptProfile,
  type GenUiSettingsValues,
} from "../../shared/genui/settings";
import { useCurrentLocale } from "../use-locale";

export interface GenUiSettingsCopy {
  readonly loading: string;
  readonly agentSection: string;
  readonly autoInstructionsLabel: string;
  readonly autoInstructionsHint: string;
  readonly autoRepairLabel: string;
  readonly autoRepairHint: string;
  readonly promptSection: string;
  readonly promptProfileLabel: string;
  readonly promptProfiles: Readonly<Record<GenUiPromptProfile, { readonly label: string; readonly hint: string }>>;
  readonly promptEstimate: (kb: string, tokens: number, savedPct: number) => string;
  readonly promptModulesLockedHint: (profile: GenUiPromptProfile) => string;
  readonly promptModulesNote: string;
  readonly includeMediaLabel: string;
  readonly includeMediaHint: string;
  readonly includeWidgetsLabel: string;
  readonly includeWidgetsHint: string;
  readonly includeMultimodalEvidenceLabel: string;
  readonly includeMultimodalEvidenceHint: string;
  readonly includeHtmlAppLabel: string;
  readonly includeHtmlAppHint: string;
  readonly includeDraftLabel: string;
  readonly includeDraftHint: string;
  readonly networkSection: string;
  readonly webLookupsLabel: string;
  readonly webLookupsHint: string;
  readonly filesSection: string;
  readonly extraFoldersLabel: string;
  readonly extraFoldersHint: string;
  readonly applyFoldersLabel: string;
  readonly saveAction: string;
}

export function getGenUiSettingsCopy(locale: string): GenUiSettingsCopy {
  if (locale === "zh-CN") {
    return {
      loading: "正在读取 GenUI 设置…",
      agentSection: "Agent 指令与自动修复",
      autoInstructionsLabel: "自动向新会话注入 GenUI 提示词",
      autoInstructionsHint: "新建会话时自动附加 ```ui 交互组件参考，使模型可直接输出富界面卡片（DSH 与 Antigravity 对新打开会话生效；Codex / Claude 等其他引擎对新建会话生效）。",
      autoRepairLabel: "卡片报错时自动要求 AI 重写",
      autoRepairHint: "当回复中的 ```ui 块出现编译错误时，自动向模型补发一次修复请求（会产生一轮额外回复并重新标为未读）。",
      promptSection: "提示词精简与模块裁剪",
      promptProfileLabel: "注入档位",
      promptProfiles: {
        compact: {
          label: "精简开发版（推荐）",
          hint: "压缩重复规则与冗长示例，默认剔除 5 个低频模块，可按需勾选下方扩展开关。",
        },
        minimal: {
          label: "极简核心版",
          hint: "仅注入最常用的约 39 个排版、表格、代码审查与交互组件，Token 占用最低。",
        },
        full: {
          label: "完整原版",
          hint: "注入上游完整 88 组件与全部 14 段示范（约 18.1 KB），适合需要全量能力时使用。",
        },
      },
      promptEstimate: (kb, tokens, savedPct) =>
        savedPct > 0
          ? `当前提示词约 ${kb} KB（~${tokens} tokens），较完整原版节省 ${savedPct}%`
          : `当前提示词约 ${kb} KB（~${tokens} tokens，完整原版基准）`,
      promptModulesLockedHint: (profile) =>
        profile === "minimal"
          ? "当前为「极简核心版」，以下 5 个扩展模块已自动排除；切回「精简开发版」可单独勾选。"
          : "当前为「完整原版」，已包含全部组件；切回「精简开发版」可按需裁剪以下模块。",
      promptModulesNote: "关闭开关仅从注入提示词中剔除，客户端渲染器全部保留，历史消息里的旧卡片仍可正常显示。",
      includeMediaLabel: "地图与找图（Map / ImageSearch / Gallery / Hotspots）",
      includeMediaHint: "包含地图路线、联网搜图、相册和图片热点标注的提示词说明。",
      includeWidgetsLabel: "教学小工具（Timer / Quiz / Flashcards / Walkthrough）",
      includeWidgetsHint: "包含计时器、选择题测验、翻面闪卡和分步教学向导。",
      includeMultimodalEvidenceLabel: "多模态与溯源（Transcript / Compare / Provenance）",
      includeMultimodalEvidenceHint: "包含语音转写对比、像素图对比与版本链路溯源（常用 Acceptance 验收卡始终保留）。",
      includeHtmlAppLabel: "HTML 沙盒小应用（```app）",
      includeHtmlAppHint: "允许模型在气泡中输出独立 HTML+JS 小游戏或自定义交互画布。",
      includeDraftLabel: "草稿编辑（Draft）",
      includeDraftHint: "包含可原地编辑并带入回复的 PR 评论 / 文案草稿框。",
      networkSection: "联网查询与外链图片",
      webLookupsLabel: "允许联网查询（外链图片 / 地图与搜图）",
      webLookupsHint: "开启后允许 https 图片及（若开启地图找图模块时的）OpenStreetMap / Wikimedia 通过本机 Paseo daemon 安全代理加载。",
      filesSection: "本地文件读取范围",
      extraFoldersLabel: "额外允许读取的目录",
      extraFoldersHint: "除当前工作区、线程存储目录和 /tmp 外，允许 Load、Snippet 和 Image 读取的目录路径（多个目录用逗号或换行分隔）。",
      applyFoldersLabel: "保存目录配置",
      saveAction: "保存",
    };
  }
  return {
    loading: "Loading settings…",
    agentSection: "Agent instructions",
    autoInstructionsLabel: "Automatically teach new agents Generative UI",
    autoInstructionsHint: "Appends the ```ui component reference to agents' system prompts (applies to newly opened sessions on DSH / Antigravity, and newly created agents on Codex / Claude).",
    autoRepairLabel: "Ask agents to fix broken blocks",
    autoRepairHint: "When a reply has ```ui blocks that show as errors, send the agent one follow-up to rewrite them. The follow-up is a new turn, so the chat shows as unread again when it ends.",
    promptSection: "Prompt size & module pruning",
    promptProfileLabel: "Prompt preset",
    promptProfiles: {
      compact: {
        label: "Compact Dev (Recommended)",
        hint: "Trims verbose examples and excludes 5 low-frequency modules by default; toggle extras below.",
      },
      minimal: {
        label: "Minimal Core",
        hint: "Injects only ~39 highest-frequency layout, table, code-review, and form components.",
      },
      full: {
        label: "Full Upstream",
        hint: "Injects all 88 components and 14 examples (~18.1 KB).",
      },
    },
    promptEstimate: (kb, tokens, savedPct) =>
      savedPct > 0
        ? `Estimated prompt: ${kb} KB (~${tokens} tokens), saving ${savedPct}% vs Full`
        : `Estimated prompt: ${kb} KB (~${tokens} tokens, Full baseline)`,
    promptModulesLockedHint: (profile) =>
      profile === "minimal"
        ? "Minimal Core always omits these 5 optional modules; switch to Compact Dev to customize."
        : "Full Upstream always includes all modules; switch to Compact Dev to prune individual modules.",
    promptModulesNote: "Turning a module off only omits it from injected prompts; all renderers stay active for historic messages.",
    includeMediaLabel: "Maps & photo search (Map / ImageSearch / Gallery / Hotspots)",
    includeMediaHint: "Include map routes, Wikimedia photo search, galleries, and image hotspots in prompts.",
    includeWidgetsLabel: "Study widgets (Timer / Quiz / Flashcards / Walkthrough)",
    includeWidgetsHint: "Include timers, quizzes, flashcards, and step walkthrough widgets.",
    includeMultimodalEvidenceLabel: "Multimodal & provenance (Transcript / Compare / Provenance)",
    includeMultimodalEvidenceHint: "Include transcript WER, pixel compare, and provenance chains (Acceptance stays included).",
    includeHtmlAppLabel: "HTML sandbox apps (```app)",
    includeHtmlAppHint: "Allow ```app self-contained HTML/JS widgets inside chat replies.",
    includeDraftLabel: "Draft editor (Draft)",
    includeDraftHint: "Include inline-editable Draft blocks for messages and PR comments.",
    networkSection: "Network and web lookups",
    webLookupsLabel: "Web lookups",
    webLookupsHint: "Lets https Image links (and Map / ImageSearch when enabled) fetch through the Paseo daemon with private-IP protection and caching.",
    filesSection: "Files",
    extraFoldersLabel: "Extra folders",
    extraFoldersHint: "Comma-separated folders, besides the workspace, thread storage and /tmp, that Load, Snippet and Image can read.",
    applyFoldersLabel: "Apply folder changes",
    saveAction: "Save",
  };
}

const EMPTY_PATCH: Partial<GenUiSettingsValues> = {};

function diffSettingsPatch(
  current: GenUiSettingsValues,
  patch: Partial<GenUiSettingsValues>,
): Partial<GenUiSettingsValues> {
  const diff: Partial<GenUiSettingsValues> = {};
  if (patch.autoInstructions !== undefined && patch.autoInstructions !== current.autoInstructions) {
    diff.autoInstructions = patch.autoInstructions;
  }
  if (patch.autoRepair !== undefined && patch.autoRepair !== current.autoRepair) {
    diff.autoRepair = patch.autoRepair;
  }
  if (patch.webLookups !== undefined && patch.webLookups !== current.webLookups) {
    diff.webLookups = patch.webLookups;
  }
  if (patch.extraFolders !== undefined && patch.extraFolders !== current.extraFolders) {
    diff.extraFolders = patch.extraFolders;
  }
  if (patch.promptProfile !== undefined && patch.promptProfile !== current.promptProfile) {
    diff.promptProfile = patch.promptProfile;
  }
  if (patch.includeMedia !== undefined && patch.includeMedia !== current.includeMedia) {
    diff.includeMedia = patch.includeMedia;
  }
  if (patch.includeWidgets !== undefined && patch.includeWidgets !== current.includeWidgets) {
    diff.includeWidgets = patch.includeWidgets;
  }
  if (
    patch.includeMultimodalEvidence !== undefined &&
    patch.includeMultimodalEvidence !== current.includeMultimodalEvidence
  ) {
    diff.includeMultimodalEvidence = patch.includeMultimodalEvidence;
  }
  if (patch.includeHtmlApp !== undefined && patch.includeHtmlApp !== current.includeHtmlApp) {
    diff.includeHtmlApp = patch.includeHtmlApp;
  }
  if (patch.includeDraft !== undefined && patch.includeDraft !== current.includeDraft) {
    diff.includeDraft = patch.includeDraft;
  }
  if (patch.sidebarItem !== undefined && patch.sidebarItem !== current.sidebarItem) {
    diff.sidebarItem = patch.sidebarItem;
  }
  return diff;
}

export function GenUiSettingsContent({
  theme,
}: {
  readonly theme: Pick<PluginSurfaceProps["theme"], "colors">;
}) {
  const locale = useCurrentLocale();
  const copy = getGenUiSettingsCopy(locale);
  const settings = useSettings(genuiSettings);
  const [folders, setFolders] = React.useState<string | null>(null);
  const [localSaving, setLocalSaving] = React.useState(false);
  const [inFlightPatch, setInFlightPatch] = React.useState<Partial<GenUiSettingsValues>>(EMPTY_PATCH);
  const inFlightRef = React.useRef(false);
  const mountedRef = React.useRef(true);
  const latestRef = React.useRef(settings);
  latestRef.current = settings;

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const commitPatch = React.useCallback((patch: Partial<GenUiSettingsValues>) => {
    if (inFlightRef.current) return;
    const current = latestRef.current;
    if (current.status !== "ready" || current.saving) return;
    const diff = diffSettingsPatch(current.values, patch);
    if (Object.keys(diff).length === 0) return;

    inFlightRef.current = true;
    setLocalSaving(true);
    setInFlightPatch(diff);
    const nextValues: GenUiSettingsValues = { ...current.values, ...diff };
    void current
      .save(nextValues, current.revision)
      .finally(() => {
        inFlightRef.current = false;
        if (!mountedRef.current) return;
        setLocalSaving(false);
        setInFlightPatch(EMPTY_PATCH);
      });
  }, []);

  if (settings.status === "loading") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{copy.loading}</Text>
      </View>
    );
  }

  if (settings.status !== "ready") {
    return (
      <View style={{ padding: 16 }}>
        <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>{settings.error}</Text>
      </View>
    );
  }

  const busy = settings.saving || localSaving;
  const values: GenUiSettingsValues =
    Object.keys(inFlightPatch).length > 0
      ? { ...settings.values, ...inFlightPatch }
      : settings.values;
  const saveError = settings.saveError;
  const activeProfile: GenUiPromptProfile = values.promptProfile ?? "compact";
  const promptStats = estimateGenUiPromptStats({
    profile: activeProfile,
    webLookups: values.webLookups,
    extraFolders: parseFolders(values.extraFolders),
    includeMedia: values.includeMedia,
    includeWidgets: values.includeWidgets,
    includeMultimodalEvidence: values.includeMultimodalEvidence,
    includeHtmlApp: values.includeHtmlApp,
    includeDraft: values.includeDraft,
  });
  const kbText = (promptStats.chars / 1024).toFixed(1);
  const modulesCustomizable = activeProfile === "compact";

  return (
    <View style={{ gap: 16 }}>
      {saveError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12.5 }}>{saveError}</Text>
      ) : null}
      <SettingsSection title={copy.agentSection}>
        <SettingsCard>
          <SettingsSwitch
            label={copy.autoInstructionsLabel}
            hint={copy.autoInstructionsHint}
            value={values.autoInstructions}
            disabled={busy}
            onValueChange={(autoInstructions) => {
              commitPatch({ autoInstructions });
            }}
          />
          <SettingsSwitch
            label={copy.autoRepairLabel}
            hint={copy.autoRepairHint}
            value={values.autoRepair}
            disabled={busy}
            onValueChange={(autoRepair) => {
              commitPatch({ autoRepair });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={copy.promptSection}>
        <SettingsCard>
          <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }}>
              {copy.promptProfileLabel}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {GENUI_PROMPT_PROFILES.map((profile) => {
                const selected = activeProfile === profile;
                return (
                  <Pressable
                    key={profile}
                    accessibilityRole="radio"
                    accessibilityState={{ selected, disabled: busy }}
                    disabled={busy}
                    onPress={() => commitPatch({ promptProfile: profile })}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 7,
                      borderWidth: StyleSheet?.hairlineWidth ?? 1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selected ? theme.colors.accent : theme.colors.surface1,
                      opacity: busy ? 0.6 : 1,
                    }}
                  >
                    <Text
                      style={{
                        color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                        fontSize: 12.5,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {copy.promptProfiles[profile].label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
              {copy.promptProfiles[activeProfile].hint}
            </Text>
            <Text
              style={{
                color: promptStats.savedPercent > 0 ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: "600",
              }}
            >
              {copy.promptEstimate(kbText, promptStats.approxTokens, promptStats.savedPercent)}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
              {modulesCustomizable ? copy.promptModulesNote : copy.promptModulesLockedHint(activeProfile)}
            </Text>
          </View>
          <SettingsSwitch
            label={copy.includeMediaLabel}
            hint={copy.includeMediaHint}
            value={activeProfile === "full" ? true : activeProfile === "minimal" ? false : values.includeMedia}
            disabled={busy || !modulesCustomizable}
            onValueChange={(includeMedia) => {
              commitPatch({ includeMedia });
            }}
          />
          <SettingsSwitch
            label={copy.includeWidgetsLabel}
            hint={copy.includeWidgetsHint}
            value={activeProfile === "full" ? true : activeProfile === "minimal" ? false : values.includeWidgets}
            disabled={busy || !modulesCustomizable}
            onValueChange={(includeWidgets) => {
              commitPatch({ includeWidgets });
            }}
          />
          <SettingsSwitch
            label={copy.includeMultimodalEvidenceLabel}
            hint={copy.includeMultimodalEvidenceHint}
            value={
              activeProfile === "full"
                ? true
                : activeProfile === "minimal"
                  ? false
                  : values.includeMultimodalEvidence
            }
            disabled={busy || !modulesCustomizable}
            onValueChange={(includeMultimodalEvidence) => {
              commitPatch({ includeMultimodalEvidence });
            }}
          />
          <SettingsSwitch
            label={copy.includeHtmlAppLabel}
            hint={copy.includeHtmlAppHint}
            value={activeProfile === "full" ? true : activeProfile === "minimal" ? false : values.includeHtmlApp}
            disabled={busy || !modulesCustomizable}
            onValueChange={(includeHtmlApp) => {
              commitPatch({ includeHtmlApp });
            }}
          />
          <SettingsSwitch
            label={copy.includeDraftLabel}
            hint={copy.includeDraftHint}
            value={activeProfile === "full" ? true : activeProfile === "minimal" ? false : values.includeDraft}
            disabled={busy || !modulesCustomizable}
            onValueChange={(includeDraft) => {
              commitPatch({ includeDraft });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={copy.networkSection}>
        <SettingsCard>
          <SettingsSwitch
            label={copy.webLookupsLabel}
            hint={copy.webLookupsHint}
            value={values.webLookups}
            disabled={busy}
            onValueChange={(webLookups) => {
              commitPatch({ webLookups });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={copy.filesSection}>
        <SettingsCard>
          <SettingsInput
            label={copy.extraFoldersLabel}
            hint={copy.extraFoldersHint}
            initialValue={values.extraFolders}
            placeholder="~/dev/scratch"
            disabled={busy}
            onChangeText={setFolders}
          />
          <SettingsAction
            label={copy.applyFoldersLabel}
            actionLabel={copy.saveAction}
            disabled={busy || folders === null || folders === values.extraFolders}
            onPress={() => {
              if (folders !== null) commitPatch({ extraFolders: folders });
            }}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}
