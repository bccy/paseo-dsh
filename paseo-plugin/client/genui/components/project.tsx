import { Icon } from "@getpaseo/plugin/client/ui";
import { ExternalLink } from "@getpaseo/plugin/client/ui";
import React, { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "../typography";
import { acceptanceVerdict, checkLabel, readAcceptance, verdictLine, type Check } from "../../../shared/genui/core/acceptance";
import { readCompare } from "../../../shared/genui/core/compare";
import type { EnvironmentKind } from "../../../shared/genui/core/environments";
import { formatElapsed } from "../../../shared/genui/core/pipeline";
import {
  changeTotals,
  checkCounts,
  parseChangesTarget,
  parseCommitLimit,
  parsePathFilter,
  parsePullRequestTarget,
  parseThreadIds,
  scopeLabel,
  threadStatusLabel,
  type ChangesResult,
  type ChangesScope,
  type CommitsResult,
  type EnvironmentsResult,
  type PullRequestInfo,
  type PullRequestResult,
  type PullRequestState,
  type ReviewState,
  type ThreadInfo,
  type ThreadsResult,
} from "../../../shared/genui/core/project";
import {
  chainSummary,
  mismatchText,
  readProvenance,
  type Mismatch as ProvenanceMismatch,
  type Provenance as ProvenanceData,
  type Stage as ProvenanceStage,
} from "../../../shared/genui/core/provenance";
import { analyse, countsText as werCountsText, formatWer, readTracks, type Counts as TranscriptCounts } from "../../../shared/genui/core/transcript";
import { optionalText, type Props } from "../../../shared/genui/logic/values";
import { useProjectRpc } from "../loaders";
import { ErrorLine } from "../node-renderer";
import { useUiRuntime } from "../runtime";
import { LoadedImageView } from "./content";
import { Diff } from "./data";

const CHANGES_ROWS = 50;

function localizedScopeLabel(scope: ChangesScope): string {
  switch (scope.kind) {
    case "branch": {
      const name = scope.branch ?? (scope.head === null ? "HEAD" : `分离头指针 ${scope.head}`);
      return scope.onBase ? `${name}（含未提交改动）` : `${name} 对比 ${scope.base}（含未提交改动）`;
    }
    case "uncommitted":
      return scope.unborn ? "未提交改动（尚无提交）" : "未提交改动";
    case "commit":
      return `提交 ${scope.sha.slice(0, 7)}`;
  }
}

const PR_STATE_ZH: Readonly<Record<PullRequestState, string>> = {
  open: "打开中",
  draft: "草稿",
  merged: "已合并",
  closed: "已关闭",
};

const PR_REVIEW_ZH: Readonly<Record<ReviewState, string>> = {
  approved: "已批准",
  changes_requested: "需修改",
  review_requested: "已请求评审",
  review_required: "需要评审",
  none: "无评审",
};

function localizedCheckCounts(checks: PullRequestInfo["checks"]): string {
  const parts = [
    checks.failed > 0 ? `${checks.failed} 项失败` : "",
    checks.passed > 0 ? `${checks.passed} 项通过` : "",
    checks.pending > 0 ? `${checks.pending} 项运行中` : "",
  ].filter(Boolean);
  return parts.length === 0 ? "无检查" : parts.join(" · ");
}

function localizedThreadStatus(thread: Pick<ThreadInfo, "status" | "needsInput" | "archived">): string {
  if (thread.needsInput) return "等待输入";
  switch (thread.status) {
    case "active":
      return "运行中";
    case "error":
      return "失败";
    case "idle":
      return thread.archived ? "已归档" : "空闲";
    case "pending":
      return "排队中";
    case "provisioning":
      return "准备中";
    case "starting":
      return "启动中";
    case "stopping":
      return "停止中";
    case "waiting-for-host":
      return "等待宿主机";
  }
}

const ENV_KIND_ZH: Readonly<Record<EnvironmentKind, string>> = {
  checkout: "主检出",
  worktree: "工作树",
  "managed-worktree": "托管工作树",
  personal: "个人工作区",
  folder: "本地目录",
  other: "其他环境",
};

function localizedWerCounts(counts: TranscriptCounts): string {
  const parts = [
    counts.substitutions > 0 ? `${counts.substitutions} 处误识` : null,
    counts.deletions > 0 ? `${counts.deletions} 处漏识` : null,
    counts.insertions > 0 ? `${counts.insertions} 处多识` : null,
    counts.speaker !== null && counts.speaker > 0 ? `${counts.speaker} 处说话人错配` : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? "无错误" : parts.join(" · ");
}

const PROVENANCE_STATUS_ZH: Readonly<Record<string, string>> = {
  passed: "已通过",
  failed: "失败",
  running: "运行中",
  pending: "等待中",
  skipped: "已跳过",
  verified: "已验证",
  ok: "正常",
  done: "已完成",
  deployed: "已部署",
  built: "已构建",
  unknown: "未知",
};

function localizedChainSummary(provenance: ProvenanceData): string {
  const { stages, totalMs, timed } = provenance;
  const counted = stages.filter((stage) => stage.receipt !== "skipped");
  const receipts = counted.filter((stage) => stage.receipt === "receipt").length;
  const parts = [`共 ${stages.length} 个阶段`];
  if (receipts < counted.length) parts.push(`${receipts} 个含回执`);
  if (totalMs !== null) {
    parts.push(`${formatElapsed(totalMs)}${timed < counted.length ? `（已计时 ${timed}/${counted.length}）` : ""}`);
  }
  return parts.join(" · ");
}

function localizedMismatchText(stages: readonly ProvenanceStage[], mismatch: ProvenanceMismatch): string {
  const stage = stages[mismatch.stage];
  const stageName = stage ? stage.name : `阶段 ${mismatch.stage + 1}`;
  if (mismatch.check.kind === "expected") {
    return `期望 ${mismatch.label} 为 ${mismatch.check.expected} · 阶段「${stageName}」实际为 ${mismatch.actual}`;
  }
  const from = stages[mismatch.check.stage];
  const fromName = from ? from.name : `阶段 ${mismatch.check.stage + 1}`;
  return `${mismatch.label} 发生变化：阶段「${fromName}」为 ${mismatch.check.previous} · 阶段「${stageName}」为 ${mismatch.actual}`;
}

export function Changes({ props }: { props: Props }) {
  const { theme, agentId, blockKey, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const projectRpc = useProjectRpc();
  const rawTarget = optionalText(props.target);
  const pathsKey = JSON.stringify(props.paths ?? null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const parsedPaths = useMemo(() => parsePathFilter(props.paths), [pathsKey]);
  const [state, setState] = useState<ChangesResult | null>(null);
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  // Keyed by the request so a new target or path filter starts collapsed again.
  const requestKey = `${rawTarget ?? ""}|${JSON.stringify(parsedPaths.ok ? parsedPaths.value : null)}`;
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const showAll = expandedFor === requestKey;

  useEffect(() => {
    const parsedTarget = parseChangesTarget(rawTarget);
    if (!parsedTarget.ok || !parsedPaths.ok) return;
    let live = true;
    void projectRpc
      .changes({
        agentId: agentId ?? "gallery",
        target: rawTarget,
        paths: parsedPaths.value ? [...parsedPaths.value] : null,
        blockKey,
        refresh: false,
      })
      .then((res) => {
        if (live) setState(res);
      });
    return () => {
      live = false;
    };
  }, [agentId, blockKey, parsedPaths, projectRpc, rawTarget]);

  if (!parsedPaths.ok) return <ErrorLine message={parsedPaths.error} />;
  if (state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? "正在读取变更…" : "Reading changes…"}
        </Text>
      </View>
    );
  }
  if (!state.ok) return <ErrorLine message={state.message} />;

  const totals = changeTotals(state.files);
  const patchByPath = new Map(state.patches.map((p) => [p.path, p.patch]));
  const shownFiles = showAll ? state.files : state.files.slice(0, CHANGES_ROWS);
  const hiddenFiles = state.files.length - shownFiles.length;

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
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
          {isZh ? localizedScopeLabel(state.scope) : scopeLabel(state.scope)}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontFamily: "monospace" }}>
          {isZh ? `${totals.files} 个文件 · ` : `${totals.files} files · `}
          <Text style={{ color: theme.colors.statusSuccess }}>+{totals.additions}</Text>{" "}
          <Text style={{ color: theme.colors.statusDanger }}>−{totals.deletions}</Text>
        </Text>
      </View>
      {shownFiles.map((file, idx) => {
        const patch = patchByPath.get(file.path);
        const isOpen = expandedFile === file.path;
        return (
          <View
            key={file.path}
            style={{
              borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
            }}
          >
            <Pressable
              onPress={() => setExpandedFile(isOpen ? null : file.path)}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                paddingHorizontal: 10,
                paddingVertical: 7,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontFamily: "monospace", fontSize: 12, flex: 1 }}>
                {file.path}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontFamily: "monospace", fontSize: 12 }}>
                <Text style={{ color: theme.colors.statusSuccess }}>+{file.additions}</Text>{" "}
                <Text style={{ color: theme.colors.statusDanger }}>−{file.deletions}</Text>
              </Text>
            </Pressable>
            {isOpen && patch ? (
              <View style={{ paddingHorizontal: 10, paddingBottom: 8 }}>
                <Diff props={{ patch }} />
              </View>
            ) : null}
          </View>
        );
      })}
      {hiddenFiles > 0 ? (
        <Pressable
          onPress={() => setExpandedFor(requestKey)}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderTopWidth: StyleSheet.hairlineWidth,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {isZh ? `展开其余 ${hiddenFiles} 个文件` : `Show ${hiddenFiles} more file${hiddenFiles === 1 ? "" : "s"}`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function Commits({ props }: { props: Props }) {
  const { theme, agentId, blockKey, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const projectRpc = useProjectRpc();
  const limitParsed = parseCommitLimit(props.limit);
  const [state, setState] = useState<CommitsResult | null>(null);

  useEffect(() => {
    if (!limitParsed.ok) return;
    let live = true;
    void projectRpc
      .commits({ agentId: agentId ?? "gallery", blockKey, refresh: false })
      .then((res) => {
        if (live) setState(res);
      });
    return () => {
      live = false;
    };
  }, [agentId, blockKey, limitParsed.ok, projectRpc]);

  if (!limitParsed.ok) return <ErrorLine message={limitParsed.error} />;
  if (state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? "正在读取提交记录…" : "Reading commits…"}
        </Text>
      </View>
    );
  }
  if (!state.ok) return <ErrorLine message={state.message} />;

  const commits = limitParsed.value ? state.commits.slice(0, limitParsed.value) : state.commits;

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
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
          {state.branch ?? "HEAD"} vs {state.base}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? `共 ${commits.length} 条提交` : `${commits.length} commit${commits.length === 1 ? "" : "s"}`}
        </Text>
      </View>
      {commits.map((c, idx) => (
        <View
          key={c.sha}
          style={{
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.accent, fontFamily: "monospace", fontSize: 12 }}>
            {c.shortSha}
          </Text>
          <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 12.5, flex: 1 }}>
            {c.subject}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>{c.author}</Text>
        </View>
      ))}
    </View>
  );
}

