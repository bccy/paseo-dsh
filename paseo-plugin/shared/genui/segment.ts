import type { PluginTimelineItem } from "@getpaseo/plugin";
import { findFences } from "./fallback";

export const GENUI_BLOCK_KIND = "genui-block";
export const GENUI_TEXT_KIND = "genui-text";
export const DSH_ASSISTANT_STREAM_KIND = "dsh-assistant-stream";

export type GenUiLanguage = "ui" | "app";
export type GenUiMessagePhase = "streaming" | "complete";

export type MessageSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "fence";
      readonly language: GenUiLanguage;
      readonly code: string;
      readonly complete: boolean;
      readonly fenceIndex: number;
    };

export type AssistantGenUiSegment =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly phase: GenUiMessagePhase;
      readonly segmentIndex: number;
      readonly messageId?: string;
    }
  | {
      readonly kind: "fence";
      readonly language: GenUiLanguage;
      readonly code: string;
      readonly complete: boolean;
      readonly fenceIndex: number;
      readonly phase: GenUiMessagePhase;
      readonly segmentIndex: number;
      readonly messageId?: string;
    };

export interface SplitAssistantGenUiOptions {
  readonly messageId?: string;
  /**
   * Timeline renderer kind used for ordinary prose segments between GenUI blocks.
   * Defaults to `"dsh-assistant-stream"` so prose keeps the 15px ink-bloom streaming
   * pipeline without flicker; pass `GENUI_TEXT_KIND` for standalone/legacy compatibility.
   */
  readonly textKind?: string;
  readonly textVersion?: number;
}

const GENUI_FENCE_CANDIDATE_RE = /(?:^|\r?\n)[ \t]*(?:`{3,}|~{3,})\s*(?:ui|app)(?:\s|$)/i;

/**
 * O(1)-fast negative precheck so pure-text assistant messages pay zero line-split
 * or fence-parser allocation cost on every streaming chunk.
 */
export function hasGenUiFenceCandidate(text: string): boolean {
  if (text.length < 5) return false;
  if (!text.includes("```") && !text.includes("~~~")) return false;
  return GENUI_FENCE_CANDIDATE_RE.test(text);
}

export function segmentMessage(text: string, _phase: GenUiMessagePhase): MessageSegment[] {
  if (!hasGenUiFenceCandidate(text)) return [{ kind: "text", text }];

  const lines = text.split("\n");
  const allFences = findFences(lines);
  const uiFences = allFences.filter((fence) => fence.language === "ui" || fence.language === "app");
  if (uiFences.length === 0) return [{ kind: "text", text }];

  const segments: MessageSegment[] = [];
  let cursor = 0;
  let fenceIndex = 0;
  for (const fence of uiFences) {
    if (fence.open > cursor) {
      const prose = lines.slice(cursor, fence.open).join("\n").trim();
      if (prose !== "") segments.push({ kind: "text", text: prose });
    }
    const language: GenUiLanguage = fence.language === "app" ? "app" : "ui";
    segments.push({
      kind: "fence",
      language,
      code: fence.body,
      complete: fence.closed,
      fenceIndex: fenceIndex++,
    });
    cursor = fence.close + 1;
  }
  if (cursor < lines.length) {
    const tail = lines.slice(cursor).join("\n").trim();
    if (tail !== "") segments.push({ kind: "text", text: tail });
  }
  return segments;
}

/**
 * Splits an `assistant_message` containing ```` ```ui ```` or ```` ```app ````
 * blocks into an ordered array of prose and GenUI segments for seamless
 * co-rendering with `dsh-assistant-stream`.
 *
 * Returns `null` immediately for pure-text messages (zero fence parsing overhead).
 */
export function splitAssistantGenUiSegments(
  text: string,
  phase: GenUiMessagePhase,
  messageId?: string,
): AssistantGenUiSegment[] | null {
  if (!hasGenUiFenceCandidate(text)) return null;
  const raw = segmentMessage(text, phase);
  if (!raw.some((segment) => segment.kind === "fence")) return null;

  return raw.map((segment, segmentIndex): AssistantGenUiSegment => {
    if (segment.kind === "fence") {
      return {
        kind: "fence",
        language: segment.language,
        code: segment.code,
        complete: segment.complete,
        fenceIndex: segment.fenceIndex,
        phase,
        segmentIndex,
        ...(messageId ? { messageId } : {}),
      };
    }
    const textMessageId = messageId ? `${messageId}:t${segmentIndex}` : undefined;
    return {
      kind: "text",
      text: segment.text,
      phase,
      segmentIndex,
      ...(textMessageId ? { messageId: textMessageId } : {}),
    };
  });
}

/**
 * Projects a GenUI-bearing assistant message into Paseo timeline items,
 * routing prose segments to `dsh-assistant-stream` (by default) and UI/App
 * segments to `genui-block`.
 *
 * Returns `undefined` for messages without any ```` ```ui ```` / ```` ```app ```` fence.
 */
export function splitAssistantGenUiTimeline(
  text: string,
  phase: GenUiMessagePhase,
  options: SplitAssistantGenUiOptions = {},
): { items: PluginTimelineItem[] } | undefined {
  const segments = splitAssistantGenUiSegments(text, phase, options.messageId);
  if (segments === null) return undefined;

  const textKind = options.textKind ?? DSH_ASSISTANT_STREAM_KIND;
  const textVersion = options.textVersion ?? 1;
  const items: PluginTimelineItem[] = [];

  for (const segment of segments) {
    if (segment.kind === "fence") {
      items.push({
        type: "plugin",
        kind: GENUI_BLOCK_KIND,
        version: 1,
        data: {
          language: segment.language,
          code: segment.code,
          complete: segment.complete,
          fenceIndex: segment.fenceIndex,
          phase: segment.phase,
          ...(segment.messageId ? { messageId: segment.messageId } : {}),
        },
      });
    } else {
      items.push({
        type: "plugin",
        kind: textKind,
        version: textVersion,
        data: {
          text: segment.text,
          phase: segment.phase,
          ...(segment.messageId ? { messageId: segment.messageId } : {}),
        },
      });
    }
  }
  return { items };
}

/** Legacy/upstream-compatible helper emitting `genui-text` for prose segments. */
export function splitTimelineMessage(
  text: string,
  phase: GenUiMessagePhase,
  messageId?: string,
): { items: PluginTimelineItem[] } | undefined {
  return splitAssistantGenUiTimeline(text, phase, {
    messageId,
    textKind: GENUI_TEXT_KIND,
  });
}
