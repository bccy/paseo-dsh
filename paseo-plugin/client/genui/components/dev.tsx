import { ExternalLink, Icon, ScrollView, copyText as copyToClipboard, useToast } from "@getpaseo/plugin/client/ui";
import { InlineMarkdown } from "../markdown";
import React, { useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text, TextInput } from "../typography";
import { formatRatio, readBenchmark } from "../../../shared/genui/core/benchmark";
import {
  coverageTone,
  formatPercent as formatCovPercent,
  headline,
  percent as covPercent,
  rangeLabel,
  readCoverage,
} from "../../../shared/genui/core/coverage";
import { groupOutdated, readDependencies, type OutdatedGroupKey } from "../../../shared/genui/core/dependencies";
import {
  findingLocation,
  fixAllMessage,
  fixThisMessage,
  hasLifecycle,
  isResolved,
  needsFix,
  readFindings,
  severityLabel,
  sortFindings,
  statusCounts,
  statusSentence,
  verdictHeadline,
  type Finding,
  type FindingStatus,
  type FindingsReport,
  type Severity,
  type SeverityScale,
  type StatusCount,
  type VerdictTone,
} from "../../../shared/genui/core/findings";
import { readLogs, type LogLevel, type LogLine } from "../../../shared/genui/core/logs";
import { formatAmount, formatMs, formatPercent as formatPerfPercent } from "../../../shared/genui/core/perf-units";
import { formatElapsed, jobCountsText, readPipeline, type PipelineStatus } from "../../../shared/genui/core/pipeline";
import { readTrace, sourcePath } from "../../../shared/genui/core/stack-trace";
import { countsText, formatDuration, readTestRun, type TestStatus } from "../../../shared/genui/core/test-results";
import { findNode, readTreemap, trail, visibleChildren } from "../../../shared/genui/core/treemap";
import { readWaterfall } from "../../../shared/genui/core/waterfall";
import {
  CHILD_PAGE,
  copyText as formatJsonCopy,
  defaultOpen,
  sizeText,
  visibleRows as visibleJsonRows,
} from "../../../shared/genui/logic/json-logic";
import type { Value } from "../../../shared/genui/core/types";
import { finiteNumber, optionalText, text, type Props, type Tone } from "../../../shared/genui/logic/values";
import { withAlpha } from "../../tokens";
import { ErrorLine } from "../node-renderer";
import { propsKey, toneColor, usePersistedState, useUiRuntime } from "../runtime";
import { GENUI_CODE_FONT_SIZE, GENUI_CODE_LINE_HEIGHT, GENUI_INNER_RADIUS, genUiBadgeStyle } from "../theme";
import { useItemFeedback } from "./feedback";

const LOG_LEVEL_ZH: Readonly<Partial<Record<LogLevel | "all", string>>> = {
  all: "全部",
  error: "错误",
  warn: "警告",
  info: "信息",
  debug: "调试",
  fatal: "致命",
};

const EMPTY_LOG_LINES: readonly LogLine[] = [];

