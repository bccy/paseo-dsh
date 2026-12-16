import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, usePaseo, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, copyText, useToast } from "@getpaseo/plugin/client/ui";
import React, { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, Pressable, StyleSheet, Text, View } from "react-native";
import { useAppActive } from "../app-active";
import { TextShimmer } from "../text-shimmer";
import {
  collectLoads,
  compile,
  evaluate,
  initialState,
  type LoadedData,
  type Program,
} from "../../shared/genui/core";
import type { Action, Diagnostic, Value } from "../../shared/genui/core/types";
import { answerThenDeliver, DISMISSED_ANSWER } from "../../shared/genui/logic/answer";
import { composeReply } from "../../shared/genui/logic/reply";
import type { GenUiBlockData, GenUiTextData } from "../../shared/genui/rpc";
import type { GenUiLanguage, GenUiMessagePhase } from "../../shared/genui/segment";
import { useAudioLoader, useImageLoader, useLoadedData, useTextLoader, type FileScope } from "./loaders";
import { RenderNodes } from "./render";
import { clearQueue, queueOf, setQueued as setQueuedFor, useReplyQueue } from "./reply-queue";
import { UiRuntimeContext, type UiRuntime } from "./runtime";
import {
  GENUI_CARD_RADIUS,
  GENUI_CODE_FONT_SIZE,
  GENUI_CODE_LINE_HEIGHT,
  GENUI_FADE_IN_DURATION_MS,
  GENUI_INNER_RADIUS,
  genUiBlockWrapperStyle,
  genUiBuildStatusLabel,
  genUiBuildStatusRowStyle,
  genUiBuildStatusTextStyle,
  genUiCardSurfaceColor,
  latchGenUiFadeInWrapper,
  shouldAnimateGenUiFadeIn,
  shouldCompileGenUiBlock,
} from "./theme";
import { canRenderWebIframe, mountSandboxedAppIframe, openWorkspaceFile, readStorage, writeStorage } from "./web";

function readStoredValues(storageKey: string): Record<string, Value> {
  const raw = readStorage(storageKey);
  if (raw === null) return {};
  try {
    const saved: unknown = JSON.parse(raw);
    if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved as Record<string, Value>));
  } catch {
    return {};
  }
}

/**
 * Single-line shimmer row shown while a ```` ```ui ```` or ```` ```app ```` fence
 * is still streaming open. Styled identically to DSH's thinking / tool status rows
 * (`24px` line box, `13px` muted text, subtle icon, battery-friendly `useAppActive`
 * gated sweep) with zero per-chunk compilation overhead.
 */
export function GenUiBuildingRow({
  language,
  theme,
}: {
  language: GenUiLanguage;
  theme: PluginTheme;
}) {
  const appActive = useAppActive(true);
  const label = genUiBuildStatusLabel(language);
  const iconName = language === "app" ? "AppWindow" : "LayoutGrid";

  return (
    <View style={{ paddingVertical: 0 }}>
      <TextShimmer
        active={appActive}
        contentStyle={genUiBuildStatusRowStyle()}
        highlightColor={theme.colors.foreground}
        surfaceColor={theme.colors.surface0}
      >
        {(color) => (
          <>
            <Icon name={iconName} size={14} color={color ?? theme.colors.foregroundMuted} />
            <Text numberOfLines={1} style={genUiBuildStatusTextStyle(theme.colors, color)}>
              {label}
            </Text>
          </>
        )}
      </TextShimmer>
    </View>
  );
}

interface FadeInAnimationHandle {
  start?: (callback?: () => void) => void;
  stop?: () => void;
}

function canUseNativeFadeIn(): boolean {
  const animated = Animated as unknown as {
    Value?: unknown;
    timing?: unknown;
    View?: unknown;
  } | undefined;
  return (
    typeof animated?.Value === "function" &&
    typeof animated?.timing === "function" &&
    animated?.View !== undefined
  );
}

