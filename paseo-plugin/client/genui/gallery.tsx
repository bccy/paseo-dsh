import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  COMPONENTS,
  componentSignature,
  type ComponentGroup,
  type ComponentName,
} from "../../shared/genui/core/catalog";
import { componentsIn, GALLERY_GROUPS } from "../../shared/genui/logic/gallery-search";
import { galleryGetRpc, galleryListRpc } from "../../shared/genui/rpc";
import { SegmentedControl } from "../console-ui";
import { useCurrentLocale } from "../use-locale";
import {
  buildComponentStarterSpec,
  consumePendingGenUiSection,
  filterGalleryComponents,
  galleryGroupLabel,
  getGenUiConsoleCopy,
  getPlaygroundTemplates,
  subscribeGenUiSection,
  type GenUiSectionId,
} from "./console-tab-copy";
import { SpecBlockView } from "./live-ui";
import type { UiRuntime } from "./runtime";
import { GenUiSettingsContent } from "./settings";

const COMPONENT_COUNT = Object.keys(COMPONENTS).length;

function isComponent(name: string): name is ComponentName {
  return Object.hasOwn(COMPONENTS, name);
}

function componentOfFile(file: string): ComponentName | null {
  const prefix = file.replace(/\.ui$/, "").split("-")[0] ?? "";
  return isComponent(prefix) ? prefix : null;
}

export interface GenUiConsoleTabProps {
  readonly theme: PluginTheme;
  readonly compact: boolean;
  readonly platform: "ios" | "android" | "web";
  readonly playAudio: UiRuntime["playAudio"];
  readonly initialSection?: GenUiSectionId;
  readonly initialComponent?: string | null;
}

/**
 * Integrated GenUI tab rendered inside the DSH Console's shared scroll view.
 * Unifies preferences (`GenUiSettingsContent`), the full localized component
 * catalog/gallery, and the interactive ```ui Playground into a single surface.
 */