export function PullRequest({ props }: { props: Props }) {
  const { theme, agentId, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const projectRpc = useProjectRpc();
  const rawTarget = optionalText(props.target);
  const parsedTarget = parsePullRequestTarget(rawTarget);
  const [state, setState] = useState<PullRequestResult | null>(null);

  useEffect(() => {
    if (!parsePullRequestTarget(rawTarget).ok) return;
    let live = true;
    setState(null);
    void projectRpc.pullRequest({ agentId: agentId ?? "gallery", target: rawTarget }).then((res) => {
      if (live) setState(res);
    });
    return () => {
      live = false;
    };
  }, [agentId, projectRpc, rawTarget]);

  if (!parsedTarget.ok) return <ErrorLine message={parsedTarget.error} />;
  if (state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? "正在读取 Pull Request…" : "Reading pull request…"}
        </Text>
      </View>
    );
  }
  if (!state.ok) return <ErrorLine message={state.message} />;
  if (!state.pullRequest) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh
            ? `分支 ${state.branch ?? "当前分支"} 暂无打开的 Pull Request`
            : `No open pull request for ${state.branch ?? "this branch"}`}
        </Text>
      </View>
    );
  }

  const pr = state.pullRequest;
  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
        padding: 12,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
        <ExternalLink href={pr.url}>
          <Text style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: "600" }}>
            #{pr.number} {pr.title}
          </Text>
        </ExternalLink>
        <Text style={{ color: theme.colors.statusSuccess, fontSize: 11.5, fontWeight: "600" }}>
          {isZh ? (PR_STATE_ZH[pr.state] ?? pr.state) : pr.state}
        </Text>
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {isZh
          ? `${pr.headRef} → ${pr.baseRef} · 检查：${localizedCheckCounts(pr.checks)} · 评审：${PR_REVIEW_ZH[pr.review.state] ?? pr.review.state}`
          : `${pr.headRef} → ${pr.baseRef} · Checks: ${checkCounts(pr.checks)} · Review: ${pr.review.state}`}
      </Text>
    </View>
  );
}

