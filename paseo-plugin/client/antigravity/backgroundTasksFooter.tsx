import { useAgent, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, copyText } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Animated,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type ScrollView as NativeScrollView,
} from "react-native";
import { isAntigravityProvider } from "../../shared/antigravity/contracts";
import { useAppActive } from "../app-active";
import { useAgentTabVisible } from "../agent-visibility";
import { ringColorFor } from "../jobs-popover-layout";
import {
  AnimatedBodyParagraph,
  SCROLL_BOX_TEST_ID,
  renderInkTrailText,
  useInkStreamReveal,
} from "../row-entrance";
import { useNativeClock } from "../shared-native-clock";
import { StatusRingMark } from "../status-ring";
import {
  computeBackgroundTaskBarPercent,
  findBackgroundTaskOutcome,
  formatBackgroundTaskElapsed,
  useAntigravityBackgroundTasksSnapshot,
  useAntigravityReplyActivitySeq,
  type AntigravityBackgroundTask,
} from "./background-tasks";
import { useAntigravityTranslation } from "./messages";
import { font, mono, radius, space, tabular, tint } from "./theme";

const HAIRLINE_STYLE_ID = "dsh-paseo-bg-task-hairline";
const HAIRLINE_TEST_ID = "antigravity-bg-task-hairline-slide";
const HAIRLINE_PERIOD_MS = 1800;
const HAIRLINE_CLOCK_PROFILE = { periodMs: HAIRLINE_PERIOD_MS } as const;
const HAIRLINE_CSS = `
[data-testid="${HAIRLINE_TEST_ID}"] {
  animation: dsh-bg-task-hairline ${HAIRLINE_PERIOD_MS}ms ease-in-out infinite;
  will-change: transform;
}
@keyframes dsh-bg-task-hairline {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}
@media (prefers-reduced-motion: reduce) {
  [data-testid="${HAIRLINE_TEST_ID}"] {
    animation: none !important;
    transform: translateX(0%) !important;
  }
}
`;

function ensureHairlineStyles(): void {
  if (Platform?.OS !== "web") return;
  const doc = (globalThis as {
    document?: {
      getElementById(id: string): unknown;
      createElement(tag: string): { id: string; textContent: string };
      head: { appendChild(node: unknown): void } | null;
    };
  }).document;
  if (!doc?.head || doc.getElementById(HAIRLINE_STYLE_ID)) return;
  const style = doc.createElement("style");
  style.id = HAIRLINE_STYLE_ID;
  style.textContent = HAIRLINE_CSS;
  doc.head.appendChild(style);
}

function hasNativeAnimatedView(): boolean {
  return (
    Platform?.OS !== "web" &&
    typeof Animated?.View !== "undefined" &&
    typeof Animated?.Value === "function"
  );
}

/**
 * 2px bottom-edge filling progress bar:
 * - Always renders a left-to-right filling progress bar (exact percentage when
 *   known, or smooth asymptotic growth toward 92% driven by live test/log
 *   activity when total is unknown), plus a subtle gliding glint while running.
 * - Snaps cleanly to 100% green when settled until the model starts replying.
 */
