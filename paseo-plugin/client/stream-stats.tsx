import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Fragment, useEffect, useRef, useState } from "react";
import { Pressable, Text, View, type TextStyle } from "react-native";
import { z } from "zod";
import { normalizeRowTimestamp, yieldRowPulse } from "./newest";
import { hasRecentLiveActivity } from "./row-cascade";
import { RowEntrance } from "./row-entrance";

export const streamStatsSchema = z.object({
  firstTokenMs: z.number().optional(),
  tokensPerSecond: z.number().optional(),
  outputTokens: z.number().optional(),
  inputTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  contextUsed: z.number().optional(),
  contextMax: z.number().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  thinkingOption: z.string().optional(),
  toolCalls: z.number().optional(),
  toolMs: z.number().optional(),
  turns: z.number().optional(),
  steps: z.number().optional(),
  sessionTokens: z.number().optional(),
  cacheHit: z.number().optional(),
});

type StreamStats = z.infer<typeof streamStatsSchema>;

function formatLatency(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatNumber(value: number): string {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function contextRatio(data: StreamStats): number | undefined {
  if (data.contextUsed === undefined || data.contextMax === undefined || data.contextMax <= 0) {
    return undefined;
  }
  return Math.max(0, Math.min(1, data.contextUsed / data.contextMax));
}

function contextLine(data: StreamStats): string | undefined {
  const ratio = contextRatio(data);
  if (ratio === undefined) return undefined;
  const filled = Math.round(ratio * 10);
  const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
  return `上下文  ${formatNumber(data.contextUsed ?? 0)} / ${formatNumber(data.contextMax ?? 0)}  ${bar}  ${Math.round(ratio * 100)}%`;
}

function tokensLine(data: StreamStats): string | undefined {
  const parts: string[] = [];
  if (data.inputTokens !== undefined) parts.push(`输入 ${formatNumber(data.inputTokens)}`);
  if (data.cachedInputTokens !== undefined) parts.push(`缓存 ${formatNumber(data.cachedInputTokens)}`);
  if (data.outputTokens !== undefined) parts.push(`输出 ${formatNumber(data.outputTokens)}`);
  return parts.length === 0 ? undefined : `Tokens  ${parts.join(" · ")}`;
}

function sessionTokensLine(data: StreamStats): string | undefined {
  if (data.sessionTokens === undefined || data.sessionTokens <= 0) return undefined;
  return `会话累计  ${formatNumber(data.sessionTokens)} tokens`;
}

function routeLine(data: StreamStats): string | undefined {
  if (data.provider === undefined && data.model === undefined) return undefined;
  const route = [data.provider, data.model].filter((part) => part !== undefined).join(" / ");
  return `路由  ${route}${data.thinkingOption === undefined ? "" : ` · 思考 ${data.thinkingOption}`}`;
}

function toolsLine(data: StreamStats): string | undefined {
  if (data.toolCalls === undefined || data.toolCalls <= 0) return undefined;
  const duration = data.toolMs === undefined ? "" : ` · ${formatLatency(data.toolMs)}`;
  return `工具  ${data.toolCalls} 次${duration}`;
}

/** One compact line under an answer; tap to expand the full picture. */
function StreamStatsRow({ agentId, timestamp, item, theme, layout }: PluginTimelineItemProps<StreamStats>) {
  const [open, setOpen] = useState(false);
  const liveAtMountRef = useRef<boolean | null>(null);
  if (liveAtMountRef.current === null) {
    liveAtMountRef.current = hasRecentLiveActivity(agentId);
  }
  useEffect(() => {
    if (liveAtMountRef.current) {
      yieldRowPulse(agentId, normalizeRowTimestamp(timestamp));
    }
  }, [agentId, timestamp]);
  const data = item.data;
  const fontSize = layout.compact ? 10 : 11;
  const muted = theme.colors.foregroundMuted;
  // `fontVariant` is mutable in React Native's own `TextStyle` (this repo type-checks
  // against the installed package, not upstream's local stub), and a readonly
  // tuple is not assignable to it.
  const base: TextStyle = { color: muted, fontSize, fontVariant: ["tabular-nums"] };

  const ratio = contextRatio(data);
  const segments: Array<{ text: string; color: string }> = [];
  if (data.turns !== undefined && data.steps !== undefined) {
    segments.push({ text: `${data.turns} 轮 ${data.steps} 步`, color: muted });
  }
  if (data.firstTokenMs !== undefined) {
    segments.push({ text: `首字 ${formatLatency(data.firstTokenMs)}`, color: muted });
  }
  if (data.tokensPerSecond !== undefined) {
    segments.push({ text: `${Math.round(data.tokensPerSecond)} tok/s`, color: muted });
  }
  if (ratio !== undefined) {
    segments.push({ text: `上下文 ${Math.round(ratio * 100)}%`, color: muted });
  }
  if (data.cacheHit !== undefined) {
    segments.push({ text: `缓存命中 ${Math.round(data.cacheHit * 100)}%`, color: muted });
  }
  if (segments.length === 0) return null;

  const details = [
    contextLine(data),
    tokensLine(data),
    sessionTokensLine(data),
    routeLine(data),
    toolsLine(data),
  ].filter(
    (line): line is string => line !== undefined,
  );
  const rowKey = `stream-stats:${normalizeRowTimestamp(timestamp)}:${data.turns ?? ""}:${data.steps ?? ""}:${data.outputTokens ?? ""}`;

  return (
    <RowEntrance
      agentId={agentId}
      timestamp={timestamp}
      rowKey={rowKey}
      liveHint={liveAtMountRef.current}
      durationMs={380}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={open ? "收起回答统计" : "展开回答统计"}
        onPress={() => setOpen((value) => !value)}
        style={{ alignSelf: "flex-start", marginTop: 0, marginBottom: 0, paddingLeft: 2 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
          {segments.map((segment, index) => (
            <Fragment key={segment.text}>
              {index > 0 ? <Text style={base}> · </Text> : null}
              <Text style={{ ...base, color: segment.color }}>{segment.text}</Text>
            </Fragment>
          ))}
          <Text style={base}>{open ? " ▴" : " ▾"}</Text>
        </View>
        {open ? (
          <View style={{ marginTop: 2, gap: 1 }}>
            {details.map((line) => (
              <Text key={line} style={base}>
                {line}
              </Text>
            ))}
          </View>
        ) : null}
      </Pressable>
    </RowEntrance>
  );
}

export function contributeStreamStats(client: PluginClientContext) {
  client.addTimelineRenderer({
    kind: "dsh-stream-stats",
    version: 1,
    schema: streamStatsSchema,
    Component: StreamStatsRow,
  });
  return () => {};
}