export function Threads({ props }: { props: Props }) {
  const { theme, agentId, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const projectRpc = useProjectRpc();
  const idsKey = JSON.stringify(props.ids ?? null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const parsedIds = useMemo(() => parseThreadIds(props.ids), [idsKey]);
  const [state, setState] = useState<ThreadsResult | null>(null);

  useEffect(() => {
    if (!parsedIds.ok) return;
    let live = true;
    void projectRpc
      .threads({
        agentId: agentId ?? "gallery",
        ids: parsedIds.value ? [...parsedIds.value] : null,
      })
      .then((res) => {
        if (live) setState(res);
      });
    return () => {
      live = false;
    };
  }, [agentId, parsedIds, projectRpc]);

  if (!parsedIds.ok) return <ErrorLine message={parsedIds.error} />;
  if (state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? "正在读取子会话…" : "Reading threads…"}
        </Text>
      </View>
    );
  }
  if (!state.ok) return <ErrorLine message={state.message} />;

  return (
    <View style={{ gap: 6 }}>
      {state.threads.map((t) =>
        t.found ? (
          <View
            key={t.id}
            style={{
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              padding: 10,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
                {t.title}
              </Text>
              <Text style={{ color: theme.colors.accent, fontSize: 11.5 }}>
                {isZh ? localizedThreadStatus(t) : threadStatusLabel(t)}
              </Text>
            </View>
            {t.lastMessage ? (
              <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {t.lastMessage.text}
              </Text>
            ) : null}
          </View>
        ) : (
          <ErrorLine key={t.id} message={isZh ? `未找到子会话 ${t.id}` : `Thread ${t.id} not found`} />
        ),
      )}
    </View>
  );
}

export function Environments() {
  const { theme, agentId, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const projectRpc = useProjectRpc();
  const [state, setState] = useState<EnvironmentsResult | null>(null);

  useEffect(() => {
    let live = true;
    void projectRpc.environments({ agentId: agentId ?? "gallery" }).then((res) => {
      if (live) setState(res);
    });
    return () => {
      live = false;
    };
  }, [agentId, projectRpc]);

  if (state === null) {
    return (
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {isZh ? "正在读取工作树环境…" : "Reading environments…"}
        </Text>
      </View>
    );
  }
  if (!state.ok) return <ErrorLine message={state.message} />;

  return (
    <View style={{ gap: 6 }}>
      {state.environments.map((env) => (
        <View
          key={env.id}
          style={{
            borderRadius: 8,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            padding: 10,
            gap: 4,
          }}
        >
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {env.name ?? env.id} {env.branch ? `(${env.branch})` : ""}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
              {isZh
                ? `${ENV_KIND_ZH[env.kind] ?? env.kind} · ${env.threadCounts.live} 个活跃会话`
                : `${env.kind} · ${env.threadCounts.live} active`}
            </Text>
          </View>
          {env.path ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontFamily: "monospace", fontSize: 11.5 }}>
              {env.path}
            </Text>
          ) : null}
        </View>
      ))}
    </View>
  );
}