function BottomProgressHairline({
  percent,
  settledOutcome,
  appActive,
  colors,
}: {
  percent: number;
  settledOutcome: "completed" | "failed" | null;
  appActive: boolean;
  colors: PluginChatFooterItemProps["theme"]["colors"];
}) {
  const isWeb = Platform?.OS === "web";
  const settled = settledOutcome !== null;
  const isRunning = !settled;
  const canNative = !isWeb && hasNativeAnimatedView();
  const [fillWidth, setFillWidth] = useState(120);
  const phase = useNativeClock(
    isRunning && canNative && appActive,
    "bg-task-hairline",
    HAIRLINE_CLOCK_PROFILE,
  );

  useEffect(() => {
    if (isWeb && isRunning && appActive) ensureHairlineStyles();
  }, [isWeb, isRunning, appActive]);

  const animCacheRef = useRef<{
    phase: typeof phase;
    fillWidth: number;
    style: Record<string, unknown> | null;
  } | null>(null);
  const glintWidth = Math.max(28, Math.round(fillWidth * 0.3));
  if (
    animCacheRef.current === null ||
    animCacheRef.current.phase !== phase ||
    animCacheRef.current.fillWidth !== fillWidth
  ) {
    let style: Record<string, unknown> | null = null;
    if (canNative && phase !== null) {
      const translateX = phase.interpolate({
        inputRange: [0, 1],
        outputRange: [-glintWidth, fillWidth],
      });
      style = { transform: [{ translateX }] };
    }
    animCacheRef.current = { phase, fillWidth, style };
  }

  const handleFillLayout = (event: LayoutChangeEvent) => {
    const nextWidth = Math.round(event.nativeEvent.layout.width);
    if (nextWidth > 0 && Math.abs(nextWidth - fillWidth) >= 2) {
      setFillWidth(nextWidth);
    }
  };

  const trackColor = tint(colors.foreground, 0.05);
  const activeColor = tint(ringColorFor(colors.surface0), 0.42);
  const settledColor =
    settledOutcome === "failed"
      ? tint(colors.statusDanger, 0.52)
      : tint(colors.statusSuccess, 0.48);
  const glintColor = "rgba(255, 255, 255, 0.16)";
  const clamped = Math.max(4, Math.min(100, percent));

  if (settled) {
    return (
      <View testID="antigravity-bg-task-progress-line" style={{ height: 2, width: "100%", backgroundColor: trackColor }}>
        <View style={{ height: 2, width: "100%", backgroundColor: settledColor }} />
      </View>
    );
  }

  const animatedStyle = animCacheRef.current.style;
  return (
    <View
      testID="antigravity-bg-task-progress-line"
      style={{ height: 2, width: "100%", backgroundColor: trackColor, overflow: "hidden" }}
    >
      <View
        onLayout={handleFillLayout}
        style={{
          height: 2,
          width: `${clamped}%`,
          backgroundColor: activeColor,
          overflow: "hidden",
        }}
      >
        {isWeb ? (
          appActive ? (
            <View
              testID={HAIRLINE_TEST_ID}
              style={{ height: 2, width: "34%", borderRadius: 1, backgroundColor: glintColor }}
            />
          ) : null
        ) : animatedStyle !== null ? (
          <Animated.View
            style={[
              { height: 2, width: glintWidth, borderRadius: 1, backgroundColor: glintColor },
              animatedStyle as never,
            ]}
          />
        ) : null}
      </View>
    </View>
  );
}

function compactCommandLabel(command: string): string {
  const oneLine = command.replace(/\s+/g, " ").trim();
  return oneLine.length > 72 ? `${oneLine.slice(0, 71)}…` : oneLine;
}

function shortTaskLabel(taskId: string): string {
  const slash = taskId.lastIndexOf("/");
  return slash >= 0 ? taskId.slice(slash + 1) : taskId;
}

