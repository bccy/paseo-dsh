import { ExternalLink, Icon as PaseoIcon, Modal, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { fileDownloadRpc, fileInfoRpc } from "../../../shared/genui/rpc";
import { fileBadge, fileBaseName, fileKindLabel, formatFileSize } from "../../../shared/genui/logic/file-card";
import { ImageLightbox } from "./image-lightbox";
import React, { useContext, useEffect, useRef, useState } from "react";
import { Image as RNImage, Platform, Pressable, StyleSheet, View } from "react-native";
import { Text as RNText, TextInput } from "../typography";
import { acceptDraftEdit, draftScope, draftText, resolveDraftEdit, type SavedDraftEdit } from "../../../shared/genui/logic/reply";
import { keyValuePairs } from "../../../shared/genui/logic/content-model";
import { parseListRows } from "../../../shared/genui/logic/explain-logic";
import { resolveIconName } from "../../../shared/genui/logic/icons";
import { entityKind, imageRef, inlineFacts, sourceLinks, type EntityKind } from "../../../shared/genui/logic/references-model";
import { finiteNumber, isNode, list, optionalText, text, tone, type Props } from "../../../shared/genui/logic/values";
import { InlineMarkdown, MarkdownText } from "../markdown";
import { ErrorLine, RenderNode } from "../node-renderer";
import { InTableContext, NodeKeyContext, propsKey, toneColor, toneMutedColor, usePersistedState, useRuntimeTypography, useUiRuntime, type ImageUrl } from "../runtime";
import { genUiBadgeStyle, resolveKeyValueRowStacked, scaleGenUiFontSize } from "../theme";
import { useItemFeedback } from "./feedback";

export function Text({ props }: { props: Props }) {
  const { theme, compact } = useUiRuntime();
  const content = text(props.text);
  const t = tone(props.tone);
  const color = t === "neutral" ? theme.colors.foreground : toneColor(theme, t);
  return <MarkdownText text={content} theme={theme} compact={compact} color={color} />;
}

export function Callout({ props }: { props: Props }) {
  const { theme, compact } = useUiRuntime();
  const body = text(props.text);
  const title = optionalText(props.title);
  const t = tone(props.tone);

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: compact ? 10 : 12,
        paddingVertical: compact ? 8 : 10,
        flexDirection: "row",
        gap: compact ? 6 : 8,
      }}
    >
      {t === "neutral" ? null : (
        <View style={{ paddingTop: 2 }}>
          <PaseoIcon name={CALLOUT_ICONS[t]} size={14} color={toneColor(theme, t)} />
        </View>
      )}
      <View style={{ flex: 1, gap: 4 }}>
        {title ? (
          <RNText style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {title}
          </RNText>
        ) : null}
        <MarkdownText text={body} theme={theme} compact={compact} />
      </View>
    </View>
  );
}

const CALLOUT_ICONS = { good: "CircleCheck", warn: "AlertTriangle", bad: "CircleX", info: "Info" } as const;

export function Draft({ props }: { props: Props }) {
  const nodeKey = useContext(NodeKeyContext);
  const original = text(props.markdown);
  const title = optionalText(props.title);
  const scope = draftScope(nodeKey !== "" ? nodeKey : propsKey([title, original]));
  return <DraftBody key={scope} scope={scope} original={original} title={title} />;
}