const ACCEPTANCE_STATUS_ZH: Readonly<Record<string, string>> = {
  passed: "已通过",
  failed: "未通过",
  blocked: "已阻塞",
  untested: "未测试",
  claimed: "仅自称",
  skipped: "已跳过",
};

function localizedAcceptanceVerdict(verdict: ReturnType<typeof acceptanceVerdict>): string {
  if (verdict.headline === "No criteria") return "暂无验收标准";
  if (verdict.headline === "Nothing required") return "无必选验收标准";
  if (verdict.headline === "Not applicable") return "不适用";
  if (verdict.headline === "Done") {
    return `已完成：全部 ${verdict.required} 项验收标准已验证`;
  }
  const title = verdict.headline === "Not done" ? "未完成" : "未充分验证";
  const extras: string[] = [];
  if (verdict.counts.failed > 0) extras.push(`${verdict.counts.failed} 项未通过`);
  if (verdict.counts.blocked > 0) extras.push(`${verdict.counts.blocked} 项已阻塞`);
  if (verdict.counts.untested > 0) extras.push(`${verdict.counts.untested} 项未测试`);
  if (verdict.counts.claimed > 0) extras.push(`${verdict.counts.claimed} 项仅自称`);
  if (verdict.counts.skipped > 0) extras.push(`${verdict.counts.skipped} 项已跳过`);
  return [`${title}：已验证 ${verdict.counts.passed} / ${verdict.required} 项`, ...extras].join(" · ");
}