export function GenUiConsoleTab({
  theme,
  compact,
  platform,
  playAudio,
  initialSection = "settings",
  initialComponent = null,
}: GenUiConsoleTabProps) {
  const locale = useCurrentLocale();
  const copy = useMemo(() => getGenUiConsoleCopy(locale), [locale]);
  const templates = useMemo(() => getPlaygroundTemplates(locale), [locale]);
  const toast = useToast();
  const listGallery = useRpc(galleryListRpc);

  const lastSeqRef = useRef(0);
  const [section, setSection] = useState<GenUiSectionId>(() => {
    const pending = consumePendingGenUiSection();
    if (pending) {
      lastSeqRef.current = pending.seq;
      return pending.section;
    }
    return initialComponent && isComponent(initialComponent) ? "gallery" : initialSection;
  });

  useEffect(() => {
    return subscribeGenUiSection((req) => {
      if (req.seq <= lastSeqRef.current) return;
      lastSeqRef.current = req.seq;
      consumePendingGenUiSection();
      setSection(req.section);
    });
  }, []);

  const [files, setFiles] = useState<string[]>([]);
  const [filesLoaded, setFilesLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const galleryRequestedRef = useRef(false);

  // Lazy-load offline gallery file index only when the user visits the Gallery sub-section.
  useEffect(() => {
    if (section !== "gallery" && !galleryRequestedRef.current) return;
    galleryRequestedRef.current = true;
    let live = true;
    setLoadError(null);
    void listGallery({})
      .then((res) => {
        if (live) {
          setFiles(res.names);
          setFilesLoaded(true);
        }
      })
      .catch((cause: unknown) => {
        if (live) {
          setLoadError(cause instanceof Error ? cause.message : String(cause));
          setFilesLoaded(true);
        }
      });
    return () => {
      live = false;
    };
  }, [section, listGallery, reloadNonce]);

  const [activeGroup, setActiveGroup] = useState<ComponentGroup>("Layout");
  const [selectedComponent, setSelectedComponent] = useState<ComponentName | null>(
    initialComponent && isComponent(initialComponent) ? initialComponent : null,
  );
  const [query, setQuery] = useState("");

  const [activeTemplateId, setActiveTemplateId] = useState<string>(() => templates[0]?.id ?? "calculator");
  const [playgroundCode, setPlaygroundCode] = useState<string>(() => templates[0]?.code ?? "");
  const [playgroundDirty, setPlaygroundDirty] = useState(false);

  // Keep pristine default template synced if locale changes before the user edits it.
  useEffect(() => {
    if (playgroundDirty) return;
    const match = templates.find((t) => t.id === activeTemplateId) ?? templates[0];
    if (match) setPlaygroundCode(match.code);
  }, [templates, activeTemplateId, playgroundDirty]);

  const byComponent = useMemo(() => {
    const map = new Map<ComponentName, string[]>();
    for (const f of files) {
      const comp = componentOfFile(f);
      if (!comp) continue;
      map.set(comp, [...(map.get(comp) ?? []), f]);
    }
    return map;
  }, [files]);

  const searchResults = useMemo(() => {
    if (!query.trim()) return null;
    return filterGalleryComponents(query, locale, byComponent);
  }, [byComponent, locale, query]);

  const visibleComponents: ComponentName[] = useMemo(() => {
    if (selectedComponent) return [selectedComponent];
    if (searchResults) return searchResults;
    return componentsIn(activeGroup);
  }, [activeGroup, searchResults, selectedComponent]);

  const sendPreview = useCallback(
    async (msg: string) => {
      toast.show(copy.previewSendToast(msg), { variant: "info" });
    },
    [copy, toast],
  );

  const openComponentInPlayground = useCallback(
    (name: ComponentName) => {
      setActiveTemplateId(`component:${name}`);
      setPlaygroundCode(buildComponentStarterSpec(name, locale));
      setPlaygroundDirty(true);
      setSection("playground");
    },
    [locale],
  );

  const sectionOptions = useMemo(
    () => [
      { value: "settings" as const, label: copy.tabSettings, icon: "Settings" },
      { value: "gallery" as const, label: copy.tabGallery, icon: "LayoutGrid" },
      { value: "playground" as const, label: copy.tabPlayground, icon: "Code" },
    ],
    [copy.tabGallery, copy.tabPlayground, copy.tabSettings],
  );

  return (
    <View style={{ gap: compact ? 14 : 18 }}>
      {/* Unified header + 3-way sub-navigation */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: compact ? "stretch" : "center",
          gap: 10,
        }}
      >
        <View style={{ gap: 2, flex: compact ? undefined : 1, minWidth: 0 }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: compact ? 16 : 18,
              fontWeight: "700",
            }}
          >
            {copy.title}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
            {copy.subtitle(COMPONENT_COUNT, files.length)}
          </Text>
        </View>
        <SegmentedControl
          colors={theme.colors}
          options={sectionOptions}
          value={section}
          onChange={(next) => {
            if (next === "settings" || next === "gallery" || next === "playground") {
              setSection(next);
            }
          }}
          fullWidth={compact}
        />
      </View>

      {section === "settings" ? (
        <View style={{ gap: 16 }}>
          <GenUiSettingsContent theme={theme} />
          <SettingsSection title={copy.quickLinksTitle}>
            <SettingsCard>
              <SettingsAction
                label={copy.quickGalleryLabel}
                hint={copy.quickGalleryHint(COMPONENT_COUNT)}
                actionLabel={copy.quickGalleryAction}
                onPress={() => setSection("gallery")}
              />
              <SettingsAction
                label={copy.quickPlaygroundLabel}
                hint={copy.quickPlaygroundHint}
                actionLabel={copy.quickPlaygroundAction}
                onPress={() => setSection("playground")}
              />
            </SettingsCard>
          </SettingsSection>
        </View>
      ) : section === "playground" ? (
        <View style={{ gap: 12 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>
            {copy.playgroundHint}
          </Text>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, fontWeight: "600" }}>
              {copy.templatesLabel}
            </Text>
            <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false}>
              <View style={{ flexDirection: "row", gap: 6 }}>
                {templates.map((tpl) => {
                  const active = activeTemplateId === tpl.id;
                  return (
                    <Pressable
                      key={tpl.id}
                      onPress={() => {
                        setActiveTemplateId(tpl.id);
                        setPlaygroundCode(tpl.code);
                        setPlaygroundDirty(false);
                      }}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 999,
                        backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                      }}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accentForeground : theme.colors.foreground,
                          fontSize: 12,
                          fontWeight: active ? "600" : "400",
                        }}
                      >
                        {tpl.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
          </View>

          <View
            style={{
              borderRadius: 10,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              overflow: "hidden",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: theme.colors.border,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                  fontFamily: "monospace",
                }}
              >
                {copy.sourceHeader}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <Pressable
                  onPress={() => {
                    void copyText(playgroundCode).then(
                      () => toast.show(copy.copiedToast, { variant: "success" }),
                      () => toast.error(copy.copyFailedToast),
                    );
                  }}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {copy.copySource}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    const base = templates.find((t) => t.id === activeTemplateId) ?? templates[0];
                    if (!base) return;
                    setActiveTemplateId(base.id);
                    setPlaygroundCode(base.code);
                    setPlaygroundDirty(false);
                  }}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
                >
                  <Icon name="RotateCcw" size={12} color={theme.colors.foregroundMuted} />
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {copy.resetTemplate}
                  </Text>
                </Pressable>
              </View>
            </View>
            <TextInput
              multiline
              value={playgroundCode}
              onChangeText={(next) => {
                setPlaygroundCode(next);
                setPlaygroundDirty(true);
              }}
              style={{
                minHeight: compact ? 140 : 170,
                color: theme.colors.foreground,
                fontFamily: "monospace",
                fontSize: 12.5,
                lineHeight: 18,
                padding: 12,
                textAlignVertical: "top",
              }}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, fontWeight: "600" }}>
              {copy.livePreviewLabel}
            </Text>
            <SpecBlockView
              code={playgroundCode}
              complete={true}
              stateKey="paseo.genui.playground"
              scope="gallery"
              send={sendPreview}
              openFile={null}
              playAudio={playAudio}
              theme={theme}
              compact={compact}
              platform={platform}
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: 14 }}>
          <View style={{ gap: 10 }}>
            <TextInput
              value={query}
              onChangeText={(txt) => {
                setQuery(txt);
                if (txt.trim()) setSelectedComponent(null);
              }}
              placeholder={copy.searchPlaceholder(COMPONENT_COUNT)}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                borderRadius: 8,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                color: theme.colors.foreground,
                paddingHorizontal: 12,
                paddingVertical: 8,
                fontSize: 13,
              }}
            />

            <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false}>
              <View style={{ flexDirection: "row", gap: 6 }}>
                {GALLERY_GROUPS.map((group) => {
                  const active = !selectedComponent && !query.trim() && activeGroup === group;
                  return (
                    <Pressable
                      key={group}
                      onPress={() => {
                        setActiveGroup(group);
                        setSelectedComponent(null);
                        setQuery("");
                      }}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 999,
                        backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                      }}
                    >
                      <Text
                        style={{
                          color: active ? theme.colors.accentForeground : theme.colors.foreground,
                          fontSize: 12,
                          fontWeight: active ? "600" : "400",
                        }}
                      >
                        {galleryGroupLabel(group, locale)} ({componentsIn(group).length})
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>

            {!query.trim() ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                  {copy.allInGroupHint}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {componentsIn(activeGroup).map((comp) => {
                    const active = selectedComponent === comp;
                    return (
                      <Pressable
                        key={comp}
                        onPress={() => setSelectedComponent(active ? null : comp)}
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 4,
                          borderRadius: 6,
                          backgroundColor: active ? theme.colors.surface2 : "transparent",
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: active ? theme.colors.foregroundMuted : theme.colors.border,
                        }}
                      >
                        <Text
                          style={{
                            color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                            fontSize: 11.5,
                            fontFamily: "monospace",
                          }}
                        >
                          {comp}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>

          {filesLoaded && loadError !== null ? (
            <View
              style={{
                borderRadius: 10,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.statusDanger,
                backgroundColor: theme.colors.surface1,
                padding: 12,
                gap: 8,
              }}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
                {copy.loadErrorTitle}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>{loadError}</Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable
                  onPress={() => setReloadNonce((n) => n + 1)}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 8,
                    backgroundColor: theme.colors.accent,
                  }}
                >
                  <Text style={{ color: theme.colors.accentForeground, fontSize: 12.5, fontWeight: "600" }}>
                    {copy.retry}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setSection("playground")}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                    {copy.openPlayground}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : filesLoaded && files.length === 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                borderRadius: 8,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                paddingHorizontal: 10,
                paddingVertical: 8,
              }}
            >
              <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1, lineHeight: 17 }}>
                {copy.noOfflineExamplesNote}
              </Text>
            </View>
          ) : null}

          {visibleComponents.length === 0 ? (
            <View
              style={{
                borderRadius: 10,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                padding: 16,
                alignItems: "center",
                gap: 10,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                {copy.noSearchResults}
              </Text>
              <Pressable
                onPress={() => {
                  setQuery("");
                  setSelectedComponent(null);
                }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                  {copy.clearSearch}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={{ gap: 12 }}>
              {visibleComponents.map((comp) => (
                <GalleryComponentSection
                  key={comp}
                  name={comp}
                  locale={locale}
                  files={byComponent.get(comp) ?? []}
                  theme={theme}
                  compact={compact}
                  platform={platform}
                  playAudio={playAudio}
                  send={sendPreview}
                  onTryInPlayground={openComponentInPlayground}
                />
              ))}
            </View>
          )}
        </View>
      )}
    </View>
  );
}

