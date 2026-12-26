import type { PluginTimelineTransformResult } from "@getpaseo/plugin";
import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";
import {
  COMPACT_TOOL_TIMELINE_KIND,
  SUBAGENT_LIST_TIMELINE_KIND,
  SUBAGENT_TIMELINE_KIND,
  type CompactToolCard,
  type SubagentCard,
  type SubagentCheck,
} from "../../shared/antigravity/contracts";

export type ToolCallTimelineItem = Parameters<
  PluginTimelineTransformerContribution<"tool_call">["transform"]
>[0]["item"];

export interface AntigravityTimelineTransforms {
  /**
   * Transforms Antigravity-specific tool calls (`invoke_subagent`, `swarm`, `schedule`,
   * `run_workflow`, `send_message`) BEFORE `dsh-inline-tool` runs, returning `undefined`
   * for every other tool (`manage_subagents`, `update_steps`, `ask_question`, and DSH tools).
   * Native `todo` items are rendered separately by `client/todo-timeline.tsx` (`dsh-todo`)
   * with same-batch deduplication, while Paseo's native composer task pill stays untouched.
   */
  transformToolCall(item: ToolCallTimelineItem): PluginTimelineTransformResult | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const UUID_GLOBAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** agy logs live under `<home>/.gemini/antigravity-cli/brain/<conversation>/`. */
const AGY_LOG = /[/\\]brain[/\\][0-9a-f-]{36}[/\\]/i;

function extractToolOutput(output: unknown): string | null {
  if (typeof output === "string") return output.trim() || null;
  if (output && typeof output === "object" && "output" in output) {
    const inner = (output as { output?: unknown }).output;
    if (typeof inner === "string") return inner.trim() || null;
  }
  return null;
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function extractChildId(output: unknown): string {
  const text = extractToolOutput(output);
  if (text) return UUID_ANYWHERE.exec(text)?.[0] ?? "";
  if (output && typeof output === "object") {
    const id = (output as { conversationId?: unknown }).conversationId;
    if (typeof id === "string" && UUID.test(id)) return id;
  }
  return "";
}

/**
 * Parses Paseo 0.22.0+ `antigravity-provider`'s `invokeSubagentPlainTextDetail`
 * (`label` + `Role:/Type:/Model:/Workspace:` header block + prompt + optional output)
 * before the child subsession links and upgrades the item to `detail.type === "sub_agent"`.
 */
function parsePlainTextInvokeSubagent(
  label: string | undefined,
  text: string | undefined,
): { id: string; role: string | null; type: string | null; task: string } | null {
  const sections = (text ?? "")
    .split(/\n\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  let role: string | null = null;
  let typeName: string | null = null;
  let headerConsumed = false;
  if (sections.length > 0) {
    const lines = sections[0]!.split("\n");
    const isHeaderBlock = lines.every((line) => /^(?:Role|Type|Model|Workspace):\s*/.test(line));
    if (isHeaderBlock) {
      headerConsumed = true;
      for (const line of lines) {
        if (line.startsWith("Role:")) role = nonEmptyString(line.slice(5)) ?? role;
        else if (line.startsWith("Type:")) typeName = nonEmptyString(line.slice(5)) ?? typeName;
      }
    }
  }
  const rest = headerConsumed ? sections.slice(1) : sections;
  const outputId = UUID_ANYWHERE.exec(text ?? "")?.[0] ?? "";
  const promptParts = rest.filter((section) => !section.startsWith("Created the following subagent:"));
  const task = promptParts.join("\n\n").trim();
  const cleanLabel = nonEmptyString(label?.replace(/\s*\([^)]+\)\s*$/, ""));
  if (!role && !typeName && !task && !cleanLabel) return null;
  return {
    id: outputId,
    role: role ?? cleanLabel,
    type: typeName,
    task: cut(task, 600),
  };
}

function parseJsonOutput(output: unknown): unknown {
  const text = extractToolOutput(output);
  if (text) {
    try {
      return JSON.parse(text);
    } catch {
      const objStart = text.indexOf("{");
      const arrStart = text.indexOf("[");
      const useArray = arrStart >= 0 && (objStart < 0 || arrStart < objStart);
      const start = useArray ? arrStart : objStart;
      const end = useArray ? text.lastIndexOf("]") : text.lastIndexOf("}");
      if (start >= 0 && end > start) {
        try {
          return JSON.parse(text.slice(start, end + 1));
        } catch {
          return null;
        }
      }
      return null;
    }
  }
  if (output && typeof output === "object") return output;
  return null;
}

function normalizeSwarmState(state: string): string {
  const value = state.trim().toLowerCase();
  if (value === "working" || value === "running" || value === "active") return "running";
  if (value === "waiting" || value === "idle" || value === "mentions" || value === "all") return "idle";
  if (value === "killed" || value === "stopped" || value === "canceled" || value === "cancelled") return "stopped";
  if (value === "done" || value === "completed" || value === "finished") return "done";
  if (value === "failed" || value === "error") return "failed";
  return value || "idle";
}

function extractSwarmWorkerItem(entry: unknown): { id: string; name: string | null } | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as {
    conversation_id?: unknown;
    conversationId?: unknown;
    id?: unknown;
    name?: unknown;
    role?: unknown;
  };
  const id =
    nonEmptyString(record.conversation_id) ??
    nonEmptyString(record.conversationId) ??
    nonEmptyString(record.id);
  if (!id || !UUID.test(id)) return null;
  const rawName = nonEmptyString(record.name) ?? nonEmptyString(record.role);
  const name = rawName && rawName !== "worker" && rawName !== "coordinator" ? rawName : null;
  return { id, name };
}

function parseSwarmAddOutput(output: unknown): Array<{ id: string; name: string | null }> {
  const workers: Array<{ id: string; name: string | null }> = [];
  const seen = new Set<string>();
  const push = (entry: { id: string; name: string | null } | null) => {
    if (!entry || seen.has(entry.id)) return;
    seen.add(entry.id);
    workers.push(entry);
  };

  const parsed = parseJsonOutput(output);
  if (Array.isArray(parsed)) {
    for (const item of parsed) push(extractSwarmWorkerItem(item));
  } else if (parsed && typeof parsed === "object") {
    const record = parsed as {
      workers?: unknown;
      members?: unknown;
      added?: unknown;
      results?: unknown;
    };
    push(extractSwarmWorkerItem(record));
    for (const list of [record.workers, record.members, record.added, record.results]) {
      if (Array.isArray(list)) {
        for (const item of list) push(extractSwarmWorkerItem(item));
      } else if (list && typeof list === "object") {
        for (const [memberName, memberValue] of Object.entries(list as Record<string, unknown>)) {
          if (memberName === "coordinator") continue;
          const extracted = extractSwarmWorkerItem(memberValue);
          if (extracted) push({ id: extracted.id, name: extracted.name ?? memberName });
        }
      }
    }
  }

  if (workers.length === 0) {
    const text = extractToolOutput(output);
    if (text) {
      for (const id of text.match(UUID_GLOBAL) ?? []) {
        push({ id, name: null });
      }
    }
  }

  return workers;
}

function swarmStatusStates(output: unknown): { states: SubagentCheck["states"]; title: string | null } {
  const parsed = parseJsonOutput(output);
  if (!parsed || typeof parsed !== "object") return { states: [], title: null };
  const record = parsed as { title?: unknown; members?: unknown };
  const title = nonEmptyString(record.title);
  const states: SubagentCheck["states"] = [];

  const pushEntry = (fallbackName: string | null, item: unknown) => {
    if (!item || typeof item !== "object") return;
    const member = item as {
      name?: unknown;
      role?: unknown;
      conversation_id?: unknown;
      conversationId?: unknown;
      id?: unknown;
      state?: unknown;
      status?: unknown;
      wake_mode?: unknown;
      killed?: unknown;
      phase?: unknown;
    };
    const name = nonEmptyString(member.name) ?? fallbackName;
    const role = nonEmptyString(member.role);
    if (name === "coordinator" || role === "coordinator") return;
    const id =
      nonEmptyString(member.conversation_id) ??
      nonEmptyString(member.conversationId) ??
      nonEmptyString(member.id) ??
      name;
    if (!id) return;
    let rawState = nonEmptyString(member.state) ?? nonEmptyString(member.status) ?? nonEmptyString(member.wake_mode);
    if (member.killed === true || nonEmptyString(member.phase)?.toUpperCase() === "KILLED") {
      rawState = "killed";
    }
    states.push({
      id,
      role: name ?? role,
      state: rawState ? normalizeSwarmState(rawState) : "idle",
    });
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) pushEntry(null, item);
  } else if (Array.isArray(record.members)) {
    for (const item of record.members) pushEntry(null, item);
  } else if (record.members && typeof record.members === "object") {
    for (const [memberName, memberValue] of Object.entries(record.members as Record<string, unknown>)) {
      pushEntry(memberName, memberValue);
    }
  }