function DraftBody({ scope, original, title }: { scope: string; original: string; title: string | null }) {
  const { theme, compact, answer, superseded, queued, setQueued, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const toast = useToast();
  const [mode, setMode] = useState<"view" | "source" | "edit">("view");
  const [saved, setSaved] = usePersistedState<SavedDraftEdit | null>(scope, null, acceptDraftEdit);
  const edited = resolveDraftEdit(saved, original);
  const body = edited ?? original;
  const open = !answer && !superseded;
  const prevTitle = useRef(title);

  useEffect(() => {
    if (saved !== null && saved.original !== original) {
      setSaved(null);
      if (open) setQueued(scope, null);
      setMode((value) => (value === "edit" ? "view" : value));
    }
  }, [saved, original, open, scope, setSaved, setQueued]);

  useEffect(() => {
    if (prevTitle.current === title) return;
    prevTitle.current = title;
    if (open && edited !== null && queued(scope) !== null) {
      setQueued(scope, draftText(title, original, edited));
    }
  }, [title, open, edited, original, scope, queued, setQueued]);

  const edit = (next: string | null) => {
    setSaved(next === null ? null : { original, edited: next });
    setQueued(scope, next === null ? null : draftText(title, original, next));
  };
  const action = (label: string, onPress: () => void, active = false) => (
    <Pressable accessibilityRole="button" onPress={onPress} hitSlop={8}>
      <RNText style={{ color: active ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 11.5, fontWeight: "500" }}>
        {label}
      </RNText>
    </Pressable>
  );
  const toggle = (target: "source" | "edit") => setMode((value) => (value === target ? "view" : target));

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <RNText numberOfLines={1} style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
          {(title ?? (isZh ? "草稿" : "Draft")) + (edited !== null && edited.trim() !== original.trim() ? (isZh ? " · 已编辑" : " · edited") : "")}
        </RNText>
        {open && edited !== null ? action(isZh ? "撤销修改" : "Undo edit", () => { edit(null); setMode("view"); }) : null}
        {open ? action(mode === "edit" ? (isZh ? "完成" : "Done") : (isZh ? "编辑" : "Edit"), () => toggle("edit"), mode === "edit") : null}
        {mode === "edit" ? null : action(isZh ? "源码" : "Source", () => toggle("source"), mode === "source")}
        {action(isZh ? "复制" : "Copy", () => {
          void copyText(body).then(
            () => toast.show(isZh ? "已复制" : "Copied", { variant: "success" }),
            () => toast.error(isZh ? "复制失败" : "Could not copy"),
          );
        })}
      </View>
      <View style={{ padding: 10 }}>
        {mode === "edit" && open ? (
          <TextInput
            multiline
            autoFocus
            value={body}
            onChangeText={edit}
            style={{
              minHeight: 160,
              color: theme.colors.foreground,
              fontFamily: "monospace",
              fontSize: 12,
              lineHeight: 19,
              textAlignVertical: "top",
              padding: 0,
            }}
          />
        ) : mode === "source" ? (
          <RNText selectable style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12, lineHeight: 19 }}>
            {body}
          </RNText>
        ) : (
          <MarkdownText text={body} theme={theme} compact={compact} />
        )}
      </View>
    </View>
  );
}

export function Metric({ props }: { props: Props }) {
  const { theme, compact } = useUiRuntime();
  const label = text(props.label);
  const value = text(props.value);
  const note = optionalText(props.note);
  const t = tone(props.tone);

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        paddingHorizontal: compact ? 9 : 12,
        paddingVertical: compact ? 7 : 10,
        gap: compact ? 1 : 2,
      }}
    >
      <RNText numberOfLines={2} selectable style={{ color: theme.colors.foregroundMuted, fontSize: compact ? 11.5 : 12 }}>{label}</RNText>
      <RNText
        selectable
        style={{
          color: toneColor(theme, t),
          fontSize: compact ? 18 : 20,
          fontWeight: "700",
        }}
      >
        {value}
      </RNText>
      {note ? (
        <RNText selectable style={{ color: toneMutedColor(theme, t), fontSize: compact ? 11.5 : 12 }}>{note}</RNText>
      ) : null}
    </View>
  );
}