export function Logs({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const parsed = useMemo(() => readLogs(props.output), [props.output]);
  const command = optionalText(props.command);
  const exit = finiteNumber(props.exit);
  const [query, setQuery] = useState("");
  const [levelFilter, setLevelFilter] = useState<LogLevel | "all">("all");
  const lines = parsed.ok ? parsed.output.lines : EMPTY_LOG_LINES;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return lines.filter((line) => {
      if (levelFilter !== "all" && line.level !== levelFilter) return false;
      if (q && !line.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [lines, levelFilter, query]);

  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { output } = parsed;

  const shown = filtered.slice(-150);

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
          flexWrap: "wrap",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 7,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {command ? (
            <Text style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12 }}>
              $ {command}
            </Text>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {isZh ? `共 ${output.lines.length} 行` : `${output.lines.length} lines`}
            </Text>
          )}
          {exit !== null ? (
            <Text
              style={{
                color: exit === 0 ? theme.colors.statusSuccess : theme.colors.statusDanger,
                fontSize: 11.5,
                fontWeight: "600",
              }}
            >
              {isZh ? `退出码 ${exit}` : `exit ${exit}`}
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {(["all", "error", "warn", "info"] as const).map((lvl) => (
            <Pressable
              key={lvl}
              onPress={() => setLevelFilter(lvl)}
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 4,
                backgroundColor: levelFilter === lvl ? theme.colors.accent : theme.colors.surface1,
              }}
            >
              <Text
                style={{
                  color: levelFilter === lvl ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                  fontSize: 11,
                }}
              >
                {isZh ? (LOG_LEVEL_ZH[lvl] ?? lvl) : lvl}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
      <View style={{ paddingHorizontal: 10, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border }}>
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder={isZh ? "筛选日志…" : "Filter logs…"}
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            color: theme.colors.foreground,
            fontSize: 12,
            paddingVertical: 2,
          }}
        />
      </View>
      <ScrollView horizontal nestedScrollEnabled style={{ width: "100%", minWidth: 0 }}>
        <View style={{ padding: 10, gap: 2 }}>
          {shown.map((line) => {
            const color =
              line.level === "error" || line.level === "fatal"
                ? theme.colors.statusDanger
                : line.level === "warn"
                  ? theme.colors.statusWarning
                  : theme.colors.foreground;
            return (
              <View key={line.number} style={{ flexDirection: "row", gap: 8 }}>
                <Text
                  style={{
                    width: 34,
                    textAlign: "right",
                    color: theme.colors.foregroundMuted,
                    fontFamily: "monospace",
                    fontSize: 11,
                  }}
                >
                  {line.number}
                </Text>
                <Text selectable style={{ color, fontFamily: "monospace", fontSize: 11.5 }}>
                  {line.text}
                </Text>
              </View>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}

export function StackTrace({ props }: { props: Props }) {
  const { theme, openFile } = useUiRuntime();
  const parsed = useMemo(() => readTrace(props.trace), [props.trace]);
  const title = optionalText(props.title);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { trace } = parsed;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.statusDanger,
        backgroundColor: theme.colors.surface2,
        padding: 12,
        gap: 10,
      }}
    >
      {title ? (
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{title}</Text>
      ) : null}
      {trace.sections.map((sec, sIdx) => (
        <View key={sIdx} style={{ gap: 6 }}>
          <Text selectable style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "700", fontFamily: "monospace" }}>
            {sec.type ? `${sec.type}: ${sec.message}` : sec.message}
          </Text>
          <View style={{ gap: 4 }}>
            {sec.frames.slice(0, 12).map((frame, fIdx) => {
              const path = sourcePath(frame);
              return (
                <Pressable
                  key={fIdx}
                  onPress={() => {
                    if (path && openFile) void openFile(path, frame.location?.line ?? undefined);
                  }}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 4,
                    backgroundColor: frame.app ? theme.colors.surface1 : "transparent",
                  }}
                >
                  <Text
                    selectable
                    style={{
                      color: frame.app ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontFamily: "monospace",
                      fontSize: 11.5,
                    }}
                  >
                    {frame.text}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ))}
    </View>
  );
}

function findingStatusMeta(status: FindingStatus, isZh: boolean): { label: string; tone: Tone } {
  switch (status) {
    case "fixed":
      return { label: isZh ? "已修复" : "Fixed", tone: "good" };
    case "confirmed":
      return { label: isZh ? "已确认" : "Confirmed", tone: "good" };
    case "deferred":
      return { label: isZh ? "已延期" : "Deferred", tone: "info" };
    case "rejected":
      return { label: isZh ? "已驳回" : "Rejected", tone: "neutral" };
    case "wontfix":
      return { label: isZh ? "不修复" : "Won't fix", tone: "neutral" };
    default:
      return { label: isZh ? "待修复" : "Open", tone: "warn" };
  }
}

function FindingStatusBadge({ label, tone }: { label: string; tone: Tone }) {
  const { theme } = useUiRuntime();
  const { color, dotSize, ...boxStyle } = genUiBadgeStyle(theme.colors, tone, true);
  return (
    <View
      style={{
        alignSelf: "flex-start",
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        ...boxStyle,
      }}
    >
      <View style={{ width: dotSize, height: dotSize, borderRadius: dotSize / 2, backgroundColor: color }} />
      <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

const FINDING_SEVERITY_ZH: Readonly<Record<Severity, string>> = {
  critical: "严重",
  high: "高",
  medium: "中",
  low: "低",
  info: "提示",
};

const FINDING_LINT_ZH: Readonly<Record<Severity, string>> = {
  critical: "致命",
  high: "错误",
  medium: "警告",
  low: "提示",
  info: "信息",
};

function localizedSeverityLabel(severity: Severity, scale: SeverityScale): string {
  if (scale === "priority") return severityLabel(severity, scale);
  return scale === "lint" ? FINDING_LINT_ZH[severity] : FINDING_SEVERITY_ZH[severity];
}

function localizedStatusCountText(entry: StatusCount, isReview: boolean): string {
  switch (entry.status) {
    case "open":
      return `${entry.count} 项待处理`;
    case "deferred": {
      const m = /^(\d+)\s+deferred to (.+)$/.exec(entry.text);
      return m ? `${entry.count} 项已延期至 ${m[2]}` : `${entry.count} 项已延期`;
    }
    case "fixed":
      return isReview ? `${entry.count} 项已修复待确认` : `已修复 ${entry.count} 项`;
    case "confirmed":
      return `${entry.count} 项已确认`;
    case "rejected":
      return `${entry.count} 项已驳回`;
    case "wontfix":
      return `${entry.count} 项不修复`;
  }
}

function localizedVerdictHeadline(report: FindingsReport): { text: string; tone: VerdictTone } | null {
  const verdict = report.review?.verdict;
  if (verdict == null) return null;
  const labelMap: Record<string, string> = {
    ship: "可放行",
    "fix-required": "需修复",
    blocked: "已阻塞",
  };
  const label = labelMap[verdict.kind] ?? verdict.text;
  const open = report.findings.filter(needsFix);
  const awaiting = report.findings.filter((item) => item.status === "fixed").length;
  const severities: readonly Severity[] = ["critical", "high", "medium", "low", "info"];
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const item of open) counts[item.severity]++;
  const openText =
    open.length === 0
      ? "无待处理项"
      : `${severities
          .filter((s) => counts[s] > 0)
          .map((s) => `${counts[s]} 项${localizedSeverityLabel(s, report.scale)}`)
          .join("、")}待处理`;
  const text = `${label}：${openText}${awaiting === 0 ? "" : ` · ${awaiting} 项待确认`}`;
  const tone: VerdictTone = counts.critical + counts.high > 0 ? "bad" : open.length + awaiting > 0 ? "warn" : "good";
  return { text, tone };
}

function localizedStatusSentence(item: Finding): string {
  const revision = item.revision === null ? "" : `（提交 ${item.revision}）`;
  const checker = item.by ?? item.owner;
  let base: string;
  switch (item.status ?? "open") {
    case "open":
      base = item.owner === null ? "待处理" : `待处理（负责人：${item.owner}）`;
      break;
    case "deferred":
      base = `已延期至 ${item.owner ?? "其他负责人"}`;
      break;
    case "fixed":
      base = `已由 ${item.owner ?? "负责人"} 修复${revision}，尚待复审确认`;
      break;
    case "confirmed":
      base = `已由 ${item.by ?? "复审员"} 确认修复${revision}`;
      break;
    case "rejected":
      base = `已由 ${checker ?? "负责人"} 驳回`;
      break;
    case "wontfix":
      base = `不修复${checker === null ? "" : `（${checker}）`}`;
      break;
  }
  const round =
    item.round === null ? "" : ` · ${/^\d+$/.test(item.round) ? `第 ${item.round} 轮` : item.round}`;
  return `${base}${round}`;
}

export function Findings({ props }: { props: Props }) {
  const { theme, run, openFile, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const toast = useToast();
  const parsed = useMemo(() => readFindings(props.items), [props.items]);
  const title = optionalText(props.title);
  const feedback = useItemFeedback(`findings:${propsKey(props.items)}`, {
    comments: props.comments === true,
    editable: props.editable === true,
  });
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { report } = parsed;
  const sorted = sortFindings(report.findings);
  const indexOfItem = new Map(report.findings.map((item, idx) => [item, idx]));
  // Only findings that still need a fix get fix buttons: a fixed, confirmed, rejected or won't-fix item is done.
  const open = sorted.filter(needsFix);
  const lifecycle = hasLifecycle(report.findings);
  const counts = statusCounts(report.findings);
  const verdict = isZh ? localizedVerdictHeadline(report) : verdictHeadline(report);
  const heading =
    title ??
    (report.review?.subject
      ? (isZh ? `${report.review.subject} 审查` : `${report.review.subject} review`)
      : (isZh ? `共 ${report.findings.length} 项问题` : `${report.findings.length} finding${report.findings.length === 1 ? "" : "s"}`));

  return (
    <View style={{ gap: 8 }}>
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
            {heading}
          </Text>
          {open.length > 1 ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                const msg = fixAllMessage(open, report.scale, undefined, report.review?.subject ?? null);
                if (msg) void run([{ kind: "action", type: "send", text: msg }]);
              }}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: 6,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: 11.5, fontWeight: "600" }}>
                {isZh
                  ? (open.length < report.findings.length ? `修复全部 ${open.length} 项待处理` : "全部修复")
                  : (open.length < report.findings.length ? `Fix all ${open.length} open` : "Fix all")}
              </Text>
            </Pressable>
          ) : null}
        </View>
        {verdict || counts.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
            {verdict ? <FindingStatusBadge label={verdict.text} tone={verdict.tone} /> : null}
            {!verdict
              ? counts.map((entry) => {
                  const meta = findingStatusMeta(entry.status, isZh);
                  const badgeLabel = isZh
                    ? localizedStatusCountText(entry, Boolean(report.review))
                    : entry.status === "fixed" && !report.review
                      ? `${entry.count} fixed`
                      : entry.text;
                  return <FindingStatusBadge key={entry.status} label={badgeLabel} tone={meta.tone} />;
                })
              : null}
          </View>
        ) : null}
      </View>
      {sorted.map((item, sortedIdx) => {
        const idx = indexOfItem.get(item) ?? sortedIdx;
        const loc = findingLocation(item);
        const original = { title: item.title, detail: item.detail ?? "" };
        const shown = feedback.fields(idx, original);
        const actionable = needsFix(item);
        const isFixed = item.status === "fixed" || item.status === "confirmed";
        const sevTone: Tone =
          item.severity === "critical" || item.severity === "high"
            ? "bad"
            : item.severity === "medium"
              ? "warn"
              : item.severity === "low"
                ? "info"
                : "neutral";
        const stripeColor = isFixed
          ? theme.colors.statusSuccess
          : actionable
            ? toneColor(theme, sevTone)
            : theme.colors.border;
        const statusMeta = lifecycle || item.status !== null ? findingStatusMeta(item.status ?? "open", isZh) : null;
        const codeFixText =
          item.fix?.kind === "patch"
            ? item.fix.patch
            : item.fix?.kind === "code"
              ? item.fix.code
              : null;
        const proposalFixText =
          item.fix?.kind === "proposal"
            ? item.fix.text
            : item.fix?.kind === "edits" && item.fixNote
              ? item.fixNote
              : null;
        const fixHeading = isFixed
          ? (isZh ? "已修复" : "Fixed")
          : item.fix?.kind === "patch"
            ? (isZh ? "修复补丁" : "Patch")
            : (isZh ? "建议修复" : "Suggested fix");
        return (
          <View
            key={idx}
            style={{
              borderRadius: GENUI_INNER_RADIUS,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              borderLeftWidth: 3,
              borderLeftColor: stripeColor,
              backgroundColor: theme.colors.surface2,
              padding: 10,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
              <Text selectable style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
                {shown.title}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 4 }}>
                {statusMeta ? <FindingStatusBadge label={statusMeta.label} tone={statusMeta.tone} /> : null}
                <FindingStatusBadge
                  label={isZh ? localizedSeverityLabel(item.severity, report.scale) : severityLabel(item.severity, report.scale).toUpperCase()}
                  tone={actionable ? sevTone : "neutral"}
                />
              </View>
            </View>
            {loc ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  if (item.file && openFile) void openFile(item.file, item.line ?? undefined);
                }}
                style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4 }}
              >
                <Icon name="FileText" size={12} color={theme.colors.accent} />
                <Text style={{ color: theme.colors.accent, fontFamily: "monospace", fontSize: 11.5 }}>
                  {loc}
                </Text>
              </Pressable>
            ) : null}
            {shown.detail ? (
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12.5, lineHeight: 18 }}>
                <InlineMarkdown text={shown.detail} theme={theme} />
              </Text>
            ) : null}
            {item.evidence ? (
              <View
                style={{
                  borderRadius: 6,
                  borderLeftWidth: 2,
                  borderLeftColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                }}
              >
                <Text
                  selectable
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontFamily: "monospace",
                    fontSize: GENUI_CODE_FONT_SIZE,
                    lineHeight: GENUI_CODE_LINE_HEIGHT,
                  }}
                >
                  {item.evidence}
                </Text>
              </View>
            ) : null}
            {codeFixText !== null ? (
              <View
                style={{
                  borderRadius: 6,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: isFixed ? withAlpha(theme.colors.statusSuccess, 0.35) : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  overflow: "hidden",
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderBottomWidth: StyleSheet.hairlineWidth,
                    borderBottomColor: theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: isFixed ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                      fontSize: 11,
                      fontWeight: "600",
                    }}
                  >
                    {fixHeading}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={6}
                    onPress={() => {
                      void copyToClipboard(codeFixText).then(
                        () => toast.show(isZh ? "已复制" : "Copied", { variant: "success" }),
                        () => toast.error(isZh ? "复制失败" : "Could not copy"),
                      );
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
                      {isZh ? "复制" : "Copy"}
                    </Text>
                  </Pressable>
                </View>
                <ScrollView horizontal nestedScrollEnabled style={{ width: "100%", minWidth: 0 }}>
                  <Text
                    selectable
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      color: theme.colors.foreground,
                      fontFamily: "monospace",
                      fontSize: GENUI_CODE_FONT_SIZE,
                      lineHeight: GENUI_CODE_LINE_HEIGHT,
                    }}
                  >
                    {codeFixText}
                  </Text>
                </ScrollView>
              </View>
            ) : proposalFixText !== null ? (
              <View
                style={{
                  borderRadius: 6,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: isFixed ? withAlpha(theme.colors.statusSuccess, 0.35) : theme.colors.border,
                  backgroundColor: isFixed ? withAlpha(theme.colors.statusSuccess, 0.08) : theme.colors.surface1,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  gap: 2,
                }}
              >
                <Text
                  style={{
                    color: isFixed ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                    fontSize: 11,
                    fontWeight: "600",
                  }}
                >
                  {fixHeading}
                </Text>
                <Text selectable style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 18 }}>
                  <InlineMarkdown text={proposalFixText} theme={theme} />
                </Text>
              </View>
            ) : null}
            {item.note ? (
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, lineHeight: 17 }}>
                <InlineMarkdown text={item.note} theme={theme} />
              </Text>
            ) : null}
            {lifecycle ? (
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: "500",
                  color: actionable
                    ? theme.colors.foreground
                    : isFixed
                      ? theme.colors.statusSuccess
                      : isResolved(item)
                        ? theme.colors.foregroundMuted
                        : theme.colors.statusWarning,
                }}
              >
                {isZh ? localizedStatusSentence(item) : statusSentence(item)}
              </Text>
            ) : null}
            {feedback.controls(
              idx,
              `finding "${item.title}"`,
              original,
              actionable ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    const msg = fixThisMessage(item);
                    void run([{ kind: "action", type: "send", text: msg }]);
                  }}
                  style={{
                    alignSelf: "flex-start",
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 6,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 11.5, fontWeight: "500" }}>
                    {isZh ? "修复此项" : "Fix this"}
                  </Text>
                </Pressable>
              ) : undefined,
            )}
          </View>
        );
      })}
    </View>
  );
}

