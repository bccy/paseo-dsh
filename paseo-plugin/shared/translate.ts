/**
 * Shared RPC contract for automatic Chinese translation of English
 * reasoning/thinking rows (`InlineThinking`).
 *
 * Strictly runtime-neutral (`@getpaseo/plugin` + `zod` only; zero `node:*`
 * imports, Hermes/React Native safe).
 *
 * @module dsh-paseo/shared/translate
 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import {
  MAX_CACHE_LOOKUP_BATCH,
  MAX_TRANSLATE_CONTEXT_HINT_LENGTH,
  MAX_TRANSLATE_TEXT_LENGTH,
} from "./translate-text";
export {
  MAX_CACHE_LOOKUP_BATCH,
  MAX_TRANSLATE_CONTEXT_HINT_LENGTH,
  MAX_TRANSLATE_TEXT_LENGTH,
  buildTranslationContextHint,
  isBareCodeText,
  needsChineseTranslation,
  normalizeContextHint,
  splitTranslationChunks,
  type TranslationChunkPlan,
} from "./translate-text";

export const translateThinkingRpc = defineRpc({
  name: "thinking.translate",
  input: z
    .object({
      text: z.string().min(1).max(MAX_TRANSLATE_TEXT_LENGTH),
      target: z.enum(["zh-CN"]).default("zh-CN"),
      contextHint: z.string().max(MAX_TRANSLATE_CONTEXT_HINT_LENGTH).optional(),
    })
    .strict(),
  output: z.object({
    translated: z.string(),
    cached: z.boolean(),
    provider: z.string(),
  }),
});

export const thinkingCacheLookupItemSchema = z.discriminatedUnion("hit", [
  z.object({
    hit: z.literal(true),
    translated: z.string().max(MAX_TRANSLATE_TEXT_LENGTH * 2),
    skipped: z.boolean(),
  }),
  z.object({
    hit: z.literal(false),
  }),
]);
export type ThinkingCacheLookupItem = z.infer<typeof thinkingCacheLookupItemSchema>;

export const lookupThinkingCacheRpc = defineRpc({
  name: "thinking.lookup_cache",
  input: z
    .object({
      texts: z
        .array(z.string().min(1).max(MAX_TRANSLATE_TEXT_LENGTH))
        .min(1)
        .max(MAX_CACHE_LOOKUP_BATCH),
      target: z.enum(["zh-CN"]).default("zh-CN"),
      contextHints: z
        .array(z.string().max(MAX_TRANSLATE_CONTEXT_HINT_LENGTH).nullable())
        .max(MAX_CACHE_LOOKUP_BATCH)
        .optional(),
    })
    .strict()
    .refine(
      (data) => data.contextHints === undefined || data.contextHints.length === data.texts.length,
      { message: "contextHints length must match texts length" },
    ),
  output: z.object({
    results: z.array(thinkingCacheLookupItemSchema).max(MAX_CACHE_LOOKUP_BATCH),
  }),
});

export const translateToolLabelRpc = defineRpc({
  name: "tool-label.translate",
  input: z
    .object({
      cacheKey: z.string().min(1).max(200),
      server: z.string().max(100).default(""),
      tool: z.string().min(1).max(160),
      target: z.enum(["zh-CN"]).default("zh-CN"),
    })
    .strict(),
  output: z.object({
    translated: z.string(),
    cached: z.boolean(),
    provider: z.string(),
  }),
});

export const translateCommandSummaryRpc = defineRpc({
  name: "command-summary.translate",
  input: z
    .object({
      mode: z.enum(["command", "description"]),
      text: z.string().min(1).max(600),
      target: z.enum(["zh-CN"]).default("zh-CN"),
    })
    .strict(),
  output: z.object({
    translated: z.string(),
    cached: z.boolean(),
    provider: z.string(),
  }),
});

/**
 * Runtime error translation (tool failures, host error/notification rows and
 * standalone English system-error assistant messages) across every provider.
 * The server strips credentials, normalizes volatile entities into
 * placeholders and translates with the configured fast model; the original
 * error text never leaves the client for rendering.
 */
export const translateErrorRpc = defineRpc({
  name: "error.translate",
  input: z
    .object({
      text: z.string().min(1).max(4000),
      target: z.enum(["zh-CN"]).default("zh-CN"),
    })
    .strict(),
  output: z.object({
    translated: z.string(),
    cached: z.boolean(),
    provider: z.string(),
  }),
});