function resolveFadeInEasing(): ((value: number) => number) | undefined {
  const easing = Easing as unknown as {
    out?: (fn: (value: number) => number) => (value: number) => number;
    cubic?: (value: number) => number;
  } | undefined;
  if (typeof easing?.out === "function" && typeof easing?.cubic === "function") {
    return easing.out(easing.cubic);
  }
  return undefined;
}

/**
 * Plays a single native-driver opacity fade-in (`0 -> 1`, ~280ms ease-out) when a
 * live streaming GenUI block transitions to its closed compiled view. Historic
 * complete blocks render statically without mounting an animation driver.
 *
 * Tree identity is latched via `wrapRef` so a `streaming -> complete` phase flip
 * never swaps `<Animated.View>` back to a Fragment (which would unmount/remount
 * `<LiveUi>` or iframes) and never stops the in-flight fade animation early.
 * Falls back cleanly to plain `{children}` under minimal RN test stubs.
 */
export function GenUiFadeIn({
  animate,
  children,
}: {
  animate: boolean;
  children: ReactNode;
}) {
  const nativeSupported = canUseNativeFadeIn();
  const wrapRef = useRef<boolean>(false);
  wrapRef.current = latchGenUiFadeInWrapper(wrapRef.current, animate, nativeSupported);

  const opacityRef = useRef<Animated.Value | null>(null);
  const playedRef = useRef(false);
  const activeAnimRef = useRef<FadeInAnimationHandle | null>(null);

  if (wrapRef.current && opacityRef.current === null) {
    opacityRef.current = new Animated.Value(0);
  }

  useEffect(() => {
    if (!animate || !nativeSupported || playedRef.current || opacityRef.current === null) return;
    playedRef.current = true;
    const easing = resolveFadeInEasing();
    const animation = Animated.timing(opacityRef.current, {
      toValue: 1,
      duration: GENUI_FADE_IN_DURATION_MS,
      ...(easing ? { easing } : {}),
      useNativeDriver: true,
    }) as FadeInAnimationHandle;
    activeAnimRef.current = animation;
    animation.start?.(() => {
      if (activeAnimRef.current === animation) activeAnimRef.current = null;
    });
  }, [animate, nativeSupported]);

  useEffect(() => {
    return () => {
      activeAnimRef.current?.stop?.();
      activeAnimRef.current = null;
    };
  }, []);

  if (!wrapRef.current || opacityRef.current === null) {
    return <>{children}</>;
  }

  return <Animated.View style={{ opacity: opacityRef.current }}>{children}</Animated.View>;
}