export function Badge({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const inTable = useContext(InTableContext);
  const label = text(props.text);
  const t = tone(props.tone);
  const { color, dotSize, ...badgeBoxStyle } = genUiBadgeStyle(theme.colors, t, inTable);

  return (
    <View
      style={{
        alignSelf: "flex-start",
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        ...badgeBoxStyle,
      }}
    >
      <View style={{ width: dotSize, height: dotSize, borderRadius: dotSize / 2, backgroundColor: color }} />
      <RNText style={{ color, fontSize: 11.5, fontWeight: "500" }}>{label}</RNText>
    </View>
  );
}

export function Icon({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const rawName = text(props.name);
  const resolved = resolveIconName(rawName) ?? rawName;
  const t = tone(props.tone);
  return <PaseoIcon name={resolved} size={16} color={toneColor(theme, t)} />;
}

export function KeyValue({ props }: { props: Props }) {
  const { theme, compact, locale } = useUiRuntime();
  const typography = useRuntimeTypography();
  const isZh = locale === "zh-CN";
  const [containerWidth, setContainerWidth] = useState(0);
  const pairs = keyValuePairs(props.pairs);
  if (pairs === null) {
    return (
      <ErrorLine
        message={isZh ? "KeyValue 需要对象或 [[key, value]] 列表" : "KeyValue expects an object or [[key, value]] list"}
      />
    );
  }

  const paddingHorizontal = compact ? 10 : 12;
  const scaledRowFontSize = scaleGenUiFontSize(12.5, typography.uiScale);

  return (
    <View
      onLayout={(e) => {
        const w = e.nativeEvent?.layout?.width;
        if (typeof w === "number" && Number.isFinite(w) && w > 0 && Math.abs(w - containerWidth) >= 2) {
          setContainerWidth(w);
        }
      }}
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        overflow: "hidden",
      }}
    >
      {pairs.map(([k, v], idx) => {
        const nodeValue = isNode(v);
        const stacked =
          !nodeValue &&
          resolveKeyValueRowStacked({
            containerWidth,
            compact,
            key: k,
            valueText: text(v),
            fontSize: scaledRowFontSize,
            paddingHorizontal,
            gap: 12,
          });
        return (
          <View
            key={`${k}:${idx}`}
            style={{
              flexDirection: stacked ? "column" : "row",
              flexWrap: stacked ? "nowrap" : "wrap",
              justifyContent: stacked ? "flex-start" : "space-between",
              alignItems: stacked ? "stretch" : nodeValue ? "center" : "flex-start",
              columnGap: 12,
              rowGap: 3,
              paddingHorizontal,
              paddingVertical: compact ? 7 : 8,
              borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
            }}
          >
            <RNText
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: stacked ? 11.5 : 12.5,
                lineHeight: stacked ? 16 : 19,
                flexShrink: 0,
              }}
            >
              {k}
            </RNText>
            {nodeValue ? (
              <RenderNode node={v} instanceKey={`${v.key}:${idx}`} />
            ) : (
              <RNText
                selectable
                style={{
                  color: theme.colors.foreground,
                  fontSize: stacked ? 13 : 12.5,
                  lineHeight: 19,
                  flex: stacked ? undefined : 1,
                  minWidth: 0,
                  textAlign: stacked ? "left" : "right",
                }}
              >
                <InlineMarkdown text={text(v)} theme={theme} />
              </RNText>
            )}
          </View>
        );
      })}
    </View>
  );
}

export function LoadedImageView({
  src,
  alt,
  height = 200,
  zoomable = true,
}: {
  src: string;
  alt?: string | null;
  height?: number;
  /** Tapping opens the image full size; off where the image sits inside another tap target. */
  zoomable?: boolean;
}) {
  const { theme, loadImage, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const [state, setState] = useState<ImageUrl | null>(null);
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    if (!loadImage || !src) return;
    let live = true;
    void loadImage(src).then((res) => {
      if (live) setState(res);
    });
    return () => {
      live = false;
    };
  }, [loadImage, src]);

  if (!src) return <ErrorLine message={isZh ? "图片路径为空" : "Image src is empty"} />;
  if (state === null) {
    return (
      <View
        style={{
          height,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <RNText style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? "正在加载图片…" : "Loading image…"}
        </RNText>
      </View>
    );
  }
  if (!state.ok) {
    return (
      <View
        style={{
          borderRadius: 8,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          padding: 10,
        }}
      >
        <RNText style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {state.error} ({src})
        </RNText>
      </View>
    );
  }

  const picture = (frameHeight: number) => (
    <RNImage
      source={{ uri: state.url }}
      accessibilityLabel={alt ?? src}
      resizeMode="contain"
      style={{
        width: "100%",
        height: frameHeight,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      }}
    />
  );

  return (
    <View style={{ gap: 4 }}>
      {zoomable ? (
        <Pressable
          accessibilityRole="imagebutton"
          accessibilityLabel={isZh ? `全屏查看 ${alt ?? src}` : `View ${alt ?? src} full size`}
          onPress={() => setZoomed(true)}
        >
          {picture(height)}
        </Pressable>
      ) : (
        picture(height)
      )}
      {alt ? (
        <RNText style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>{alt}</RNText>
      ) : null}
      {zoomed ? (
        <ImageLightbox
          // Every bit of viewer state (size, zoom, pan, drag) belongs to one image: a new URL starts fresh.
          key={state.url}
          uri={state.url}
          width={state.width}
          height={state.height}
          title={alt ?? src}
          onClose={() => setZoomed(false)}
        />
      ) : null}
    </View>
  );
}

export function Image({ props }: { props: Props }) {
  const src = text(props.src);
  const alt = optionalText(props.alt);
  return <LoadedImageView src={src} alt={alt} height={220} />;
}

