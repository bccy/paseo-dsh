import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View, type PressableStateCallbackType } from "react-native";
import { tabular } from "./console-theme";
import {
  CHEVRON_BOX,
  chevronColorToken,
  chevronRotation,
  ringColorFor,
} from "./jobs-popover-layout";
import {
  getAgentRunningState,
  normalizeRowTimestamp,
  subscribeAgentRunningState,
} from "./newest";
import { PopoverPill, type PopoverTheme } from "./popover-ui";
import { AnimatedBodyParagraph, SCROLL_BOX_TEST_ID } from "./row-entrance";
import { StatusRingMark } from "./status-ring";
import { memoHostComponent, resolveTimelineRowSpacing, useTimelineStyle } from "./timeline-style-store";
import {
  canClaimLatestTodoRow,
  canRenderTodoSlot,
  claimLatestTodoRow,
  claimTodoRenderSlot,
  isLatestTodoRow,
  releaseTodoRenderSlot,
  subscribeLatestTodoRow,
  subscribeTodoRenderSlot,
  summarizeTodoSteps,
  todoRenderSlotKey,
  type TodoStep,
  type TodoTimelineCard,
} from "./todo-timeline-data";
import {
  BODY_INDENT,
  ROW_FONT_SIZE,
  ROW_GAP,
  expandedScrollStyle,
  framelessBlockStyle,
  separatorStyle,
  type TokenColors,
} from "./tokens";
import { useCurrentLocale } from "./use-locale";

type HoverState = PressableStateCallbackType & { hovered?: boolean };

const useCommitEffect =
  typeof useLayoutEffect === "function" ? useLayoutEffect : useEffect;

/**
 * Unified ownership hook for `TodoTimelineRow`:
 * 1. Synchronously claims the same-batch render slot (`claimTodoRenderSlot`)
 *    before ever calling `claimLatestTodoRow`, so a same-frame duplicate
 *    sibling can never steal running-animation ownership from the visible row.
 * 2. Promotes a surviving sibling cleanly if the primary row unmounts.
 */
function useTodoRowLiveState(
  agentId: string | undefined,
  timestamp: Date | undefined,
  steps: readonly TodoStep[],
  hasInProgressStep: boolean,
): { isPrimaryRow: boolean; isLiveRunning: boolean } {
  const slotOwnerRef = useRef<symbol | null>(null);
  if (slotOwnerRef.current === null) {
    slotOwnerRef.current = Symbol("dsh-todo-slot");
  }
  const slotOwnerId = slotOwnerRef.current;

  const runOwnerRef = useRef<symbol | null>(null);
  if (runOwnerRef.current === null) {
    runOwnerRef.current = Symbol("dsh-todo-row");
  }
  const runOwnerId = runOwnerRef.current;

  const committedRunRef = useRef(false);
  const [, setTick] = useState(0);
  const at = normalizeRowTimestamp(timestamp);
  const slotKey = todoRenderSlotKey(agentId, at, steps);

  useCommitEffect(() => {
    const bump = () => setTick((n) => (n + 1) & 0x7fffffff);
    const isPrimary = slotKey ? claimTodoRenderSlot(slotKey, slotOwnerId) : true;
    const unsubSlot = slotKey ? subscribeTodoRenderSlot(slotKey, bump) : undefined;
    if (!isPrimary) bump();
    return () => {
      unsubSlot?.();
      if (slotKey) releaseTodoRenderSlot(slotKey, slotOwnerId);
    };
  }, [slotKey, slotOwnerId]);

  const isPrimaryRow = !slotKey || canRenderTodoSlot(slotKey, slotOwnerId);

  // Separate commit effect keyed on `isPrimaryRow` AND synchronously guarded by
  // `canRenderTodoSlot`:
  // - On same-frame duplicate mount, Effect 1 has already set slot owner to row A,
  //   so row B sees `canRenderTodoSlot === false` and NEVER steals `claimLatestTodoRow`.
  // - When primary row A unmounts and promotes row B, `isPrimaryRow` flips to true,
  //   re-running Effect 2 so row B cleanly claims latest ownership & subscriptions.
  useCommitEffect(() => {
    if (!isPrimaryRow || (slotKey !== "" && !canRenderTodoSlot(slotKey, slotOwnerId))) {
      committedRunRef.current = false;
      return;
    }
    committedRunRef.current = true;
    const owns = claimLatestTodoRow(agentId, runOwnerId, at);
    if (!hasInProgressStep || !owns || !agentId) return;
    const bump = () => setTick((n) => (n + 1) & 0x7fffffff);
    const unsubLatest = subscribeLatestTodoRow(agentId, bump);
    const unsubRunning = subscribeAgentRunningState(agentId, bump);
    return () => {
      unsubLatest();
      unsubRunning();
    };
  }, [agentId, slotKey, slotOwnerId, runOwnerId, at, hasInProgressStep, isPrimaryRow]);
  if (!isPrimaryRow || !hasInProgressStep || !agentId) {
    return { isPrimaryRow, isLiveRunning: false };
  }
  const isLatest = committedRunRef.current
    ? isLatestTodoRow(agentId, runOwnerId)
    : canClaimLatestTodoRow(agentId, runOwnerId, at);
  return {
    isPrimaryRow,
    isLiveRunning: isLatest && getAgentRunningState(agentId) === true,
  };
}