export function LiveUi({
  program,
  compileDiagnostics,
  source,
  stateKey,
  data,
  send,
  openFile,
  loadImage,
  readText,
  loadAudio,
  playAudio,
  superseded = false,
  agentId,
  blockKey,
  theme,
  compact,
  platform,
  footerLabel,
}: {
  program: Program;
  compileDiagnostics: readonly Diagnostic[];
  source: string;
  stateKey: string;
  data?: ReadonlyMap<string, LoadedData>;
  send(text: string): Promise<void>;
  openFile: UiRuntime["openFile"];
  loadImage: UiRuntime["loadImage"];
  readText: UiRuntime["readText"];
  loadAudio: UiRuntime["loadAudio"];
  playAudio: UiRuntime["playAudio"];
  superseded?: boolean;
  agentId: string | null;
  blockKey: string | null;
  theme: PluginTheme;
  compact: boolean;
  platform: "ios" | "android" | "web";
  footerLabel?: string;
}) {
  const toast = useToast();
  const initial = useMemo(() => initialState(program, data), [program, data]);
  const [changed, setChanged] = useState(() => readStoredValues(stateKey));
  const state = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(initial).map(([name, value]) => [
          name,
          Object.hasOwn(changed, name) ? changed[name]! : value,
        ]),
      ),
    [initial, changed],
  );

  useEffect(() => {
    if (Object.keys(changed).length === 0) return;
    writeStorage(stateKey, JSON.stringify(changed));
  }, [stateKey, changed]);

  const answerKey = `${stateKey}:answer`;
  const [answer, setAnswer] = useState<string | null>(() => readStorage(answerKey) || null);

  const storeAnswer = useCallback(
    (next: string | null) => {
      setAnswer(next);
      writeStorage(answerKey, next ?? "");
    },
    [answerKey],
  );

  const setValue = useCallback(
    (name: string, value: Value) => {
      if (Object.hasOwn(initial, name)) {
        setChanged((prev) => ({ ...prev, [name]: value }));
      }
    },
    [initial],
  );

  // The gallery has no agent; its UIs share one local queue.
  const queueAgent = agentId ?? "local";
  const queue = useReplyQueue(queueAgent);
  const queuePrefix = blockKey ?? stateKey;
  const setQueued = useCallback(
    (id: string, text: string | null) => setQueuedFor(queueAgent, `${queuePrefix}:${id}`, text),
    [queueAgent, queuePrefix],
  );

  const runAction = useCallback(
    async (action: Action) => {
      switch (action.type) {
        case "set":
          setValue(action.name, action.value);
          return;
        case "queue": {
          const id = `queue:${action.text}`;
          const queued = queueOf(queueAgent).some((item) => item.id === `${queuePrefix}:${id}`);
          setQueued(id, queued ? null : action.text);
          return;
        }
        case "send":
          await answerThenDeliver(answer, action.text, storeAnswer, () =>
            send(composeReply(queueOf(queueAgent).map((item) => item.text), action.text)),
          );
          clearQueue(queueAgent);
          return;
        case "openUrl":
          await openExternalUrl(action.url);
          return;
        case "copy":
          await copyText(action.text);
          toast.show("Copied", { variant: "success" });
          return;
      }
    },
    [answer, storeAnswer, queueAgent, queuePrefix, send, setQueued, setValue, toast],
  );

  const runtime = useMemo<UiRuntime>(
    () => ({
      setValue,
      openFile,
      loadImage,
      readText,
      loadAudio,
      playAudio,
      answer,
      dismiss: () => storeAnswer(DISMISSED_ANSWER),
      queue,
      setQueued,
      queued: (id) => queue.find((item) => item.id === `${queuePrefix}:${id}`)?.text ?? null,
      superseded,
      agentId,
      blockKey,
      theme,
      compact,
      platform,
      async run(actions) {
        try {
          for (const action of actions) await runAction(action);
        } catch (cause) {
          toast.error(cause instanceof Error ? cause.message : String(cause));
        }
      },
    }),
    [
      setValue,
      openFile,
      loadImage,
      readText,
      loadAudio,
      playAudio,
      answer,
      storeAnswer,
      queue,
      queuePrefix,
      setQueued,
      superseded,
      agentId,
      blockKey,
      theme,
      compact,
      platform,
      runAction,
      toast,
    ],
  );

  const { roots, diagnostics } = useMemo(
    () => evaluate(program, state, data),
    [program, state, data],
  );
  const allDiagnostics = useMemo(
    () => [...compileDiagnostics, ...diagnostics],
    [compileDiagnostics, diagnostics],
  );
  const files = useMemo(() => collectLoads(program), [program]);

  return (
    <UiRuntimeContext.Provider value={runtime}>
      <View style={genUiBlockWrapperStyle()}>
        <View style={{ gap: compact ? 8 : 10 }}>
          <RenderNodes nodes={roots} isolate />
        </View>
        <SourceFooter
          source={source}
          diagnostics={allDiagnostics}
          fileCount={files.length}
          theme={theme}
          label={footerLabel}
        />
      </View>
    </UiRuntimeContext.Provider>
  );
}