/** Wraps a pressable in the `<a>` Paseo uses for chat file links, so link-catching plugins still see it on web. */
function webFileLink(href: string, open: () => void, child: React.ReactElement): React.ReactElement {
  if (Platform.OS !== "web") return child;
  // Paseo renders chat file links as `<a style="display: contents">`. Plugins such as
  // wiki-viewer catch clicks on those and replay the click when they decline, so the
  // anchor's own handler is the fallback that opens a Paseo file tab.
  return React.createElement(
    "a",
    {
      href,
      style: { display: "contents" },
      onClick: (event: { preventDefault(): void }) => {
        event.preventDefault();
        open();
      },
    },
    child,
  );
}

/** Saves a base64 data URL through a Blob object URL (avoiding browser data-URL size caps); web only. */
function saveDataUrl(dataUrl: string, name: string): boolean {
  interface Anchor {
    href: string;
    download: string;
    rel: string;
    click(): void;
    remove(): void;
  }
  const env = globalThis as unknown as {
    document?: { createElement(tag: "a"): Anchor; body: { appendChild(node: Anchor): unknown } };
    atob?: (encoded: string) => string;
    Blob?: new (parts: readonly unknown[], options?: { type?: string }) => unknown;
    URL?: { createObjectURL?: (blob: unknown) => string; revokeObjectURL?: (url: string) => void };
  };
  const doc = env.document;
  if (!doc) return false;

  let href = dataUrl;
  let objectUrl: string | null = null;
  const match = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,([\s\S]*)$/.exec(dataUrl);
  if (match && typeof env.atob === "function" && typeof env.Blob === "function" && typeof env.URL?.createObjectURL === "function") {
    try {
      const binary = env.atob(match[2] ?? "");
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const blob = new env.Blob([bytes], { type: match[1] || "application/octet-stream" });
      objectUrl = env.URL.createObjectURL(blob);
      href = objectUrl;
    } catch {
      objectUrl = null;
      href = dataUrl;
    }
  }

  const anchor = doc.createElement("a");
  anchor.href = href;
  anchor.download = name;
  anchor.rel = "noopener";
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  if (objectUrl && typeof env.URL?.revokeObjectURL === "function") {
    const urlToRevoke = objectUrl;
    const revoke = env.URL.revokeObjectURL.bind(env.URL);
    setTimeout(() => revoke(urlToRevoke), 60_000);
  }
  return true;
}

function FileChip({ label, open }: { label: string; open: () => void }) {
  const { theme } = useUiRuntime();
  const onWeb = Platform.OS === "web";
  const chip = (
    <Pressable
      accessibilityRole="button"
      onPress={(event) => {
        // react-native-web stops click propagation in Pressable, so the anchor below never
        // sees the click: cancel its navigation here and open the file from here.
        if (onWeb) event.preventDefault();
        open();
      }}
      style={{
        alignSelf: "flex-start",
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
      }}
    >
      <PaseoIcon name="FileText" size={13} color={theme.colors.accent} />
      <RNText selectable style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12 }}>
        {label}
      </RNText>
    </Pressable>
  );
  return webFileLink(label, open, chip);
}