function TaskProgressRow({
  agentId,
  task,
  nowMs,
  settledOutcome,
  appActive,
  colors,
  t,
}: {
  agentId: string;
  task: AntigravityBackgroundTask;
  nowMs: number;
  settledOutcome: "completed" | "failed" | null;
  appActive: boolean;
  colors: PluginChatFooterItemProps["theme"]["colors"];
  t: ReturnType<typeof useAntigravityTranslation>["t"];
}) {
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const mountTimeRef = useRef<number>(Date.now());
  const scrollRef = useRef<NativeScrollView | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const settled = settledOutcome !== null;
  const title = task.summary || compactCommandLabel(task.command);
  const elapsed = formatBackgroundTaskElapsed(task.startedAt, nowMs);
  const progress = task.progress;
  const computedBar = computeBackgroundTaskBarPercent(task, nowMs, settled);
  const maxBarRef = useRef(0);
  if (!settled && computedBar.percent > maxBarRef.current) {
    maxBarRef.current = computedBar.percent;
  }
  const hairlinePercent = settled
    ? 100
    : computedBar.determinate
      ? computedBar.percent
      : Math.max(maxBarRef.current, computedBar.percent);
  const subtitle =
    settledOutcome === "failed"
      ? t("backgroundTasks.waitingReplyFailed")
      : settledOutcome === "completed"
        ? t("backgroundTasks.waitingReply")
        : (task.latestLine ?? t("backgroundTasks.waitingOutput"));
  const logBody = task.tail !== "" ? task.tail : t("backgroundTasks.waitingOutput");
  const ink = useInkStreamReveal({
    enabled: true,
    agentId,
    timestamp: mountTimeRef.current,
    rowKey: `ag-bg-task:${task.taskId}`,
    liveHint: true,
    label: title,
    summary: subtitle,
    snapOnSettle: false,
    snapNow: false,
    trailWidth: 10,
    leadDelayMs: 30,
  });

  const handleCopy = () => {
    const payload = task.tail || task.latestLine || task.command;
    if (!payload) return;
    void copyText(payload).then(
      () => {
        setCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1200);
      },
      () => {},
    );
  };

  return (
    <AnimatedBodyParagraph animate durationMs={460}>
      <View
        testID={`antigravity-bg-task-${shortTaskLabel(task.taskId)}`}
        style={{
          backgroundColor: colors.surface1,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: colors.border,
          borderRadius: radius.md,
          overflow: "hidden",
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel={`${t("backgroundTasks.runningLabel")} ${title}`}
          onPress={() => setExpanded((prev) => !prev)}
          style={{
            paddingHorizontal: space.md,
            paddingVertical: space.sm + 1,
            gap: 3,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            {settledOutcome === "failed" ? (
              <Icon name="CircleAlert" size={14} color={tint(colors.statusDanger, 0.82)} />
            ) : settledOutcome === "completed" ? (
              <Icon name="CircleCheck" size={14} color={tint(colors.statusSuccess, 0.78)} />
            ) : (
              <StatusRingMark
                size={14}
                ring={11}
                color={tint(ringColorFor(colors.surface0), 0.72)}
                active={appActive}
              />
            )}
            <Text
              numberOfLines={1}
              style={{
                ...font.small,
                fontWeight: "600",
                color: colors.foreground,
                flex: 1,
                minWidth: 0,
              }}
            >
              {renderInkTrailText(
                title,
                ink.labelProgress,
                colors.foreground,
                null,
                0,
                colors.foreground,
                10,
              )}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, flexShrink: 0 }}>
              {progress !== null ? (
                progress.total !== undefined && progress.passed !== undefined ? (
                  <Text style={{ ...font.caption, ...tabular, color: tint(ringColorFor(colors.surface0), 0.78) }}>
                    {progress.percent !== undefined
                      ? `${progress.passed}/${progress.total} · ${progress.percent}%`
                      : `${progress.passed}/${progress.total}`}
                  </Text>
                ) : progress.passed !== undefined ? (
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                    <Text style={{ ...font.caption, ...tabular, color: tint(colors.statusSuccess, 0.78) }}>
                      {`✓ ${progress.passed}`}
                    </Text>
                    {progress.failed !== undefined && progress.failed > 0 ? (
                      <Text style={{ ...font.caption, ...tabular, color: tint(colors.statusDanger, 0.82) }}>
                        {`✕ ${progress.failed}`}
                      </Text>
                    ) : null}
                  </View>
                ) : progress.percent !== undefined ? (
                  <Text style={{ ...font.caption, ...tabular, color: tint(ringColorFor(colors.surface0), 0.78) }}>
                    {`${progress.percent}%`}
                  </Text>
                ) : null
              ) : null}
              {elapsed !== "" ? (
                <Text style={{ ...font.caption, ...tabular, color: colors.foregroundMuted }}>
                  {elapsed}
                </Text>
              ) : null}
              <Icon
                name={expanded ? "ChevronDown" : "ChevronRight"}
                size={13}
                color={colors.foregroundMuted}
              />
            </View>
          </View>
          <Text
            numberOfLines={1}
            ellipsizeMode="tail"
            style={{
              fontFamily: mono,
              fontSize: 11.5,
              lineHeight: 16,
              color: colors.foregroundMuted,
              paddingLeft: 22,
            }}
          >
            {renderInkTrailText(
              subtitle,
              ink.summaryProgress,
              colors.foreground,
              null,
              0,
              colors.foregroundMuted,
              10,
            )}
          </Text>
        </Pressable>

        {expanded ? (
          <AnimatedBodyParagraph animate durationMs={260}>
            <View
              style={{
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: colors.border,
                backgroundColor: colors.surface0,
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
                gap: space.xs,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                <Text
                  numberOfLines={1}
                  style={{ ...font.caption, fontFamily: mono, color: colors.foregroundMuted, flex: 1, minWidth: 0 }}
                >
                  {`${t("backgroundTasks.liveOutput")} · ${shortTaskLabel(task.taskId)}`}
                </Text>
                {task.tail !== "" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={copied ? t("backgroundTasks.copiedLog") : t("backgroundTasks.copyLog")}
                    onPress={handleCopy}
                    style={{ flexShrink: 0 }}
                  >
                    <Text style={{ ...font.caption, color: colors.foregroundMuted }}>
                      {copied ? t("backgroundTasks.copiedLog") : t("backgroundTasks.copyLog")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
              <ScrollView
                ref={(node) => {
                  scrollRef.current = node as unknown as NativeScrollView | null;
                }}
                style={{ maxHeight: 200 }}
                nestedScrollEnabled
                testID={SCROLL_BOX_TEST_ID}
                onContentSizeChange={() => {
                  scrollRef.current?.scrollToEnd?.({ animated: false });
                }}
              >
                <Text
                  selectable
                  style={{
                    fontFamily: mono,
                    fontSize: 11.5,
                    lineHeight: 17,
                    color: colors.foreground,
                  }}
                >
                  {logBody}
                </Text>
              </ScrollView>
            </View>
          </AnimatedBodyParagraph>
        ) : null}
        <BottomProgressHairline
          percent={hairlinePercent}
          settledOutcome={settledOutcome}
          appActive={appActive}
          colors={colors}
        />
      </View>
    </AnimatedBodyParagraph>
  );
}

const useCommitEffect =
  typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

interface SettledTaskEntry {
  task: AntigravityBackgroundTask;
  outcome: "completed" | "failed";
}

/**
 * Live background `run_command` progress footer rendered directly below the
 * latest assistant prompt and above Paseo's turn status timer. Renders nothing
 * at rest and stops all timers/polls when idle or backgrounded.
 */
export function BackgroundTasksFooter({ agentId, theme }: PluginChatFooterItemProps) {
  const provider = useAgent(agentId, (entry) => entry.provider);
  const status = useAgent(agentId, (entry) => entry.status);
  const isAntigravity = isAntigravityProvider(provider);
  const agentRunning = status === "running" || status === "initializing";
  const { tasks, recentOutcomes, readerReady } = useAntigravityBackgroundTasksSnapshot(
    agentId,
    isAntigravity,
    agentRunning,
  );
  const replySeq = useAntigravityReplyActivitySeq(agentId, isAntigravity && agentRunning);
  const lastLiveRef = useRef<{ tasks: readonly AntigravityBackgroundTask[]; replySeq: number }>({
    tasks: [],
    replySeq: 0,
  });
  const [settledHold, setSettledHold] = useState<{
    entries: readonly SettledTaskEntry[];
    settledAtMs: number;
    replySeqAtSettle: number;
  } | null>(null);

  useCommitEffect(() => {
    if (!isAntigravity || !agentRunning || !readerReady) {
      lastLiveRef.current = { tasks: [], replySeq };
      setSettledHold(null);
      return;
    }
    if (tasks.length > 0) {
      lastLiveRef.current = { tasks, replySeq };
      setSettledHold((prev) => (prev === null ? prev : null));
      return;
    }
    if (lastLiveRef.current.tasks.length > 0) {
      const prev = lastLiveRef.current;
      lastLiveRef.current = { tasks: [], replySeq };
      // If a reply or follow-up tool already arrived before this poll noticed completion, dismiss immediately.
      if (replySeq > prev.replySeq) {
        setSettledHold(null);
        return;
      }
      // Only hold tasks with an explicit completed/failed terminal outcome;
      // canceled, stale, or RPC-error drops dismiss cleanly without a false checkmark.
      const entries: SettledTaskEntry[] = [];
      for (const task of prev.tasks) {
        const outcome = findBackgroundTaskOutcome(recentOutcomes, task.taskId);
        if (outcome === "completed" || outcome === "failed") {
          entries.push({ task, outcome });
        }
      }
      if (entries.length > 0) {
        setSettledHold({
          entries,
          settledAtMs: Date.now(),
          replySeqAtSettle: replySeq,
        });
      } else {
        setSettledHold(null);
      }
      return;
    }
    if (settledHold !== null && replySeq > settledHold.replySeqAtSettle) {
      setSettledHold(null);
    }
  }, [isAntigravity, agentRunning, readerReady, tasks, recentOutcomes, replySeq, settledHold]);

  const showingLive = agentRunning && readerReady && tasks.length > 0;
  const showingSettled =
    !showingLive &&
    agentRunning &&
    readerReady &&
    settledHold !== null &&
    replySeq <= settledHold.replySeqAtSettle;
  const hasVisibleTasks = showingLive || showingSettled;
  const fgActive = useAppActive(showingLive);
  const tabVisible = useAgentTabVisible(agentId, showingLive && fgActive);
  const appActive = fgActive && tabVisible;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const { t } = useAntigravityTranslation();

  useEffect(() => {
    if (!showingLive || !appActive) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [showingLive, appActive]);

  if (!isAntigravity || !hasVisibleTasks) return null;

  const displayNowMs = showingSettled && settledHold !== null ? settledHold.settledAtMs : nowMs;

  return (
    <View
      testID="antigravity-background-tasks-footer"
      style={{
        paddingHorizontal: space.md,
        paddingTop: space.md,
        paddingBottom: space.sm,
        gap: space.xs,
      }}
    >
      {showingLive
        ? tasks.map((task) => (
            <TaskProgressRow
              key={task.taskId}
              agentId={agentId}
              task={task}
              nowMs={displayNowMs}
              settledOutcome={null}
              appActive={appActive}
              colors={theme.colors}
              t={t}
            />
          ))
        : settledHold!.entries.map(({ task, outcome }) => (
            <TaskProgressRow
              key={task.taskId}
              agentId={agentId}
              task={task}
              nowMs={displayNowMs}
              settledOutcome={outcome}
              appActive={appActive}
              colors={theme.colors}
              t={t}
            />
          ))}
    </View>
  );
}