function SourceFooter({
  source,
  diagnostics,
  fileCount,
  theme,
  label,
}: {
  source: string;
  diagnostics: readonly Diagnostic[];
  fileCount: number;
  theme: PluginTheme;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const toast = useToast();

  return (
    <View style={{ gap: 4 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        {label ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
            {label}
          </Text>
        ) : (
          <View />
        )}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          {diagnostics.length > 0 ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
              {diagnostics.length} warning{diagnostics.length === 1 ? "" : "s"}
            </Text>
          ) : null}
          <Pressable
            onPress={() => setOpen((o) => !o)}
            style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
          >
            <Icon name="Code" size={11} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {open ? "Hide source" : "Source"}
              {fileCount > 0 ? ` (${fileCount} file${fileCount === 1 ? "" : "s"})` : ""}
            </Text>
          </Pressable>
        </View>
      </View>
      {open ? (
        <View
          style={{
            borderRadius: GENUI_INNER_RADIUS,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            padding: 10,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Spec source</Text>
            <Pressable
              onPress={() => {
                void copyText(source).then(
                  () => toast.show("Source copied", { variant: "success" }),
                  () => toast.error("Could not copy"),
                );
              }}
            >
              <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
          <Text
            selectable
            style={{
              color: theme.colors.foreground,
              fontFamily: "monospace",
              fontSize: GENUI_CODE_FONT_SIZE,
              lineHeight: GENUI_CODE_LINE_HEIGHT,
            }}
          >
            {source}
          </Text>
          {diagnostics.length > 0 ? (
            <View style={{ gap: 2 }}>
              {diagnostics.map((d, i) => (
                <Text
                  key={i}
                  style={{
                    color:
                      d.severity === "error"
                        ? theme.colors.statusDanger
                        : theme.colors.statusWarning,
                    fontFamily: "monospace",
                    fontSize: 11,
                  }}
                >
                  {d.line}:{d.column} {d.severity}: {d.message}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function AppBlockView({
  html,
  complete,
  phase = "complete",
  theme,
}: {
  html: string;
  complete: boolean;
  phase?: GenUiMessagePhase;
  theme: PluginTheme;
}) {
  const containerRef = useRef<View | null>(null);
  const wasIncompleteRef = useRef(!complete);
  if (!complete) wasIncompleteRef.current = true;
  const [height, setHeight] = useState(180);
  const [error, setError] = useState<string | null>(null);
  const webSupported = canRenderWebIframe();

  useEffect(() => {
    if (!complete || !webSupported || !containerRef.current) return;
    setError(null);
    return mountSandboxedAppIframe(containerRef.current, {
      html,
      theme,
      height,
      onHeight: setHeight,
      onError: setError,
    });
  }, [complete, html, theme, webSupported]);

  if (!complete) {
    return <GenUiBuildingRow language="app" theme={theme} />;
  }

  const animateFadeIn = shouldAnimateGenUiFadeIn({
    wasIncomplete: wasIncompleteRef.current,
    complete,
    phase,
  });

  return (
    <GenUiFadeIn animate={animateFadeIn}>
      <View style={genUiBlockWrapperStyle()}>
        <View
          style={{
            borderRadius: GENUI_CARD_RADIUS,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: genUiCardSurfaceColor(theme.colors, 0),
            padding: 12,
            gap: 6,
          }}
        >
          {webSupported ? (
            <View ref={containerRef} style={{ width: "100%", minHeight: height }} />
          ) : (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Interactive HTML app (open on desktop or web to run):
              </Text>
              <Text
                selectable
                style={{
                  color: theme.colors.foreground,
                  fontFamily: "monospace",
                  fontSize: GENUI_CODE_FONT_SIZE,
                  lineHeight: GENUI_CODE_LINE_HEIGHT,
                }}
              >
                {html}
              </Text>
            </View>
          )}
          {error ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>
          ) : null}
        </View>
        <SourceFooter source={html} diagnostics={[]} fileCount={0} theme={theme} />
      </View>
    </GenUiFadeIn>
  );
}

export function SpecBlockView({
  code,
  complete,
  phase = "complete",
  stateKey,
  scope,
  send,
  openFile,
  playAudio,
  theme,
  compact,
  platform,
  footerLabel,
}: {
  code: string;
  complete: boolean;
  phase?: GenUiMessagePhase;
  stateKey: string;
  scope: FileScope;
  send(text: string): Promise<void>;
  openFile: UiRuntime["openFile"];
  playAudio: UiRuntime["playAudio"];
  theme: PluginTheme;
  compact: boolean;
  platform: "ios" | "android" | "web";
  footerLabel?: string;
}) {
  const wasIncompleteRef = useRef(!complete);
  if (!complete) wasIncompleteRef.current = true;

  // Strict single-shot compile gate: NEVER invoke `compileStreaming` per chunk
  // while the fence is still open. Compile once after the fence closes.
  const compiled = useMemo(
    () => (shouldCompileGenUiBlock(complete) ? compile(code) : null),
    [complete, code],
  );

  const data = useLoadedData(scope, compiled?.program ?? null);
  const loadImage = useImageLoader(scope);
  const readText = useTextLoader(scope);
  const loadAudio = useAudioLoader(scope);

  if (!complete || compiled === null) {
    return <GenUiBuildingRow language="ui" theme={theme} />;
  }

  const animateFadeIn = shouldAnimateGenUiFadeIn({
    wasIncomplete: wasIncompleteRef.current,
    complete,
    phase,
  });

  if (compiled.program === null) {
    return (
      <GenUiFadeIn animate={animateFadeIn}>
        <View
          style={{
            ...genUiBlockWrapperStyle(),
            borderRadius: GENUI_CARD_RADIUS,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.statusDanger,
            backgroundColor: genUiCardSurfaceColor(theme.colors, 0),
            padding: 12,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
            This UI couldn&apos;t be rendered
          </Text>
          {compiled.diagnostics.map((d, idx) => (
            <Text
              key={idx}
              style={{
                color: theme.colors.foregroundMuted,
                fontFamily: "monospace",
                fontSize: GENUI_CODE_FONT_SIZE,
                lineHeight: GENUI_CODE_LINE_HEIGHT,
              }}
            >
              {d.line}:{d.column} {d.severity}: {d.message}
            </Text>
          ))}
          <SourceFooter source={code} diagnostics={compiled.diagnostics} fileCount={0} theme={theme} />
        </View>
      </GenUiFadeIn>
    );
  }

  const agentId = scope === "gallery" ? null : scope.agentId;
  return (
    <GenUiFadeIn animate={animateFadeIn}>
      <LiveUi
        program={compiled.program}
        compileDiagnostics={compiled.diagnostics}
        source={code}
        stateKey={stateKey}
        data={data}
        send={send}
        openFile={openFile}
        loadImage={loadImage}
        readText={readText}
        loadAudio={loadAudio}
        playAudio={playAudio}
        agentId={agentId}
        blockKey={scope === "gallery" ? null : stateKey}
        theme={theme}
        compact={compact}
        platform={platform}
        footerLabel={footerLabel}
      />
    </GenUiFadeIn>
  );
}

export function TimelineBlockItem({
  agentId,
  item,
  timestamp,
  theme,
  layout,
  playAudio,
}: PluginTimelineItemProps<GenUiBlockData> & {
  playAudio: UiRuntime["playAudio"];
}) {
  const paseo = usePaseo();
  const { language, code, complete, fenceIndex, messageId, phase } = item.data;
  const stateKey = `paseo.genui:${agentId}:${messageId ?? timestamp.getTime()}:${fenceIndex}`;

  const send = useCallback(
    async (text: string) => {
      await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
    },
    [paseo, agentId],
  );

  if (language === "app") {
    return <AppBlockView html={code} complete={complete} phase={phase} theme={theme} />;
  }

  return (
    <SpecBlockView
      code={code}
      complete={complete}
      phase={phase}
      stateKey={stateKey}
      scope={{ agentId }}
      send={send}
      openFile={layout.platform === "web" ? openWorkspaceFile : null}
      playAudio={playAudio}
      theme={theme}
      compact={layout.compact}
      platform={layout.platform}
    />
  );
}

/**
 * Compatibility renderer for historic `genui-text` items (such as `render_ui`
 * tool answers persisted in earlier conversations). New streamed prose segments
 * flow directly through `dsh-assistant-stream`.
 */
export function TimelineTextItem({ item }: PluginTimelineItemProps<GenUiTextData>) {
  return (
    <View testID="assistant-message">
      <Markdown>{item.data.text}</Markdown>
    </View>
  );
}