export function File({ props }: { props: Props }) {
  const { theme, openFile, agentId, locale } = useUiRuntime();
  const inTable = useContext(InTableContext);
  const typography = useRuntimeTypography();
  const toast = useToast();
  const fileInfo = useRpc(fileInfoRpc);
  const fileDownload = useRpc(fileDownloadRpc);
  const isZh = locale === "zh-CN";
  const filePath = text(props.path);
  const line = finiteNumber(props.line);
  const label = line !== null ? `${filePath}:${Math.round(line)}` : filePath;

  const [size, setSize] = useState<number | null>(null);
  const [resolvedPath, setResolvedPath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setSize(null);
    setResolvedPath(null);
    if (inTable || agentId === null || filePath.length === 0) return;
    let live = true;
    void fileInfo({ agentId, path: filePath }).then(
      (res) => {
        if (!live || !res.ok) return;
        setSize(res.size);
        setResolvedPath(res.resolvedPath ?? null);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [agentId, fileInfo, filePath, inTable]);

  const openTarget = resolvedPath ?? filePath;
  const openLabel = line !== null ? `${openTarget}:${Math.round(line)}` : openTarget;
  const open = () => {
    if (!openFile) return false;
    return openFile(openTarget, line ?? undefined);
  };

  // Tables keep the one-line chip; the card is too tall for a cell.
  if (inTable) return <FileChip label={label} open={() => void open()} />;

  const onWeb = Platform.OS === "web";
  const name = fileBaseName(filePath);
  const badge = fileBadge(filePath);
  const meta = [
    fileKindLabel(badge.kind, isZh),
    size !== null ? formatFileSize(size) : null,
    line !== null ? (isZh ? `第 ${Math.round(line)} 行` : `line ${Math.round(line)}`) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const canDirectDownload = onWeb && agentId !== null;
  const canOpenForDownload = !onWeb && openFile !== null;
  const showDownloadIcon = canDirectDownload || canOpenForDownload;

  const onAction = () => {
    if (canDirectDownload) {
      if (busy) return;
      setBusy(true);
      void fileDownload({ agentId, path: filePath })
        .then((res) => {
          if (!res.ok) throw new Error(res.error);
          if (!saveDataUrl(res.dataUrl, name)) {
            throw new Error(isZh ? "当前环境不支持下载" : "Download is not available here");
          }
        })
        .catch((error: unknown) => {
          toast.error(error instanceof Error ? error.message : String(error));
        })
        .finally(() => setBusy(false));
      return;
    }
    if (canOpenForDownload) {
      void Promise.resolve(open()).then((opened) => {
        if (opened) {
          toast.show(
            isZh ? "已打开文件，可点「下载」或右上角「…」保存" : "File opened — tap Download or … to save",
            { durationMs: 2800 },
          );
        }
      });
      return;
    }
    void copyText(filePath).then(
      () => toast.show(isZh ? "已复制路径" : "Path copied"),
      () => toast.error(isZh ? "无法复制路径" : "Could not copy the path"),
    );
  };

  const tileSize = 40;
  const body = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={isZh ? `打开 ${name}` : `Open ${name}`}
      onPress={(event) => {
        if (onWeb) event.preventDefault();
        void open();
      }}
      style={({ pressed }) => ({
        flex: 1,
        minWidth: 0,
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 14,
        paddingRight: 8,
        paddingVertical: 12,
        opacity: pressed && openFile ? 0.85 : 1,
      })}
    >
      <View
        style={{
          width: tileSize,
          height: tileSize,
          borderRadius: 9,
          backgroundColor: badge.color,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <RNText
          style={{
            color: "#FFFFFF",
            fontWeight: "700",
            fontSize: badge.glyph.length > 1 ? 11 : 18,
          }}
        >
          {badge.glyph}
        </RNText>
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <RNText
          numberOfLines={1}
          style={{
            color: theme.colors.foreground,
            fontSize: scaleGenUiFontSize(15, typography.uiScale),
            fontWeight: "600",
          }}
        >
          {name}
        </RNText>
        <RNText
          numberOfLines={1}
          style={{ color: theme.colors.foregroundMuted, fontSize: scaleGenUiFontSize(12, typography.uiScale) }}
        >
          {meta}
        </RNText>
      </View>
    </Pressable>
  );

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        borderRadius: 14,
        backgroundColor: theme.colors.surface2,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
      }}
    >
      {webFileLink(openLabel, () => void open(), body)}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          showDownloadIcon ? (isZh ? `下载 ${name}` : `Download ${name}`) : isZh ? "复制路径" : "Copy path"
        }
        hitSlop={8}
        disabled={busy}
        onPress={onAction}
        style={({ pressed }) => ({
          paddingHorizontal: 14,
          paddingVertical: 12,
          opacity: busy ? 0.4 : pressed ? 0.6 : 1,
        })}
      >
        <PaseoIcon
          name={showDownloadIcon ? "Download" : "Copy"}
          size={18}
          color={theme.colors.foregroundMuted}
        />
      </Pressable>
    </View>
  );
}

const ENTITY_KIND_ZH: Readonly<Record<EntityKind, string>> = {
  product: "产品",
  place: "地点",
  person: "人物",
  org: "组织",
  link: "链接",
  other: "其他",
};