  return { states, title };
}

function swarmKillStates(input: Record<string, unknown>, output: unknown): SubagentCheck["states"] {
  const parsed = parseJsonOutput(output);
  const outRecord = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as { name?: unknown; conversation_id?: unknown; conversationId?: unknown; killed?: unknown })
    : null;
  const name = nonEmptyString(input.name) ?? nonEmptyString(outRecord?.name);
  const convId = nonEmptyString(outRecord?.conversation_id) ?? nonEmptyString(outRecord?.conversationId);
  if (Array.isArray(outRecord?.killed)) {
    const entries = outRecord.killed
      .map((item) => nonEmptyString(item))
      .filter((item): item is string => Boolean(item))
      .map((workerName) => ({ id: workerName, role: workerName, state: "stopped" }));
    if (entries.length > 0) return entries;
  }
  if (!name) return [];
  return [{ id: convId ?? name, role: name, state: "stopped" }];
}

/**
 * Antigravity's own timeline transforms:
 * - `invoke_subagent` becomes a compact live subagent card (whose "Full view" button jumps to Paseo's native `paseo/subagent` panel);
 * - `swarm` (`add`, `kill`, `status`, `title`, `model`) becomes worker cards or status/check rows;
 * - `schedule` / `run_workflow` / `send_message` become compact tool rows.
 *
 * `manage_subagents`, `ask_question`, and DSH tools fall through to `dsh-inline-tool`.
 *
 * Exported as a factory so `index.client.tsx` can run `transformToolCall` deterministically
 * BEFORE `dsh-inline-tool` inside a single `tool_call` transformer.
 */
