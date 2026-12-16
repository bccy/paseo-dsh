import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import React from "react";
import { Text, View } from "react-native";
import { genuiSettings, type GenUiSettingsValues } from "../../shared/genui/settings";
import { useCurrentLocale } from "../use-locale";

export interface GenUiSettingsCopy {
  readonly loading: string;
  readonly agentSection: string;
  readonly autoInstructionsLabel: string;
  readonly autoInstructionsHint: string;
  readonly autoRepairLabel: string;
  readonly autoRepairHint: string;
  readonly networkSection: string;
  readonly webLookupsLabel: string;
  readonly webLookupsHint: string;
  readonly filesSection: string;
  readonly extraFoldersLabel: string;
  readonly extraFoldersHint: string;
  readonly applyFoldersLabel: string;
  readonly saveAction: string;
  readonly gallerySection: string;
  readonly openGalleryLabel: string;
  readonly openGalleryHint: string;
  readonly openGalleryAction: string;
}

export function getGenUiSettingsCopy(locale: string): GenUiSettingsCopy {
  if (locale === "zh-CN") {
    return {
      loading: "正在读取 GenUI 设置…",
      agentSection: "Agent 指令与自动修复",
      autoInstructionsLabel: "自动向新会话注入 GenUI 提示词",
      autoInstructionsHint: "新建会话时自动附加 ```ui 与 ```app 交互组件参考，使模型可直接输出富界面卡片（DSH 与 Antigravity 对新打开会话生效；Codex / Claude 等其他引擎对新建会话生效）。",
      autoRepairLabel: "卡片报错时自动要求 AI 重写",
      autoRepairHint: "当回复中的 ```ui 块出现编译错误时，自动向模型补发一次修复请求（会产生一轮额外回复并重新标为未读）。",
      networkSection: "联网查询与地图/搜图",
      webLookupsLabel: "允许联网查询（Map / ImageSearch / 外链图）",
      webLookupsHint: "开启后允许 Map（OpenStreetMap 地图与地理编码）、ImageSearch（Wikimedia 搜图）与 https 图片通过本机 Paseo daemon 代理加载；关闭后自动从提示词撤掉地图示例。",
      filesSection: "本地文件读取范围",
      extraFoldersLabel: "额外允许读取的目录",
      extraFoldersHint: "除当前工作区、线程存储目录和 /tmp 外，允许 Load、Snippet 和 Image 读取的目录路径（多个目录用逗号或换行分隔）。",
      applyFoldersLabel: "保存目录配置",
      saveAction: "保存",
      gallerySection: "组件画廊",
      openGalleryLabel: "打开 Gen-UI 组件画廊",
      openGalleryHint: "预览内置交互组件效果并在线调试 ```ui 语法。",
      openGalleryAction: "打开",
    };
  }
  return {
    loading: "Loading settings…",
    agentSection: "Agent instructions",
    autoInstructionsLabel: "Automatically teach new agents Generative UI",
    autoInstructionsHint: "Appends the ```ui and ```app component reference to agents' system prompts (applies to newly opened sessions on DSH / Antigravity, and newly created agents on Codex / Claude).",
    autoRepairLabel: "Ask agents to fix broken blocks",
    autoRepairHint: "When a reply has ```ui blocks that show as errors, send the agent one follow-up to rewrite them. The follow-up is a new turn, so the chat shows as unread again when it ends.",
    networkSection: "Network and web lookups",
    webLookupsLabel: "Web lookups",
    webLookupsHint: "Lets ImageSearch (Wikimedia Commons), Map (Photon geocoding and OpenStreetMap tiles), and https Image links fetch through the Paseo daemon with private-IP protection and caching.",
    filesSection: "Files",
    extraFoldersLabel: "Extra folders",
    extraFoldersHint: "Comma-separated folders, besides the workspace, thread storage and /tmp, that Load, Snippet and Image can read.",
    applyFoldersLabel: "Apply folder changes",
    saveAction: "Save",
    gallerySection: "Component gallery",
    openGalleryLabel: "Open Gen-UI Gallery",
    openGalleryHint: "Preview built-in components and experiment with live ```ui specs.",
    openGalleryAction: "Open",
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
  if (patch.sidebarItem !== undefined && patch.sidebarItem !== current.sidebarItem) {
    diff.sidebarItem = patch.sidebarItem;
  }
  return diff;
}

export function GenUiSettingsContent({
  theme,
  onOpenGallery,
}: {
  readonly theme: Pick<PluginSurfaceProps["theme"], "colors">;
  readonly onOpenGallery?: () => void;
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

      {onOpenGallery ? (
        <SettingsSection title={copy.gallerySection}>
          <SettingsCard>
            <SettingsAction
              label={copy.openGalleryLabel}
              hint={copy.openGalleryHint}
              actionLabel={copy.openGalleryAction}
              onPress={onOpenGallery}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}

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

export function GenUiSettingsScreen({ theme }: PluginSurfaceProps) {
  return <GenUiSettingsContent theme={theme} />;
}