const TODO_COPY = {
  "zh-CN": {
    title: "任务清单",
    allDone: "全部完成",
    planned: (count: number) => `已规划 ${count} 项任务`,
    runningMore: (title: string, count: number) => `${title} 等 ${count} 项进行中`,
    failedCount: (count: number) => `${count} 项失败`,
    statusSkipped: "已跳过",
    statusFailed: "失败",
  },
  en: {
    title: "Task list",
    allDone: "All done",
    planned: (count: number) => `${count} tasks planned`,
    runningMore: (title: string, count: number) => `${title} (${count} running)`,
    failedCount: (count: number) => `${count} failed`,
    statusSkipped: "Skipped",
    statusFailed: "Failed",
  },
} as const;

function extraMutedColor(theme: PopoverTheme): string {
  return (theme.colors as Record<string, string>).foregroundExtraMuted ?? theme.colors.foregroundMuted;
}

function TodoStatusMark({
  status,
  theme,
  size = 15,
  liveRunning = false,
}: {
  status: TodoStep["status"];
  theme: PopoverTheme;
  size?: number;
  liveRunning?: boolean;
}) {
  const { colors } = theme;
  const muted = extraMutedColor(theme);
  if (status === "done") {
    return <Icon name="CircleCheck" size={size} color={colors.statusSuccess} />;
  }
  if (status === "in_progress") {
    return liveRunning ? (
      <StatusRingMark size={size} ring={Math.max(10, size - 2)} color={ringColorFor(colors.surface0)} />
    ) : (
      <Icon name="CircleDot" size={size} color={colors.accent} />
    );
  }
  if (status === "failed") {
    return <Icon name="CircleX" size={size} color={colors.statusDanger} />;
  }
  if (status === "skipped") {
    return <Icon name="CircleSlash" size={size} color={muted} />;
  }
  return <Icon name="Circle" size={size} color={muted} />;
}

function TodoStepRow({
  step,
  theme,
  skippedLabel,
  failedLabel,
  liveRunning,
}: {
  step: TodoStep;
  theme: PopoverTheme;
  skippedLabel: string;
  failedLabel: string;
  liveRunning: boolean;
}) {
  const { colors } = theme;
  const muted = extraMutedColor(theme);
  const textColor =
    step.status === "in_progress"
      ? colors.foreground
      : step.status === "failed"
        ? colors.statusDanger
        : step.status === "done" || step.status === "skipped"
          ? muted
          : colors.foregroundMuted;
  const struck = step.status === "done" || step.status === "skipped";

  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
      <View style={{ width: 16, height: 19, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <TodoStatusMark status={step.status} theme={theme} size={15} liveRunning={liveRunning} />
      </View>
      <Text
        selectable
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: 13,
          lineHeight: 19,
          fontWeight: step.status === "in_progress" || step.status === "failed" ? "500" : "400",
          color: textColor,
          textDecorationLine: struck ? "line-through" : "none",
        }}
      >
        {step.title}
      </Text>
      {step.status === "skipped" ? (
        <PopoverPill theme={theme} label={skippedLabel} tone="neutral" compact />
      ) : step.status === "failed" ? (
        <PopoverPill theme={theme} label={failedLabel} tone="danger" compact />
      ) : null}
    </View>
  );
}

/**
 * Collapses duplicate `todo_list` entries split from one Paseo `appendTodoList`
 * call strictly within the same `(agentId, timestamp, steps)` identity, without
 * polluting Paseo's stateless `projectionCache` or affecting other agents/panes.
 */
/**
 * Compact frameless timeline renderer for Paseo's native `todo` items:
 * single-line progress summary + 2px left-rail expandable checklist.
 */