export function createAntigravityTimelineTransforms(): AntigravityTimelineTransforms {
  function transformToolCall(item: ToolCallTimelineItem): PluginTimelineTransformResult | undefined {
    const status = item.status;
    if (item.name === "invoke_subagent" && item.detail.type === "sub_agent") {
      const detail = item.detail;
      const childId = detail.childSessionId && UUID.test(detail.childSessionId) ? detail.childSessionId : "";
      // Only agy's subagents (empty log from Paseo 0.22.0 antigravity-provider or agy brain log).
      if (detail.log && !AGY_LOG.test(detail.log)) return undefined;
      const data: SubagentCard = {
        id: childId,
        role: detail.subAgentType ?? null,
        type: detail.subAgentType ?? null,
        origin: "subagent",
        task: cut((detail.description ?? "").trim(), 600),
        ...subagentErrorFields(item.error, status),
        status,
      };
      return { items: [{ type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data }] };
    }
    if (item.name === "invoke_subagent" && item.detail.type === "plain_text") {
      const parsed = parsePlainTextInvokeSubagent(item.detail.label, item.detail.text);
      if (!parsed) return undefined;
      const data: SubagentCard = {
        id: parsed.id,
        role: parsed.role,
        type: parsed.type,
        origin: "subagent",
        task: parsed.task,
        ...subagentErrorFields(item.error, status),
        status,
      };
      return { items: [{ type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data }] };
    }
    if (item.name === "invoke_subagent" && item.detail.type === "unknown") {
      const input = item.detail.input as { Prompt?: unknown; Role?: unknown; TypeName?: unknown } | null;
      if (!input || typeof input !== "object") return undefined;
      const prompt = typeof input.Prompt === "string" ? input.Prompt.trim() : "";
      const role = typeof input.Role === "string" && input.Role.trim() ? input.Role.trim() : null;
      const typeName = typeof input.TypeName === "string" && input.TypeName.trim() ? input.TypeName.trim() : null;
      if (!prompt && !role && !typeName) return undefined;
      const data: SubagentCard = {
        id: extractChildId(item.detail.output),
        role,
        type: typeName,
        origin: "subagent",
        task: cut(prompt, 600),
        ...subagentErrorFields(item.error, status),
        status,
      };
      return { items: [{ type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data }] };
    }
    if (item.name === "swarm" && item.detail.type === "unknown") {
      const input = (item.detail.input && typeof item.detail.input === "object"
        ? item.detail.input
        : null) as Record<string, unknown> | null;
      const action = nonEmptyString(input?.action);
      if (!action || !input) return undefined;

      if (action === "add") {
        const baseName = nonEmptyString(input.name);
        const brief = typeof input.brief === "string" ? input.brief.trim() : "";
        const tasks = Array.isArray(input.tasks)
          ? input.tasks.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
          : [];
        const spawned = parseSwarmAddOutput(item.detail.output);
        if (spawned.length > 0) {
          return {
            items: spawned.map((worker, index) => {
              const role =
                worker.name ?? (spawned.length > 1 && baseName ? `${baseName}-${index + 1}` : baseName);
              const sliceTask = tasks[index]?.trim();
              const taskText = sliceTask ? (brief ? `${brief} — ${sliceTask}` : sliceTask) : brief;
              const data: SubagentCard = {
                id: worker.id,
                role,
                type: "swarm",
                origin: "swarm",
                task: cut(taskText, 600),
                ...subagentErrorFields(item.error, status),
                status,
              };
              return { type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data };
            }),
          };
        }
        const data: SubagentCard = {
          id: "",
          role: baseName,
          type: "swarm",
          origin: "swarm",
          task: cut(brief || tasks[0] || "", 600),
          ...subagentErrorFields(item.error, status),
          status,
        };
        return { items: [{ type: "plugin", kind: SUBAGENT_TIMELINE_KIND, version: 1, data }] };
      }

      if (action === "status") {
        const { states, title } = swarmStatusStates(item.detail.output);
        const data: SubagentCheck = { action: "swarm:status", states, title, status };
        return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
      }

      if (action === "kill") {
        const states = swarmKillStates(input, item.detail.output);
        const data: SubagentCheck = { action: "swarm:kill", states, title: null, status };
        return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
      }

      if (action === "title") {
        const parsed = parseJsonOutput(item.detail.output);
        const outTitle =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? nonEmptyString((parsed as { title?: unknown }).title)
            : null;
        const title = nonEmptyString(input.title) ?? outTitle;
        const data: SubagentCheck = { action: "swarm:title", states: [], title, status };
        return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
      }

      if (action === "model") {
        const parsed = parseJsonOutput(item.detail.output);
        const outRecord =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as { name?: unknown; model?: unknown; model_display_name?: unknown })
            : null;
        const workerName = nonEmptyString(input.name) ?? nonEmptyString(outRecord?.name);
        const model =
          nonEmptyString(outRecord?.model_display_name) ??
          nonEmptyString(input.model) ??
          nonEmptyString(outRecord?.model);
        const title = workerName && model ? `${workerName} · ${model}` : (model ?? workerName ?? null);
        const data: SubagentCheck = { action: "swarm:model", states: [], title, status };
        return { items: [{ type: "plugin", kind: SUBAGENT_LIST_TIMELINE_KIND, version: 1, data }] };
      }

      return undefined;
    }
    if (
      (item.name === "schedule" || item.name === "run_workflow" || item.name === "send_message") &&
      item.detail.type === "unknown"
    ) {
      const data = buildCompactTool(
        item.name,
        item.detail.input,
        item.detail.output,
        status,
        toolErrorText(item.error),
      );
      if (!data) return undefined;
      return { items: [{ type: "plugin", kind: COMPACT_TOOL_TIMELINE_KIND, version: 1, data }] };
    }
    return undefined;
  }

  return {
    transformToolCall,
  };
}