const COVERAGE_UNIT_ZH: Readonly<Record<string, string>> = {
  line: "行",
  lines: "行",
  statement: "语句",
  statements: "语句",
  branch: "分支",
  branches: "分支",
  function: "函数",
  functions: "函数",
};

export function Coverage({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const parsed = useMemo(() => readCoverage(props.report), [props.report]);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { report } = parsed;
  const totalRatio = headline(report.total, report.unit);
  const totalPct = covPercent(totalRatio);

  return (
    <View style={{ gap: 8 }}>
      {totalPct !== null ? (
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {isZh ? `总${COVERAGE_UNIT_ZH[report.unit] ?? report.unit}覆盖率` : `Total ${report.unit} coverage`}
          </Text>
          <Text
            style={{
              color: toneColor(theme, coverageTone(totalPct)),
              fontSize: 15,
              fontWeight: "700",
            }}
          >
            {formatCovPercent(totalPct)} ({totalRatio?.covered}/{totalRatio?.total})
          </Text>
        </View>
      ) : null}
      <View
        style={{
          borderRadius: 8,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          overflow: "hidden",
        }}
      >
        {report.files.slice(0, 25).map((file, idx) => {
          const ratio = headline(file, report.unit);
          const pct = covPercent(ratio) ?? 0;
          return (
            <View
              key={file.path}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                borderTopColor: theme.colors.border,
                gap: 3,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12, flex: 1 }}>
                  {file.path}
                </Text>
                <Text style={{ color: toneColor(theme, coverageTone(pct)), fontSize: 12, fontWeight: "600" }}>
                  {formatCovPercent(pct)}
                </Text>
              </View>
              {file.uncovered && file.uncovered.length > 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
                  {isZh ? "未覆盖行：" : "Uncovered lines: "}{file.uncovered.slice(0, 6).map(rangeLabel).join(", ")}
                </Text>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}

const OUTDATED_GROUP_ZH: Readonly<Record<OutdatedGroupKey, string>> = {
  major: "大版本更新",
  minor: "小版本更新",
  patch: "补丁更新",
  prerelease: "预发布更新",
  missing: "缺失依赖",
  other: "其他更新",
};

const VULN_SEVERITY_ZH: Readonly<Record<string, string>> = {
  critical: "严重",
  high: "高",
  moderate: "中",
  medium: "中",
  low: "低",
  info: "提示",
};

export function Dependencies({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const parsed = useMemo(() => readDependencies(props.report), [props.report]);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { report } = parsed;
  const groups = groupOutdated(report.outdated);

  return (
    <View style={{ gap: 10 }}>
      {report.vulnerable.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12.5, fontWeight: "600" }}>
            {isZh ? `安全漏洞（${report.vulnerable.length}）` : `Vulnerabilities (${report.vulnerable.length})`}
          </Text>
          {report.vulnerable.map((v, idx) => (
            <View
              key={idx}
              style={{
                padding: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.statusDanger,
                gap: 2,
              }}
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
                  {v.name}
                </Text>
                <Text style={{ color: theme.colors.statusDanger, fontSize: 11, fontWeight: "700" }}>
                  {isZh ? (VULN_SEVERITY_ZH[v.severity.toLowerCase()] ?? v.severity) : v.severity}
                </Text>
              </View>
              {v.advisories[0]?.title ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                  {v.advisories[0].title}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      ) : null}
      {groups.map((group) => (
        <View key={group.key} style={{ gap: 4 }}>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11.5,
              fontWeight: "600",
              textTransform: isZh ? "none" : "uppercase",
            }}
          >
            {isZh ? `${OUTDATED_GROUP_ZH[group.key] ?? group.key}（${group.packages.length}）` : `${group.key} updates (${group.packages.length})`}
          </Text>
          <View
            style={{
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              overflow: "hidden",
            }}
          >
            {group.packages.map((pkg, idx) => (
              <View
                key={pkg.name}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12 }}>
                  {pkg.name}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontFamily: "monospace", fontSize: 12 }}>
                  {pkg.current} → <Text style={{ color: theme.colors.accent }}>{pkg.latest}</Text>
                </Text>
              </View>
            ))}
          </View>
        </View>
      ))}
    </View>
  );
}

const PIPELINE_COUNT_ZH: Readonly<Record<PipelineStatus, string>> = {
  failure: "项失败",
  in_progress: "项运行中",
  queued: "项排队中",
  cancelled: "项已取消",
  success: "项通过",
  neutral: "项中性",
  skipped: "项跳过",
};

const PIPELINE_STATUS_ORDER: readonly PipelineStatus[] = [
  "failure",
  "in_progress",
  "queued",
  "cancelled",
  "success",
  "neutral",
  "skipped",
];

function localizedJobCounts(counts: Readonly<Record<PipelineStatus, number>>): string {
  const parts = PIPELINE_STATUS_ORDER.filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${PIPELINE_COUNT_ZH[s]}`);
  return parts.length === 0 ? "无任务" : parts.join(" · ");
}

export function Pipeline({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const parsed = useMemo(() => readPipeline(props.run), [props.run]);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { run } = parsed;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        padding: 10,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {run.title ?? run.name ?? (isZh ? "流水线" : "Pipeline")}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
          {isZh ? localizedJobCounts(run.counts) : jobCountsText(run.counts)}
        </Text>
      </View>
      {run.stages.map((stage, sIdx) => (
        <View key={sIdx} style={{ gap: 4 }}>
          {stage.name ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, fontWeight: "600" }}>
              {stage.name}
            </Text>
          ) : null}
          {stage.jobs.map((job, jIdx) => {
            const color =
              job.status === "success"
                ? theme.colors.statusSuccess
                : job.status === "failure"
                  ? theme.colors.statusDanger
                  : job.status === "in_progress"
                    ? theme.colors.accent
                    : theme.colors.foregroundMuted;
            return (
              <View
                key={jIdx}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                  <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color }} />
                  {job.url ? (
                    <ExternalLink href={job.url}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 12.5 }}>{job.name}</Text>
                    </ExternalLink>
                  ) : (
                    <Text style={{ color: theme.colors.foreground, fontSize: 12.5 }}>{job.name}</Text>
                  )}
                </View>
                {job.ms !== null ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                    {formatElapsed(job.ms)}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ))}
    </View>
  );
}

export function Benchmark({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const unit = optionalText(props.unit);
  const parsed = useMemo(() => readBenchmark(props.results, unit), [props.results, unit]);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { report } = parsed;

  if (report.kind === "compare") {
    return (
      <View
        style={{
          borderRadius: 8,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          overflow: "hidden",
        }}
      >
        {report.rows.map((row, idx) => {
          const color =
            row.verdict === "better"
              ? theme.colors.statusSuccess
              : row.verdict === "worse"
                ? theme.colors.statusDanger
                : theme.colors.foregroundMuted;
          return (
            <View
              key={idx}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                borderTopColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 12.5, flex: 1 }}>{row.name}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: "monospace" }}>
                {formatAmount(row.before, row.unit)} → {formatAmount(row.after, row.unit)}{" "}
                {row.percent !== null ? (
                  <Text style={{ color, fontWeight: "600" }}>({formatPerfPercent(row.percent)})</Text>
                ) : null}
              </Text>
            </View>
          );
        })}
      </View>
    );
  }

  if (report.kind === "runs") {
    return (
      <View style={{ gap: 8 }}>
        {report.groups.map((group, gIdx) => (
          <View
            key={gIdx}
            style={{
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              overflow: "hidden",
            }}
          >
            {group.runs.map((run, rIdx) => (
              <View
                key={rIdx}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  borderTopWidth: rIdx === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12.5, flex: 1 }}>{run.name}</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: "monospace" }}>
                  {formatAmount(run.mean, report.unit)}{" "}
                  {run.ratio > 1 ? `(${formatRatio(run.ratio, run.ratioStddev)}×)` : "(fastest)"}
                </Text>
              </View>
            ))}
          </View>
        ))}
      </View>
    );
  }

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        overflow: "hidden",
      }}
    >
      {report.runs.map((run, idx) => (
        <View
          key={idx}
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12.5 }}>{run.name}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: "monospace" }}>
            {Object.entries(run.values)
              .map(([k, v]) => `${k}: ${v}`)
              .join(" · ")}
          </Text>
        </View>
      ))}
    </View>
  );
}

export function Waterfall({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const unit = optionalText(props.unit);
  const parsed = useMemo(() => readWaterfall(props.spans, unit), [props.spans, unit]);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { waterfall } = parsed;
  const total = Math.max(1, waterfall.total);

  return (
    <View style={{ gap: 6 }}>
      {waterfall.spans.slice(0, 40).map((span) => {
        const leftPct = Math.min(95, Math.max(0, (span.start / total) * 100));
        const widthPct = Math.min(100 - leftPct, Math.max(2, ((span.end - span.start) / total) * 100));
        return (
          <View key={span.index} style={{ gap: 2 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foreground,
                  fontSize: 12,
                  paddingLeft: span.depth * 10,
                  flex: 1,
                }}
              >
                {span.name}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, fontFamily: "monospace" }}>
                {formatMs(span.end - span.start)}
              </Text>
            </View>
            <View style={{ height: 7, borderRadius: 3.5, backgroundColor: theme.colors.surface2 }}>
              <View
                style={{
                  marginLeft: `${leftPct}%`,
                  width: `${widthPct}%`,
                  height: "100%",
                  borderRadius: 3.5,
                  backgroundColor: theme.colors.accent,
                }}
              />
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function Treemap({ props }: { props: Props }) {
  const { theme } = useUiRuntime();
  const unit = optionalText(props.unit);
  const parsed = useMemo(() => readTreemap(props.items, unit), [props.items, unit]);
  const [focusPath, setFocusPath] = useState("");
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { treemap } = parsed;
  const current = findNode(treemap.root, focusPath) ?? treemap.root;
  const crumbs = trail(treemap.root, current.path);
  const { nodes } = visibleChildren(current, 16);
  const total = Math.max(1, current.value);

  return (
    <View style={{ gap: 8 }}>
      {crumbs.length > 1 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
          {crumbs.map((c, idx) => (
            <Pressable key={c.path} onPress={() => setFocusPath(c.path)}>
              <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
                {c.name || "root"}
                {idx < crumbs.length - 1 ? " / " : ""}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      <View style={{ gap: 6 }}>
        {nodes.map((node) => {
          const pct = Math.round((node.value / total) * 100);
          return (
            <Pressable
              key={node.path}
              onPress={() => {
                if (node.children.length > 0) setFocusPath(node.path);
              }}
              style={{
                padding: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
                gap: 4,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
                <Text style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12 }}>
                  {node.name}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {formatAmount(node.value, treemap.unit)} ({pct}%)
                </Text>
              </View>
              <View style={{ height: 6, borderRadius: 3, backgroundColor: theme.colors.surface1 }}>
                <View
                  style={{
                    width: `${Math.max(2, pct)}%`,
                    height: "100%",
                    borderRadius: 3,
                    backgroundColor: theme.colors.accent,
                  }}
                />
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function localizedTestCounts(counts: Readonly<Record<TestStatus, number>>): string {
  const parts: string[] = [];
  if (counts.failed > 0) parts.push(`${counts.failed} 项失败`);
  if (counts.passed > 0) parts.push(`${counts.passed} 项通过`);
  if (counts.skipped > 0) parts.push(`${counts.skipped} 项跳过`);
  return parts.length === 0 ? "无测试" : parts.join(" · ");
}

export function Tests({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const parsed = useMemo(() => readTestRun(props.results), [props.results]);
  const title = optionalText(props.title);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { run } = parsed;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        padding: 10,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {title ?? (isZh ? "测试结果" : "Test results")}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? localizedTestCounts(run.counts) : countsText(run.counts)}
          {run.ms !== null ? ` · ${formatDuration(run.ms)}` : ""}
        </Text>
      </View>
      <View style={{ gap: 4 }}>
        {run.tests.slice(0, 30).map((tc, idx) => {
          const color =
            tc.status === "passed"
              ? theme.colors.statusSuccess
              : tc.status === "failed"
                ? theme.colors.statusDanger
                : theme.colors.foregroundMuted;
          return (
            <View
              key={idx}
              style={{
                padding: 8,
                borderRadius: 6,
                backgroundColor: theme.colors.surface1,
                gap: 4,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}>
                <View style={{ flexDirection: "row", gap: 6, flex: 1 }}>
                  <View style={{ paddingTop: 1 }}>
                    <Icon name={tc.status === "passed" ? "CircleCheck" : tc.status === "failed" ? "CircleX" : "Circle"} size={13} color={color} />
                  </View>
                  <Text style={{ color: theme.colors.foreground, fontSize: 12.5, flex: 1 }}>{tc.name}</Text>
                </View>
                {tc.ms !== null ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                    {formatDuration(tc.ms)}
                  </Text>
                ) : null}
              </View>
              {tc.message ? (
                <Text
                  selectable
                  style={{ color: theme.colors.statusDanger, fontFamily: "monospace", fontSize: 11.5 }}
                >
                  {tc.message}
                </Text>
              ) : null}
            </View>
          );
        })}
      </View>
    </View>
  );
}

function localizedJsonSizeText(value: Value): string {
  if (typeof value !== "object" || value === null) return "";
  const isArr = Array.isArray(value);
  const count = isArr ? value.length : Object.keys(value).length;
  return isArr ? `${count} 项` : `${count} 个键`;
}

export function Json({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const toast = useToast();
  const root = props.value ?? null;
  const label = optionalText(props.label);
  const initial = useMemo(() => [...defaultOpen(root)], [root]);
  const [openIds, setOpenIds] = usePersistedState<string[]>(
    `json:${propsKey(root)}`,
    initial,
    (v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null),
  );
  const openSet = useMemo(() => new Set(["$", ...openIds]), [openIds]);
  const rows = useMemo(
    () => visibleJsonRows(root, (id) => openSet.has(id), () => CHILD_PAGE),
    [root, openSet],
  );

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
          justifyContent: "space-between",
          alignItems: "center",
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
          {label ?? "JSON"} · {isZh ? localizedJsonSizeText(root) : sizeText(root)}
        </Text>
        <Pressable
          onPress={() => {
            void copyToClipboard(formatJsonCopy(root)).then(
              () => toast.show(isZh ? "已复制 JSON" : "Copied JSON", { variant: "success" }),
              () => toast.error(isZh ? "复制失败" : "Could not copy"),
            );
          }}
        >
          <Icon name="Copy" size={13} color={theme.colors.foregroundMuted} />
        </Pressable>
      </View>
      <View style={{ paddingVertical: 6 }}>
        {rows.slice(0, 80).map((row) => {
          if (row.type === "more") {
            return (
              <Text
                key={row.id}
                style={{
                  paddingLeft: 10 + row.depth * 14,
                  color: theme.colors.foregroundMuted,
                  fontSize: 11.5,
                }}
              >
                {isZh ? `… 还有 ${row.remaining} 项` : `… ${row.remaining} more`}
              </Text>
            );
          }
          const expandable = row.children > 0;
          const isOpen = openSet.has(row.id);
          return (
            <Pressable
              key={row.id}
              onPress={() => {
                if (!expandable) return;
                setOpenIds((prev) =>
                  prev.includes(row.id) ? prev.filter((x) => x !== row.id) : [...prev, row.id],
                );
              }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: 10 + row.depth * 14,
                paddingRight: 10,
                paddingVertical: 3,
                gap: 6,
              }}
            >
              {expandable ? (
                <Icon
                  name={isOpen ? "ChevronDown" : "ChevronRight"}
                  size={12}
                  color={theme.colors.foregroundMuted}
                />
              ) : (
                <View style={{ width: 12 }} />
              )}
              {row.key !== null ? (
                <Text style={{ color: theme.colors.accent, fontFamily: "monospace", fontSize: 12 }}>
                  {String(row.key)}:
                </Text>
              ) : null}
              <Text
                selectable
                numberOfLines={1}
                style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12, flex: 1 }}
              >
                {expandable ? (isZh ? localizedJsonSizeText(row.value) : sizeText(row.value)) : JSON.stringify(row.value)}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