function localizedCheckLabel(check: Check): string {
  if (check.notApplicable) return "不适用";
  if (!check.recorded) return "未记录结果";
  const given = check.given === null ? "" : `（${check.given}）`;
  switch (check.status) {
    case "passed":
      return check.by === null ? `已通过${given}` : `已由 ${check.by} 验证${given}`;
    case "claimed":
      return `仅自称${check.by === null ? "" : `（${check.by}）`}${given}，未经独立核验`;
    case "untested":
      return check.known ? `未测试${given}` : `未测试：“${check.given}”不是已知状态`;
    case "blocked":
      return check.needs !== null
        ? `已阻塞，需你处理${check.needs === "" ? "" : `：${check.needs}`}`
        : `已阻塞${given}`;
    default:
      return `${ACCEPTANCE_STATUS_ZH[check.status] ?? check.status}${given}`;
  }
}

export function Acceptance({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const parsed = useMemo(
    () => readAcceptance(props.criteria, props.columns),
    [props.criteria, props.columns],
  );
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { report } = parsed;
  const verdict = acceptanceVerdict(report);

  return (
    <View style={{ gap: 8 }}>
      <View
        style={{
          padding: 10,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          {isZh ? localizedAcceptanceVerdict(verdict) : verdictLine(verdict)}
        </Text>
      </View>
      <View
        style={{
          borderRadius: 8,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
          overflow: "hidden",
        }}
      >
        {report.criteria.map((crit, idx) => (
          <View
            key={idx}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
              gap: 4,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
              {crit.name}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {(crit.cells ?? [crit.own]).map((chk, cIdx) => {
                const color =
                  chk.status === "passed"
                    ? theme.colors.statusSuccess
                    : chk.status === "failed"
                      ? theme.colors.statusDanger
                      : chk.status === "claimed" || chk.status === "blocked"
                        ? theme.colors.statusWarning
                        : theme.colors.foregroundMuted;
                return (
                  <Text key={cIdx} style={{ color, fontSize: 11.5 }}>
                    {report.columns[cIdx] ? `${report.columns[cIdx]}: ` : ""}
                    {isZh ? localizedCheckLabel(chk) : checkLabel(chk)}
                  </Text>
                );
              })}
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

export function Compare({ props }: { props: Props }) {
  const { theme, compact } = useUiRuntime();
  const parsed = useMemo(() => readCompare(props.images), [props.images]);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { images } = parsed;

  return (
    <View style={{ flexDirection: compact ? "column" : "row", gap: 10 }}>
      {images.map((img, idx) => (
        <View
          key={idx}
          style={{
            flex: 1,
            borderRadius: 8,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            padding: 8,
            gap: 4,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
            {img.label}
          </Text>
          <LoadedImageView src={img.src} alt={img.label} height={180} />
        </View>
      ))}
    </View>
  );
}

export function Transcript({ props }: { props: Props }) {
  const { theme, loadAudio, playAudio, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const parsed = useMemo(() => readTracks(props.tracks), [props.tracks]);
  const audioPath = optionalText(props.audio);
  const analysis = useMemo(() => (parsed.ok ? analyse(parsed.tracks) : null), [parsed]);
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;

  return (
    <View style={{ gap: 8 }}>
      {audioPath && loadAudio && playAudio ? (
        <Pressable
          onPress={() => {
            void loadAudio(audioPath).then((res) => {
              if (res.ok) void playAudio(res.url);
            });
          }}
          style={{
            alignSelf: "flex-start",
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 6,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Icon name="Play" size={12} color={theme.colors.accentForeground} />
          <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
            {isZh ? "播放录音" : "Play recording"}
          </Text>
        </Pressable>
      ) : null}
      {parsed.tracks.map((track, idx) => {
        const comp = idx > 0 && analysis ? analysis.comparisons[idx - 1] : null;
        return (
          <View
            key={idx}
            style={{
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              padding: 10,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                {track.name}
              </Text>
              {comp ? (
                <Text style={{ color: theme.colors.accent, fontSize: 11.5 }}>
                  {comp.wer !== null ? `WER ${formatWer(comp.wer)} · ` : ""}
                  {isZh ? localizedWerCounts(comp.counts) : werCountsText(comp.counts)}
                </Text>
              ) : (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                  {isZh ? "参考轨" : "Reference"}
                </Text>
              )}
            </View>
            <Text selectable style={{ color: theme.colors.foreground, fontSize: 12.5, lineHeight: 19 }}>
              {track.words.map((w) => w.text).join(" ")}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

export function Provenance({ props }: { props: Props }) {
  const { theme, locale } = useUiRuntime();
  const isZh = locale === "zh-CN";
  const parsed = useMemo(
    () => readProvenance(props.stages, props.expected),
    [props.stages, props.expected],
  );
  if (!parsed.ok) return <ErrorLine message={parsed.error} />;
  const { provenance } = parsed;

  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
        {isZh ? localizedChainSummary(provenance) : chainSummary(provenance)}
      </Text>
      {provenance.mismatches.map((m, idx) => (
        <View
          key={idx}
          style={{
            padding: 8,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: theme.colors.statusDanger,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            {isZh ? localizedMismatchText(provenance.stages, m) : mismatchText(provenance.stages, m)}
          </Text>
        </View>
      ))}
      <View style={{ gap: 6 }}>
        {provenance.stages.map((stage, idx) => (
          <View
            key={idx}
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {idx + 1}. {stage.name}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>
                {isZh ? (PROVENANCE_STATUS_ZH[stage.status.toLowerCase()] ?? stage.status) : stage.status}
              </Text>
            </View>
            {stage.facts.length > 0 ? (
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, fontFamily: "monospace" }}>
                {stage.facts.map((f) => `${f.key}: ${f.value}`).join(" · ")}
              </Text>
            ) : null}
          </View>
        ))}
      </View>
    </View>
  );
}