function TodoTimelineRowInner({ agentId, item, theme, timestamp }: PluginTimelineItemProps<TodoTimelineCard>) {
  const locale = useCurrentLocale();
  const copy = TODO_COPY[locale === "en" ? "en" : "zh-CN"];
  const { style: timelineStyle, sync: styleSync } = useTimelineStyle();
  const spacing = resolveTimelineRowSpacing(timelineStyle);
  const [expanded, setExpanded] = useState(false);
  const { colors } = theme;
  const tokenColors = colors as unknown as TokenColors;
  const steps = item.data.items;
  const summary = summarizeTodoSteps(steps);
  const hasInProgressStep = summary.inProgress.length > 0 && !summary.allDone && summary.failed === 0;
  const { isPrimaryRow: isPrimaryBatchRow, isLiveRunning } = useTodoRowLiveState(
    agentId,
    timestamp,
    steps,
    hasInProgressStep,
  );

  if (!isPrimaryBatchRow) return null;

  let headline: string;
  if (summary.allDone) {
    headline = copy.allDone;
  } else if (summary.inProgress.length === 1) {
    headline = summary.inProgress[0]!.title;
  } else if (summary.inProgress.length > 1) {
    headline = copy.runningMore(summary.inProgress[0]!.title, summary.inProgress.length);
  } else if (summary.failed > 0) {
    headline = copy.failedCount(summary.failed);
  } else {
    headline = copy.planned(summary.total);
  }

  const headIcon = summary.allDone ? (
    <Icon name="CircleCheck" size={15} color={colors.statusSuccess} />
  ) : summary.failed > 0 ? (
    <Icon name="CircleX" size={15} color={colors.statusDanger} />
  ) : summary.inProgress.length > 0 ? (
    isLiveRunning ? (
      <StatusRingMark size={15} ring={13} color={ringColorFor(colors.surface0)} />
    ) : (
      <Icon name="CircleDot" size={15} color={colors.foregroundMuted} />
    )
  ) : (
    <Icon name="ListChecks" size={15} color={colors.foregroundMuted} />
  );

  const progressCount =
    !summary.allDone && summary.activeStepNumber !== null
      ? summary.activeStepNumber
      : summary.done;
  const progressText = `${progressCount}/${summary.total}`;

  return (
    <View
      style={{
        gap: ROW_GAP,
        marginVertical: spacing.marginVertical,
        paddingVertical: spacing.paddingVertical,
      }}
    >
      {styleSync}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={`${copy.title} ${progressText} ${headline}`}
        onPress={() => setExpanded((prev) => !prev)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: spacing.gap,
          minHeight: spacing.minHeight,
        }}
      >
        {({ hovered = false, pressed }: HoverState) => (
          <>
            <View style={{ width: 16, height: 16, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              {headIcon}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", flex: 1, minWidth: 0 }}>
              <Text
                numberOfLines={1}
                style={{
                  fontSize: ROW_FONT_SIZE,
                  lineHeight: spacing.lineHeight,
                  color: colors.foregroundMuted,
                  flexShrink: 0,
                }}
              >
                {copy.title}
              </Text>
              <Text
                style={{
                  fontSize: ROW_FONT_SIZE - 1,
                  lineHeight: spacing.lineHeight,
                  marginLeft: 6,
                  ...tabular,
                  color: colors.foregroundMuted,
                  flexShrink: 0,
                }}
              >
                {progressText}
              </Text>
              <View style={separatorStyle(tokenColors)} />
              <Text
                numberOfLines={1}
                style={{
                  fontSize: ROW_FONT_SIZE,
                  lineHeight: spacing.lineHeight,
                  color: colors.foregroundMuted,
                  flex: 1,
                  minWidth: 0,
                }}
              >
                {headline}
              </Text>
            </View>
            <View
              style={{
                width: CHEVRON_BOX,
                height: CHEVRON_BOX,
                alignItems: "center",
                justifyContent: "center",
                transform: chevronRotation(expanded),
              }}
            >
              <Icon name="ChevronRight" size={13} color={colors[chevronColorToken(hovered, pressed)]} />
            </View>
          </>
        )}
      </Pressable>

      {expanded ? (
        <View style={{ marginLeft: BODY_INDENT }}>
          <AnimatedBodyParagraph animate durationMs={260}>
            <View style={framelessBlockStyle(tokenColors)}>
              <ScrollView
                style={expandedScrollStyle(spacing.expandedMaxHeight)}
                contentContainerStyle={{ paddingVertical: 4, gap: 6 }}
                nestedScrollEnabled
                testID={SCROLL_BOX_TEST_ID}
              >
                {steps.map((step, index) => (
                  <TodoStepRow
                    key={`${index}:${step.title}`}
                    step={step}
                    theme={theme}
                    skippedLabel={copy.statusSkipped}
                    failedLabel={copy.statusFailed}
                    liveRunning={isLiveRunning}
                  />
                ))}
              </ScrollView>
            </View>
          </AnimatedBodyParagraph>
        </View>
      ) : null}
    </View>
  );
}

export const TodoTimelineRow = memoHostComponent(TodoTimelineRowInner);
