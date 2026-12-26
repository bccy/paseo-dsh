/**
 * Pure classification for timeline items that the plugin draws through its
 * unified error notice: host `error` items, English/error `notification` items
 * and `[System Error]` / standalone English error assistant messages.
 *
 * Kept free of React Native and `@getpaseo/plugin` imports so offline Node
 * tests can exercise every boundary directly.
 *
 * @module dsh-paseo/client/error-timeline
 */
import {
  isStandaloneEnglishErrorMessage,
  isSystemErrorMessage,
  needsErrorTranslation,
} from "../shared/error-translate";

export type ErrorNoticeLevel = "info" | "warning" | "error";
export type ErrorNoticeOrigin = "error" | "notification" | "system";

export type ErrorNoticeData = {
  readonly level: ErrorNoticeLevel;
  readonly message: string;
  readonly origin: ErrorNoticeOrigin;
};

/**
 * Decide whether an `assistant_message` should be replaced by an error notice.
 *
 * `[System Error]` messages are always intercepted (Paseo's own failed-turn
 * marker, in both live and history phases). Other assistant text is only
 * intercepted once complete and only when the whole message is a standalone
 * English provider error, so ordinary English prose and code blocks keep the
 * host renderer.
 */
export function assistantErrorNotice(
  message: string,
  phase: "streaming" | "complete",
): ErrorNoticeData | undefined {
  if (isSystemErrorMessage(message)) {
    return { level: "error", message, origin: "system" };
  }
  if (phase !== "complete" || !isStandaloneEnglishErrorMessage(message)) return undefined;
  return { level: "error", message, origin: "system" };
}

/** Host `error` timeline items always become an error notice. */
export function timelineErrorNotice(message: string): ErrorNoticeData {
  return { level: "error", message, origin: "error" };
}

/**
 * English/error notifications become error notices; already-Chinese info and
 * warning notices (e.g. the rewind canary) keep the host's own renderer.
 */
export function notificationErrorNotice(
  level: ErrorNoticeLevel,
  message: string,
): ErrorNoticeData | undefined {
  if (level === "error" || needsErrorTranslation(message)) {
    return { level, message, origin: "notification" };
  }
  return undefined;
}