function compactOneLine(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/**
 * Strictly recognizes Antigravity's PascalCase `schedule`, `run_workflow`, and `send_message` inputs.
 * Returns `null` for non-matching parameter shapes so DSH and other providers' tools remain unaltered.
 */
function buildCompactTool(
  name: string,
  input: unknown,
  output: unknown,
  status: CompactToolCard["status"],
  error: string,
): CompactToolCard | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const rawOutput = extractToolOutput(output);
  const clippedOutput = rawOutput ? (rawOutput.trim().length > 1200 ? `${rawOutput.trim().slice(0, 1199)}…` : rawOutput.trim()) : null;
  const errorText = status === "failed" && error.trim() !== "" ? error.trim() : null;

  if (name === "schedule") {
    const prompt = typeof record.Prompt === "string" ? record.Prompt.trim() : "";
    const cron = typeof record.CronExpression === "string" ? record.CronExpression.trim() : "";
    const seconds =
      typeof record.DurationSeconds === "number" && Number.isFinite(record.DurationSeconds) && record.DurationSeconds >= 0
        ? record.DurationSeconds
        : null;
    if (!prompt || (!cron && seconds === null)) return null;
    return {
      tool: "schedule",
      variant: cron ? "cron" : "timer",
      expr: cron || `${seconds}s`,
      target: null,
      label: null,
      subtitle: compactOneLine(prompt, 100),
      detail: prompt.length > 1200 ? `${prompt.slice(0, 1199)}…` : prompt,
      output: clippedOutput,
      error: errorText,
      status,
    };
  }

  if (name === "run_workflow") {
    const scriptPath = typeof record.ScriptPath === "string" ? record.ScriptPath.trim() : "";
    const script = typeof record.Script === "string" ? record.Script.trim() : "";
    if (!scriptPath && !script) return null;
    const desc = typeof record.Description === "string" ? record.Description.trim() : "";
    const scriptName = scriptPath ? (scriptPath.split(/[/\\]/).pop() ?? scriptPath) : "";
    return {
      tool: "run_workflow",
      variant: "default",
      expr: scriptName || null,
      target: null,
      label: desc ? compactOneLine(desc, 80) : null,
      subtitle: desc && scriptName ? scriptName : null,
      detail:
        scriptPath ||
        (script ? (script.length > 1600 ? `${script.slice(0, 1599)}…` : script) : null) ||
        (desc ? (desc.length > 1000 ? `${desc.slice(0, 999)}…` : desc) : null),
      output: clippedOutput,
      error: errorText,
      status,
    };
  }

  if (name === "send_message") {
    const recipient = typeof record.Recipient === "string" ? record.Recipient.trim() : "";
    const message = typeof record.Message === "string" ? record.Message.trim() : "";
    if (!recipient || !message) return null;
    const shortTarget = UUID.test(recipient) ? recipient.slice(0, 8) : compactOneLine(recipient, 32);
    return {
      tool: "send_message",
      variant: "default",
      expr: null,
      target: shortTarget,
      label: null,
      subtitle: compactOneLine(message, 100),
      detail: message.length > 1600 ? `${message.slice(0, 1599)}…` : message,
      output: clippedOutput,
      error: errorText,
      status,
    };
  }

  return null;
}

function toolErrorText(error: unknown): string {
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message;
  }
  return typeof error === "string" ? error : "";
}

function subagentErrorFields(error: unknown, status: SubagentCard["status"]): { error?: string } {
  if (status !== "failed") return {};
  const text = toolErrorText(error).trim();
  return text === "" ? {} : { error: text };
}