function GalleryComponentSection({
  name,
  locale,
  files,
  theme,
  compact,
  platform,
  playAudio,
  send,
  onTryInPlayground,
}: {
  name: ComponentName;
  locale: string;
  files: readonly string[];
  theme: PluginTheme;
  compact: boolean;
  platform: "ios" | "android" | "web";
  playAudio: UiRuntime["playAudio"];
  send(text: string): Promise<void>;
  onTryInPlayground(name: ComponentName): void;
}) {
  const copy = useMemo(() => getGenUiConsoleCopy(locale), [locale]);
  const [expandedAll, setExpandedAll] = useState(false);
  const shownFiles = expandedAll ? files : files.slice(0, 1);
  const groupText = galleryGroupLabel(COMPONENTS[name].group, locale);

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 10 : 12,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0, flexWrap: "wrap" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14.5, fontWeight: "700" }}>{name}</Text>
          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 999,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{groupText}</Text>
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {files.length > 1 ? (
            <Pressable onPress={() => setExpandedAll((e) => !e)}>
              <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
                {expandedAll ? copy.showPrimaryExample : copy.showAllExamples(files.length)}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => onTryInPlayground(name)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: theme.colors.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
            }}
          >
            <Icon name="Play" size={11} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foreground, fontSize: 11.5, fontWeight: "600" }}>
              {copy.tryInPlayground}
            </Text>
          </Pressable>
        </View>
      </View>

      <Text
        selectable
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 11.5,
          lineHeight: 16,
          fontFamily: "monospace",
        }}
      >
        {componentSignature(name)}
      </Text>

      {shownFiles.map((file) => (
        <GalleryExampleCard
          key={file}
          file={file}
          locale={locale}
          theme={theme}
          compact={compact}
          platform={platform}
          playAudio={playAudio}
          send={send}
        />
      ))}
    </View>
  );
}

function GalleryExampleCard({
  file,
  locale,
  theme,
  compact,
  platform,
  playAudio,
  send,
}: {
  file: string;
  locale: string;
  theme: PluginTheme;
  compact: boolean;
  platform: "ios" | "android" | "web";
  playAudio: UiRuntime["playAudio"];
  send(text: string): Promise<void>;
}) {
  const copy = useMemo(() => getGenUiConsoleCopy(locale), [locale]);
  const getSpec = useRpc(galleryGetRpc);
  const [source, setSource] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void getSpec({ name: file }).then((res) => {
      if (live) setSource(res.source);
    });
    return () => {
      live = false;
    };
  }, [file, getSpec]);

  if (source === null) {
    return (
      <View
        style={{
          padding: 10,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {copy.loadingExample(file)}
        </Text>
      </View>
    );
  }

  return (
    <SpecBlockView
      code={source}
      complete={true}
      stateKey={`paseo.genui.gallery:${file}`}
      scope="gallery"
      send={send}
      openFile={null}
      playAudio={playAudio}
      theme={theme}
      compact={compact}
      platform={platform}
      footerLabel={`gallery/${file}`}
    />
  );
}
