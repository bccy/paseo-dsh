import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const claudeToolSummariesSchema = z.object({
  byCallId: z.record(z.string(), z.string()),
});

export type ClaudeToolSummaries = z.infer<typeof claudeToolSummariesSchema>;

export const claudeToolSummariesRpc = defineRpc({
  name: "claude.tool_summaries",
  input: z.object({ agentId: z.string().min(1) }),
  output: claudeToolSummariesSchema,
});