export function Entity({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const [open, setOpen] = useState(false);
  const name = text(props.name);
  const kind = entityKind(props.kind);
  const note = optionalText(props.note);
  const url = optionalText(props.url);
  const imgRef = imageRef(text(props.image));
  const rawPairs = keyValuePairs(props.facts) ?? [];
  const previewFacts = inlineFacts(rawPairs, 4);

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        padding: 12,
        gap: 8,
      }}
    >
      {imgRef.kind === "load" ? <LoadedImageView src={imgRef.src} alt={name} height={140} /> : null}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <RNText selectable style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>
          {name}
        </RNText>
        <RNText
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 11,
            textTransform: isZh ? "none" : "uppercase",
          }}
        >
          {isZh ? ENTITY_KIND_ZH[kind] : kind}
        </RNText>
      </View>
      {note ? <RNText style={{ color: theme.colors.foregroundMuted, fontSize: 12.5 }}>{note}</RNText> : null}
      {previewFacts.length > 0 ? (
        <View style={{ gap: 4 }}>
          {previewFacts.map((fact, idx) => (
            <View key={idx} style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <RNText style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{fact.label}</RNText>
              <RNText selectable style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>
                {fact.value}
              </RNText>
            </View>
          ))}
          {rawPairs.length > 4 ? (
            <Pressable onPress={() => setOpen(true)}>
              <RNText style={{ color: theme.colors.accent, fontSize: 12 }}>
                {isZh ? `查看全部 ${rawPairs.length} 项详情` : `View all ${rawPairs.length} facts`}
              </RNText>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {url && /^https?:\/\//i.test(url) ? (
        <ExternalLink href={url}>
          <RNText style={{ color: theme.colors.accent, fontSize: 12 }}>{url}</RNText>
        </ExternalLink>
      ) : null}
      {open ? (
        <Modal title={name} open={open} onOpenChange={setOpen}>
          <Modal.Content>
            <View style={{ gap: 8 }}>
              {rawPairs.map(([label, val], idx) => (
                <View key={idx} style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                  <RNText style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{label}</RNText>
                  <RNText selectable style={{ color: theme.colors.foreground, fontSize: 13 }}>
                    {text(val)}
                  </RNText>
                </View>
              ))}
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

export function Sources({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const links = sourceLinks(list(props.links));

  return (
    <View style={{ gap: 6 }}>
      {links.map((item, idx) =>
        item.ok ? (
          <View
            key={`${item.href}:${idx}`}
            style={{
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              paddingHorizontal: 10,
              paddingVertical: 8,
              gap: 2,
            }}
          >
            <ExternalLink href={item.href}>
              <RNText style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "500" }}>
                [{item.number}] {item.title}
              </RNText>
            </ExternalLink>
            <RNText style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{item.domain}</RNText>
            {item.note ? (
              <RNText style={{ color: theme.colors.foreground, fontSize: 12 }}>{item.note}</RNText>
            ) : null}
          </View>
        ) : (
          <ErrorLine key={idx} message={item.error} />
        ),
      )}
    </View>
  );
}

export function List({ props }: { props: Props }) {
  const { theme, run } = useUiRuntime();
  const rows = parseListRows(props.items);
  const feedback = useItemFeedback(`list:${propsKey(props.items)}`, {
    comments: props.comments === true,
    editable: props.editable === true,
  });

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        overflow: "hidden",
      }}
    >
      {rows.map((item, idx) => {
        const iconName = item.icon ? resolveIconName(item.icon) ?? item.icon : null;
        const t = item.tone ?? "neutral";
        const original = { title: item.title, detail: item.detail ?? "" };
        const shown = feedback.fields(idx, original);
        const controls = feedback.controls(idx, `"${item.title}"`, original);
        const rowContent = (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              paddingHorizontal: 12,
              paddingVertical: 9,
              borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
              {iconName ? (
                <PaseoIcon name={iconName} size={15} color={toneColor(theme, t)} />
              ) : null}
              <View style={{ flex: 1, gap: 2 }}>
                <RNText style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
                  {shown.title}
                </RNText>
                {shown.detail ? (
                  <RNText style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    <InlineMarkdown text={shown.detail} theme={theme} />
                  </RNText>
                ) : null}
              </View>
            </View>
            {item.value !== null ? (
              isNode(item.value) ? (
                <RenderNode node={item.value} instanceKey={`${item.value.key}:${idx}`} />
              ) : (
                <RNText style={{ color: toneColor(theme, t), fontSize: 12.5, fontWeight: "500" }}>
                  {text(item.value)}
                </RNText>
              )
            ) : null}
          </View>
        );
        return (
          <View key={idx}>
            {item.actions.length > 0 ? (
              <Pressable accessibilityRole="button" onPress={() => void run(item.actions)}>
                {rowContent}
              </Pressable>
            ) : (
              rowContent
            )}
            {controls ? <View style={{ paddingHorizontal: 12, paddingBottom: 9 }}>{controls}</View> : null}
          </View>
        );
      })}
    </View>
  );
}
