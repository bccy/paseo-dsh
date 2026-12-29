import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useAgent, usePaseo, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, copyText, useToast } from "@getpaseo/plugin/client/ui";
import React, { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, PixelRatio, Platform, Pressable, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { useAppActive } from "../app-active";
import { useAgentTabVisible } from "../agent-visibility";
import {
  quantizeNativeScrollHeight,
  stepLinearHeight,
} from "../assistant-stream-blocks";
import {
  advanceFrameBudget,
  MAX_60HZ_FRAME_INTERVAL_MS,
  type FrameBudgetState,
} from "../stream-reveal";
import { TextShimmer } from "../text-shimmer";
import { useCurrentLocale } from "../use-locale";
import {
  collectLoads,
  compile,
  compileStreaming,
  evaluate,
  initialState,
  summarizeDisplayDiagnostics,
  type LoadedData,
  type Program,
} from "../../shared/genui/core";
import type { Action, Diagnostic, Value } from "../../shared/genui/core/types";
import { answerThenDeliver, DISMISSED_ANSWER } from "../../shared/genui/logic/answer";
import { appTitle } from "../../shared/genui/logic/app-title";
import { composeReply } from "../../shared/genui/logic/reply";
import type { GenUiBlockData, GenUiTextData } from "../../shared/genui/rpc";
import type { GenUiLanguage, GenUiMessagePhase } from "../../shared/genui/segment";
import { useAudioLoader, useImageLoader, useLoadedData, useTextLoader, type FileScope } from "./loaders";
import { RenderNodes } from "./render";
import {
  queueOf,
  removeQueuedSnapshot,
  runExclusiveQueueSend,
  setQueued as setQueuedFor,
  useReplyQueue,
  type QueuedReply,
} from "./reply-queue";
import { UiRuntimeContext, type UiRuntime } from "./runtime";
import { Text, TypographyProvider } from "./typography";
import {
  GENUI_CARD_RADIUS,
  GENUI_FADE_IN_DURATION_MS,
  GENUI_INNER_RADIUS,
  GENUI_STATUS_ROW_HEIGHT,
  GENUI_STREAM_COMPILE_THROTTLE_MS,
  genUiBlockWrapperStyle,
  genUiBuildStatusLabel,
  genUiBuildStatusRowStyle,
  genUiBuildStatusTextStyle,
  genUiCardSurfaceColor,
  hasRenderableGenUiContent,
  latchGenUiFadeInWrapper,
  resolveGenUiTypography,
  shouldAnimateGenUiFadeIn,
  shouldAnimateGenUiReveal,
  shouldCompileGenUiBlock,
  shouldStreamCompileGenUi,
} from "./theme";
import {
  canRenderWebIframe,
  mountSandboxedAppIframe,
  openWorkspaceFile,
  readStorage,
  writeStorage,
  type WorkspaceLayout,
} from "./web";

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
  agentId,
}: {
  language: GenUiLanguage;
  theme: PluginTheme;
  agentId?: string | null;
}) {
  const fgActive = useAppActive(true);
  const tabVisible = useAgentTabVisible(agentId ?? undefined, fgActive);
  const appActive = fgActive && tabVisible;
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

const ABSOLUTE_MEASURE_STYLE = {
  position: "absolute" as const,
  top: 0,
  left: 0,
  right: 0,
};

function roundGenUiPixel(pt: number): number {
  const ratio = PixelRatio as unknown as { roundToNearestPixel?: (value: number) => number } | undefined;
  if (typeof ratio?.roundToNearestPixel === "function") {
    return ratio.roundToNearestPixel(pt);
  }
  return Math.round(pt * 2) / 2;
}

function isNativePlatform(): boolean {
  const os = (Platform as unknown as { OS?: string } | undefined)?.OS;
  return os === "ios" || os === "android";
}

function canUseSmoothHeightRaf(): boolean {
  return typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function";
}

/**
 * 60Hz linear height reveal container for live GenUI cards, paired with a
 * one-shot native-driver opacity fade-in (`GenUiFadeIn`).
 *
 * - Historic/replayed blocks (`live === false` on initial mount) return plain
 *   `{children}` with zero clipping, zero measurement pass, and zero animation.
 * - Live streaming blocks unfold smoothly from `initialHeight` (`24pt`, matching
 *   `GenUiBuildingRow`) using `stepLinearHeight` + `quantizeNativeScrollHeight`
 *   at `<= 60Hz` so cards grow with the exact same linear upward-scroll cadence
 *   as prose instead of snapping full-screen in one frame.
 * - Once `complete === true` and height catches up to the measured natural size,
 *   the outer container releases its fixed height (`undefined`) while keeping
 *   the exact same two-`<View>` tree identity so interactive expansions
 *   (`Source`, `Details`, `Form`) never clip and `<LiveUi>` never remounts.
 */
export function GenUiSmoothReveal({
  live,
  complete,
  initialHeight = GENUI_STATUS_ROW_HEIGHT,
  agentId,
  children,
}: {
  live: boolean;
  complete: boolean;
  initialHeight?: number;
  agentId?: string | null;
  children: ReactNode;
}) {
  const canAnimate = canUseSmoothHeightRaf();
  const liveSessionRef = useRef<boolean>(live);
  if (live) liveSessionRef.current = true;
  const isLiveSession = liveSessionRef.current;

  const [released, setReleased] = useState<boolean>(() => !isLiveSession || !canAnimate);
  const [displayHeight, setDisplayHeight] = useState<number>(() => roundGenUiPixel(initialHeight));
  const revealWatch = isLiveSession && !released;
  const fgActive = useAppActive(revealWatch);
  const tabVisible = useAgentTabVisible(agentId ?? undefined, revealWatch && fgActive);
  const appActive = fgActive && tabVisible;

  const targetHeightRef = useRef<number>(0);
  const currentHeightRef = useRef<number>(initialHeight);
  const lastCommittedRef = useRef<number>(roundGenUiPixel(initialHeight));
  const velocityRef = useRef<number>(0);
  const budgetRef = useRef<FrameBudgetState | null>(null);
  const rafRef = useRef<number | null>(null);
  const completeRef = useRef<boolean>(complete);
  const releasedRef = useRef<boolean>(released);
  const appActiveRef = useRef<boolean>(appActive);

  completeRef.current = complete;
  releasedRef.current = released;
  appActiveRef.current = appActive;

  const stopRaf = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    velocityRef.current = 0;
    budgetRef.current = null;
  }, []);

  const scheduleTick = useCallback(() => {
    if (!isLiveSession || !canAnimate || releasedRef.current || !appActiveRef.current) return;
    if (rafRef.current !== null) return;
    const stepFrame = (timestampMs: number) => {
      rafRef.current = null;
      if (releasedRef.current || !appActiveRef.current) return;
      const target = targetHeightRef.current;
      if (target <= 0) return;

      const budgetStep = advanceFrameBudget(
        budgetRef.current,
        timestampMs,
        MAX_60HZ_FRAME_INTERVAL_MS,
      );
      if (budgetStep === null) {
        rafRef.current = requestAnimationFrame(stepFrame);
        return;
      }
      budgetRef.current = budgetStep.state;

      const next = stepLinearHeight(
        currentHeightRef.current,
        velocityRef.current,
        target,
        budgetStep.elapsedMs,
      );
      currentHeightRef.current = next.height;
      velocityRef.current = next.velocity;

      const quantized = quantizeNativeScrollHeight(
        next.height,
        lastCommittedRef.current,
        target,
        next.settled,
        isNativePlatform(),
        roundGenUiPixel,
      );
      if (quantized !== lastCommittedRef.current) {
        lastCommittedRef.current = quantized;
        setDisplayHeight(quantized);
      }

      if (next.settled) {
        budgetRef.current = null;
        if (completeRef.current) {
          releasedRef.current = true;
          setReleased(true);
        }
        return;
      }
      rafRef.current = requestAnimationFrame(stepFrame);
    };
    rafRef.current = requestAnimationFrame(stepFrame);
  }, [isLiveSession, canAnimate]);

  // Resume / pause cleanly with app foreground state and release when already settled on completion.
  useEffect(() => {
    if (!isLiveSession || !canAnimate || released) {
      stopRaf();
      return;
    }
    if (!appActive) {
      stopRaf();
      return;
    }
    const target = targetHeightRef.current;
    if (target > 0) {
      if (currentHeightRef.current >= target - 0.5) {
        currentHeightRef.current = target;
        velocityRef.current = 0;
        const snapped = roundGenUiPixel(target);
        if (snapped !== lastCommittedRef.current) {
          lastCommittedRef.current = snapped;
          setDisplayHeight(snapped);
        }
        if (complete) {
          releasedRef.current = true;
          setReleased(true);
        }
      } else {
        scheduleTick();
      }
    }
    return stopRaf;
  }, [isLiveSession, canAnimate, released, appActive, complete, scheduleTick, stopRaf]);

  const handleInnerLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const measured = event.nativeEvent.layout.height;
      if (!Number.isFinite(measured) || measured <= 0) return;
      targetHeightRef.current = measured;
      if (releasedRef.current) return;

      if (measured < currentHeightRef.current - 0.5) {
        currentHeightRef.current = measured;
        velocityRef.current = 0;
        const snapped = roundGenUiPixel(measured);
        lastCommittedRef.current = snapped;
        setDisplayHeight(snapped);
        if (completeRef.current) {
          stopRaf();
          releasedRef.current = true;
          setReleased(true);
        }
        return;
      }

      if (measured <= currentHeightRef.current + 0.5) {
        currentHeightRef.current = measured;
        velocityRef.current = 0;
        if (completeRef.current) {
          stopRaf();
          releasedRef.current = true;
          setReleased(true);
        }
        return;
      }

      scheduleTick();
    },
    [scheduleTick, stopRaf],
  );

  if (!isLiveSession) {
    return <>{children}</>;
  }

  return (
    <GenUiFadeIn animate={live}>
      <View style={released ? undefined : { height: displayHeight, overflow: "hidden" }}>
        <View style={released ? undefined : ABSOLUTE_MEASURE_STYLE} onLayout={handleInnerLayout}>
          {children}
        </View>
      </View>
    </GenUiFadeIn>
  );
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
  showFooter = true,
  ephemeral = false,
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
  showFooter?: boolean;
  ephemeral?: boolean;
}) {
  const locale = useCurrentLocale();
  const isZh = locale === "zh-CN";
  const toast = useToast();
  const initial = useMemo(() => initialState(program, data), [program, data]);
  const [changed, setChanged] = useState<Record<string, Value>>(() =>
    ephemeral ? {} : readStoredValues(stateKey),
  );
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
    if (ephemeral || Object.keys(changed).length === 0) return;
    writeStorage(stateKey, JSON.stringify(changed));
  }, [ephemeral, stateKey, changed]);

  const answerKey = `${stateKey}:answer`;
  const [answer, setAnswer] = useState<string | null>(() =>
    ephemeral ? null : readStorage(answerKey) || null,
  );

  const storeAnswer = useCallback(
    (next: string | null) => {
      setAnswer(next);
      if (!ephemeral) writeStorage(answerKey, next ?? "");
    },
    [answerKey, ephemeral],
  );

  const setValue = useCallback(
    (name: string, value: Value) => {
      if (Object.hasOwn(initial, name)) {
        setChanged((prev) => ({ ...prev, [name]: value }));
      }
    },
    [initial],
  );

  // Ephemeral gallery/playground previews keep a mount-private in-memory queue so
  // multiple console instances never collide, never touch WebStorage, and never leak keys.
  const queueAgent = agentId ?? "local";
  const externalQueue = useReplyQueue(ephemeral ? null : queueAgent);
  const [localQueue, setLocalQueue] = useState<readonly QueuedReply[]>([]);
  const localQueueRef = useRef<readonly QueuedReply[]>([]);
  const localSeqRef = useRef(1);
  const localSendingRef = useRef(false);
  const queue = ephemeral ? localQueue : externalQueue;
  const queuePrefix = blockKey ?? stateKey;

  const setQueued = useCallback(
    (id: string, text: string | null) => {
      const fullId = `${queuePrefix}:${id}`;
      if (!ephemeral) {
        setQueuedFor(queueAgent, fullId, text);
        return;
      }
      const current = localQueueRef.current;
      const index = current.findIndex((item) => item.id === fullId);
      const without = current.filter((item) => item.id !== fullId);
      let next: readonly QueuedReply[];
      if (text === null) {
        if (index === -1) return;
        next = without;
      } else {
        const copy = [...without];
        copy.splice(index === -1 ? copy.length : index, 0, {
          id: fullId,
          text,
          seq: localSeqRef.current++,
        });
        next = copy;
      }
      localQueueRef.current = next;
      setLocalQueue(next);
    },
    [ephemeral, queueAgent, queuePrefix],
  );

  const runAction = useCallback(
    async (action: Action) => {
      switch (action.type) {
        case "set":
          setValue(action.name, action.value);
          return;
        case "queue": {
          const id = `queue:${action.text}`;
          const current = ephemeral ? localQueueRef.current : queueOf(queueAgent);
          const queued = current.some((item) => item.id === `${queuePrefix}:${id}`);
          setQueued(id, queued ? null : action.text);
          return;
        }
        case "send":
          if (ephemeral) {
            if (localSendingRef.current) return;
            localSendingRef.current = true;
            try {
              const snapshot = localQueueRef.current;
              await answerThenDeliver(answer, action.text, storeAnswer, async () => {
                await send(composeReply(snapshot.map((item) => item.text), action.text));
                if (snapshot.length > 0) {
                  const sentSeqs = new Set(snapshot.map((item) => item.seq));
                  const remaining = localQueueRef.current.filter((item) => !sentSeqs.has(item.seq));
                  localQueueRef.current = remaining;
                  setLocalQueue(remaining);
                }
              });
            } finally {
              localSendingRef.current = false;
            }
            return;
          }
          await runExclusiveQueueSend(queueAgent, async () => {
            const snapshot = queueOf(queueAgent);
            await answerThenDeliver(answer, action.text, storeAnswer, async () => {
              await send(composeReply(snapshot.map((item) => item.text), action.text));
              removeQueuedSnapshot(queueAgent, snapshot);
            });
          });
          return;
        case "openUrl":
          await openExternalUrl(action.url);
          return;
        case "copy":
          await copyText(action.text);
          toast.show(isZh ? "已复制" : "Copied", { variant: "success" });
          return;
      }
    },
    [answer, ephemeral, storeAnswer, queueAgent, queuePrefix, send, setQueued, setValue, toast, isZh],
  );

  const typography = useMemo(() => resolveGenUiTypography(theme), [theme]);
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
      ephemeral,
      locale,
      agentId,
      blockKey,
      theme,
      typography,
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
      ephemeral,
      locale,
      agentId,
      blockKey,
      theme,
      typography,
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
    <TypographyProvider value={typography}>
      <UiRuntimeContext.Provider value={runtime}>
        <View style={{ ...genUiBlockWrapperStyle(), minWidth: 0, maxWidth: "100%" }}>
          <View style={{ gap: compact ? 6 : 10, minWidth: 0 }}>
            <RenderNodes nodes={roots} isolate />
          </View>
          {showFooter ? (
            <SourceFooter
              source={source}
              diagnostics={allDiagnostics}
              fileCount={files.length}
              theme={theme}
              label={footerLabel}
            />
          ) : null}
        </View>
      </UiRuntimeContext.Provider>
    </TypographyProvider>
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
  const locale = useCurrentLocale();
  const isZh = locale === "zh-CN";
  const [open, setOpen] = useState(false);
  const toast = useToast();
  const displayDiagnostics = useMemo(() => summarizeDisplayDiagnostics(diagnostics), [diagnostics]);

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
              {isZh
                ? `${diagnostics.length} 条警告`
                : `${diagnostics.length} warning${diagnostics.length === 1 ? "" : "s"}`}
            </Text>
          ) : null}
          <Pressable
            hitSlop={12}
            onPress={() => setOpen((o) => !o)}
            style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
          >
            <Icon name="Code" size={11} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {open ? (isZh ? "收起源码" : "Hide source") : (isZh ? "源码" : "Source")}
              {fileCount > 0
                ? isZh
                  ? `（${fileCount} 个文件）`
                  : ` (${fileCount} file${fileCount === 1 ? "" : "s"})`
                : ""}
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
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {isZh ? "组件源码" : "Spec source"}
            </Text>
            <Pressable
              hitSlop={12}
              onPress={() => {
                void copyText(source).then(
                  () => toast.show(isZh ? "已复制源码" : "Source copied", { variant: "success" }),
                  () => toast.error(isZh ? "复制失败" : "Could not copy"),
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
              fontSize: 12,
              lineHeight: 19,
            }}
          >
            {source}
          </Text>
          {diagnostics.length > 0 ? (
            <View style={{ gap: 2 }}>
              {displayDiagnostics.visible.map((d, i) => (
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
              {displayDiagnostics.collapsedUnexpected > 0 ? (
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: 11,
                  }}
                >
                  {isZh
                    ? `可能存在引号未配对，已折叠其余 ${displayDiagnostics.collapsedUnexpected} 条同类报错`
                    : `Likely unmatched quote — ${displayDiagnostics.collapsedUnexpected} more unexpected-character errors collapsed`}
                </Text>
              ) : null}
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
  agentId,
}: {
  html: string;
  complete: boolean;
  phase?: GenUiMessagePhase;
  theme: PluginTheme;
  agentId?: string | null;
}) {
  const locale = useCurrentLocale();
  const isZh = locale === "zh-CN";
  const typography = useMemo(() => resolveGenUiTypography(theme), [theme]);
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
    if (phase !== "complete") {
      return <GenUiBuildingRow language="app" theme={theme} agentId={agentId} />;
    }
    return (
      <TypographyProvider value={typography}>
        <View style={genUiBlockWrapperStyle()}>
          <View
            style={{
              borderRadius: GENUI_CARD_RADIUS,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: genUiCardSurfaceColor(theme.colors, 0),
              padding: 10,
              gap: 6,
            }}
          >
            <Text style={{ color: theme.colors.statusWarning, fontSize: 12.5, fontWeight: "600" }}>
              {isZh ? "HTML 应用代码块未闭合，无法运行" : "Incomplete HTML app block (unclosed fence)"}
            </Text>
            <Text
              selectable
              style={{
                color: theme.colors.foregroundMuted,
                fontFamily: "monospace",
                fontSize: 12,
                lineHeight: 19,
              }}
            >
              {html}
            </Text>
          </View>
          <SourceFooter source={html} diagnostics={[]} fileCount={0} theme={theme} />
        </View>
      </TypographyProvider>
    );
  }

  const animateReveal = shouldAnimateGenUiFadeIn({
    wasIncomplete: wasIncompleteRef.current,
    complete,
    phase,
  });

  return (
    <TypographyProvider value={typography}>
      <GenUiSmoothReveal live={animateReveal} complete={complete} agentId={agentId}>
        <View style={genUiBlockWrapperStyle()}>
          <View
            style={{
              borderRadius: GENUI_CARD_RADIUS,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: genUiCardSurfaceColor(theme.colors, 0),
              padding: 10,
              gap: 6,
            }}
          >
            {webSupported ? (
              <View ref={containerRef} style={{ width: "100%", minHeight: height }} />
            ) : (
              <View style={{ gap: 4 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                  {appTitle(html)}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {isZh ? "请在桌面端或网页端打开运行此交互式应用。" : "Open on desktop to run this app."}
                </Text>
              </View>
            )}
            {error ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>
            ) : null}
          </View>
          <SourceFooter source={html} diagnostics={[]} fileCount={0} theme={theme} />
        </View>
      </GenUiSmoothReveal>
    </TypographyProvider>
  );
}

interface CompiledSpec {
  readonly program: Program | null;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Throttled progressive compiler for open ```` ```ui ```` fences (~5Hz via
 * `GENUI_STREAM_COMPILE_THROTTLE_MS`, gated by `useAppActive`). Keeps the last
 * valid renderable program across partial-line gaps so the card grows smoothly
 * without ever flickering back to `GenUiBuildingRow`.
 */
function useThrottledStreamingCompile(
  code: string,
  complete: boolean,
  phase: GenUiMessagePhase,
  agentId?: string | null,
): CompiledSpec | null {
  const streamingActive = phase !== "complete" && shouldStreamCompileGenUi(complete, code);
  const fgActive = useAppActive(streamingActive);
  const tabVisible = useAgentTabVisible(agentId ?? undefined, streamingActive && fgActive);
  const appActive = fgActive && tabVisible;
  const [streamCompiled, setStreamCompiled] = useState<CompiledSpec | null>(null);
  const lastCompileAtRef = useRef<number>(0);
  const lastCodeRef = useRef<string>("");
  const latestCodeRef = useRef<string>(code);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  latestCodeRef.current = code;

  useEffect(() => {
    const clearPending = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (!streamingActive || !appActive) {
      clearPending();
      return;
    }

    const runCompile = () => {
      timerRef.current = null;
      const snapshot = latestCodeRef.current;
      if (snapshot === lastCodeRef.current) return;
      lastCodeRef.current = snapshot;
      lastCompileAtRef.current = Date.now();
      const result = compileStreaming(snapshot);
      if (result.program !== null && hasRenderableGenUiContent(result.program)) {
        setStreamCompiled({ program: result.program, diagnostics: [] });
      }
    };

    const elapsed = Date.now() - lastCompileAtRef.current;
    if (lastCompileAtRef.current === 0 || elapsed >= GENUI_STREAM_COMPILE_THROTTLE_MS) {
      clearPending();
      runCompile();
    } else if (timerRef.current === null) {
      timerRef.current = setTimeout(runCompile, GENUI_STREAM_COMPILE_THROTTLE_MS - elapsed);
    }

    return clearPending;
  }, [code, streamingActive, appActive]);

  const truncatedPreview = useMemo<CompiledSpec | null>(() => {
    if (complete || phase !== "complete") return null;
    if (!shouldStreamCompileGenUi(false, code)) return null;
    const result = compileStreaming(code);
    if (result.program !== null && hasRenderableGenUiContent(result.program)) {
      return { program: result.program, diagnostics: result.diagnostics };
    }
    return null;
  }, [code, complete, phase]);

  if (complete) return null;
  if (phase === "complete") return truncatedPreview ?? streamCompiled;
  return streamCompiled;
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
  ephemeral = false,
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
  ephemeral?: boolean;
}) {
  const locale = useCurrentLocale();
  const isZh = locale === "zh-CN";
  const wasIncompleteRef = useRef(!complete);
  if (!complete) wasIncompleteRef.current = true;

  const agentId = scope === "gallery" ? null : scope.agentId;
  const truncated = !complete && phase === "complete";
  // Authoritative full compile once the fence closes; throttled (~200ms)
  // progressive `compileStreaming` while open so cards unfold smoothly.
  const finalCompiled = useMemo(
    () => (shouldCompileGenUiBlock(complete) ? compile(code) : null),
    [complete, code],
  );
  const streamingCompiled = useThrottledStreamingCompile(code, complete, phase, agentId);
  const activeCompiled = complete ? finalCompiled : streamingCompiled;

  const data = useLoadedData(scope, activeCompiled?.program ?? null, stateKey);
  const loadImage = useImageLoader(scope);
  const readText = useTextLoader(scope, stateKey);
  const loadAudio = useAudioLoader(scope);

  if (activeCompiled === null) {
    if (!truncated) {
      return <GenUiBuildingRow language="ui" theme={theme} agentId={agentId} />;
    }
    return (
      <View
        style={{
          ...genUiBlockWrapperStyle(),
          borderRadius: GENUI_CARD_RADIUS,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          backgroundColor: genUiCardSurfaceColor(theme.colors, 0),
          padding: 10,
          gap: 6,
        }}
      >
        <Text style={{ color: theme.colors.statusWarning, fontSize: 12.5, fontWeight: "600" }}>
          {isZh ? "GenUI 代码块未闭合，无法完整渲染" : "Incomplete GenUI block (unclosed fence)"}
        </Text>
        <SourceFooter source={code} diagnostics={[]} fileCount={0} theme={theme} />
      </View>
    );
  }

  const animateReveal =
    !truncated &&
    shouldAnimateGenUiReveal({
      wasIncomplete: wasIncompleteRef.current,
      complete,
      phase,
    });

  if (activeCompiled.program === null) {
    const displayDiagnostics = summarizeDisplayDiagnostics(activeCompiled.diagnostics);
    return (
      <GenUiSmoothReveal live={animateReveal} complete={complete} agentId={agentId}>
        <View
          style={{
            ...genUiBlockWrapperStyle(),
            borderRadius: GENUI_CARD_RADIUS,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.statusDanger,
            backgroundColor: genUiCardSurfaceColor(theme.colors, 0),
            padding: 10,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "600" }}>
            {isZh ? "该界面卡片无法渲染" : "This UI couldn't be rendered"}
          </Text>
          {displayDiagnostics.visible.map((d, idx) => (
            <Text
              key={idx}
              style={{
                color: theme.colors.foregroundMuted,
                fontFamily: "monospace",
                fontSize: 12,
                lineHeight: 19,
              }}
            >
              {d.line}:{d.column} {d.severity}: {d.message}
            </Text>
          ))}
          {displayDiagnostics.collapsedUnexpected > 0 ? (
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: 12,
                lineHeight: 19,
              }}
            >
              {isZh
                ? `可能存在引号未配对，已折叠其余 ${displayDiagnostics.collapsedUnexpected} 条同类报错`
                : `Likely unmatched quote — ${displayDiagnostics.collapsedUnexpected} more unexpected-character errors collapsed`}
            </Text>
          ) : null}
          <SourceFooter source={code} diagnostics={activeCompiled.diagnostics} fileCount={0} theme={theme} />
        </View>
      </GenUiSmoothReveal>
    );
  }

  const liveContent = (
    <LiveUi
      program={activeCompiled.program}
      compileDiagnostics={activeCompiled.diagnostics}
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
      showFooter={complete || truncated}
      ephemeral={ephemeral}
    />
  );

  if (truncated) {
    return (
      <View style={{ gap: 4, minWidth: 0, maxWidth: "100%" }}>
        <Text style={{ color: theme.colors.statusWarning, fontSize: 11.5 }}>
          {isZh ? "GenUI 代码块未闭合，当前仅显示部分预览" : "Incomplete GenUI block — showing partial preview"}
        </Text>
        {liveContent}
      </View>
    );
  }

  return (
    <GenUiSmoothReveal live={animateReveal} complete={complete} agentId={agentId}>
      {liveContent}
    </GenUiSmoothReveal>
  );
}

export function TimelineBlockItem({
  agentId,
  item,
  timestamp,
  theme,
  layout,
  playAudio,
  workspaceLayout,
}: PluginTimelineItemProps<GenUiBlockData> & {
  playAudio: UiRuntime["playAudio"];
  workspaceLayout?: WorkspaceLayout;
}) {
  const paseo = usePaseo();
  const agent = useAgent(agentId, ({ cwd, workspaceId }) => ({ cwd, workspaceId }));
  const toast = useToast();
  const openFile = useCallback(
    (path: string, line?: number) => {
      try {
        if (openWorkspaceFile(path, line, agent, workspaceLayout)) return true;
        toast.error("Could not open the file. Check the path and workspace.");
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not open the file.");
      }
      return false;
    },
    [agent, workspaceLayout, toast],
  );
  const { language, code, complete, fenceIndex, messageId, phase } = item.data;
  const stateKey = `paseo.genui:${agentId}:${messageId ?? timestamp.getTime()}:${fenceIndex}`;

  const send = useCallback(
    async (text: string) => {
      await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
    },
    [paseo, agentId],
  );

  if (language === "app") {
    return <AppBlockView html={code} complete={complete} phase={phase} theme={theme} agentId={agentId} />;
  }

  return (
    <SpecBlockView
      code={code}
      complete={complete}
      phase={phase}
      stateKey={stateKey}
      scope={{ agentId }}
      send={send}
      openFile={workspaceLayout || layout.platform === "web" ? openFile : null}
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
