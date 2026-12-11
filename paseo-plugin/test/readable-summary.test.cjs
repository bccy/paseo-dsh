"use strict";

require("./register-typescript.cjs");

const test = require("node:test");
const assert = require("node:assert/strict");

const { toolCallData, isOpaqueId, firstReadableLine } = require("../client/tool-call-data.ts");
const { setLocale } = require("../client/locale.ts");

test("isOpaqueId distinguishes machine IDs from short readable labels", () => {
  assert.equal(isOpaqueId("c2dd13e4-58d7-4622-96d6-79faa845898b"), true);
  assert.equal(isOpaqueId("agent_c2dd13e4-58d7-4622-96d6-79faa845898b"), true);
  assert.equal(isOpaqueId("0123456789abcdef0123456789abcdef"), true);
  assert.equal(isOpaqueId("01ARZ3NDEKTSV4RRFFQ69G5FAV"), true);

  assert.equal(isOpaqueId("agent-123"), false);
  assert.equal(isOpaqueId("sess-1"), false);
  assert.equal(isOpaqueId("host-1"), false);
  assert.equal(isOpaqueId("Reviewer"), false);
  assert.equal(isOpaqueId("构建监控"), false);
  assert.equal(isOpaqueId(""), false);
});

test("firstReadableLine extracts first non-empty line and clips surrogate-safely", () => {
  assert.equal(firstReadableLine("\n  \n  第一行   带空格 \n第二行"), "第一行 带空格");
  const emojiLong = "测".repeat(119) + "😀尾";
  const clipped = firstReadableLine(emojiLong, 120);
  assert.equal(clipped.endsWith("…"), true);
  // Must not leave an unpaired high surrogate before the ellipsis.
  const beforeEllipsis = clipped.charCodeAt(clipped.length - 2);
  assert.equal(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff, false);
});

test("agent_message rows replace opaque UUID senders with readable message previews", () => {
  setLocale("zh-CN");
  const uuid = "c2dd13e4-58d7-4622-96d6-79faa845898b";
  const msg = "Linux dsh-paseo 最终版（ee2164f）热重载完成（exit=0），日志：\n/tmp/reload.log";

  const row = toolCallData(
    {
      name: "agent_message",
      status: "completed",
      detail: { type: "plain_text", text: msg, icon: "bot" },
      agentMessage: { event: "message", sender: { id: uuid }, text: msg },
    },
    "complete",
  );
  assert.equal(row.label, "收到消息");
  assert.equal(row.summary, "Linux dsh-paseo 最终版（ee2164f）热重载完成（exit=0），日志：");
  assert.equal(row.body, msg);

  const titled = toolCallData(
    {
      name: "agent_message",
      status: "completed",
      detail: { type: "plain_text", text: msg, icon: "bot" },
      agentMessage: { event: "message", sender: { id: uuid, title: "热重载哨兵" }, text: msg },
    },
    "complete",
  );
  assert.equal(titled.summary, "热重载哨兵");

  const uuidTitle = toolCallData(
    {
      name: "agent_message",
      status: "completed",
      detail: { type: "plain_text", text: msg, icon: "bot" },
      agentMessage: { event: "message", sender: { id: uuid, title: uuid }, text: msg },
    },
    "complete",
  );
  assert.equal(uuidTitle.summary, "Linux dsh-paseo 最终版（ee2164f）热重载完成（exit=0），日志：");
});

test("Paseo 0.18+ plain_text agent notification rows replace UUID labels with readable previews", () => {
  setLocale("zh-CN");
  const uuid = "c2dd13e4-58d7-4622-96d6-79faa845898b";
  for (const [name, expectedLabel] of [
    ["agent_finished", "智能体已完成"],
    ["agent_errored", "智能体出错"],
    ["agent_needs_permission", "智能体需要授权"],
    ["agent_closed", "智能体已关闭"],
  ]) {
    const row = toolCallData(
      {
        name,
        status: "completed",
        detail: { type: "plain_text", icon: "bot", label: uuid, text: "\n打包完成，产物已同步" },
      },
      "complete",
    );
    assert.equal(row.label, expectedLabel);
    assert.equal(row.summary, "打包完成，产物已同步");
  }

  const named = toolCallData(
    {
      name: "agent_finished",
      status: "completed",
      detail: { type: "plain_text", icon: "bot", label: "iOS 打包助手", text: "done" },
    },
    "complete",
  );
  assert.equal(named.summary, "iOS 打包助手");
});

test("L1 fieldSummary skips opaque UUIDs in favor of readable input/result fields", () => {
  setLocale("zh-CN");
  const uuid = "c2dd13e4-58d7-4622-96d6-79faa845898b";
  const wsUuid = "11111111-2222-4333-8444-555555555555";

  const promptRow = toolCallData(
    {
      name: "mcp__paseo__send_agent_prompt",
      status: "completed",
      detail: {
        type: "unknown",
        input: { agentId: uuid, behavior: "queue", prompt: "请帮我检查热重载日志\n第二行详情" },
        output: '{"deliveryStatus":"queued"}',
      },
    },
    "complete",
  );
  assert.equal(promptRow.summary, "请帮我检查热重载日志");
  assert.equal(promptRow.fields?.args[0]?.value, uuid);

  const createRow = toolCallData(
    {
      name: "mcp__paseo__create_agent",
      status: "completed",
      detail: {
        type: "unknown",
        input: { workspaceId: wsUuid, title: "后端日志排查", initialPrompt: "检查报错" },
        output: JSON.stringify({ id: uuid }),
      },
    },
    "complete",
  );
  assert.equal(createRow.summary, "后端日志排查");

  const statusRow = toolCallData(
    {
      name: "mcp__paseo__get_agent_status",
      status: "completed",
      detail: {
        type: "unknown",
        input: { agentId: uuid },
        output: JSON.stringify({ snapshot: { id: uuid, title: "主控助手", status: "idle" } }),
      },
    },
    "complete",
  );
  assert.equal(statusRow.summary, "主控助手");

  const inFlightUuidOnly = toolCallData(
    {
      name: "mcp__paseo__get_agent_status",
      status: "running",
      detail: { type: "unknown", input: { agentId: uuid }, output: null },
    },
    "streaming",
  );
  assert.equal(inFlightUuidOnly.summary, "");
  assert.equal(inFlightUuidOnly.fields?.args[0]?.value, uuid);
});

test("send_message and remote_send_message promote message preview when target id is a UUID", () => {
  setLocale("zh-CN");
  const uuid = "851a7c1e-e899-4a4e-9b3f-000000000000";

  const subSend = toolCallData(
    {
      name: "send_message",
      status: "completed",
      detail: {
        type: "unknown",
        input: { agent_id: uuid, message: "请先核对构建产物\n再回复结论" },
        output: `message delivered to agent ${uuid}`,
      },
    },
    "complete",
  );
  assert.equal(subSend.summary, "请先核对构建产物");
  assert.equal(subSend.fields?.args[0]?.value, uuid);

  const remoteSend = toolCallData(
    {
      name: "remote_send_message",
      status: "completed",
      detail: {
        type: "unknown",
        input: {
          hostId: "host-1",
          backend: "harness",
          workspaceId: "ws-1",
          sessionId: uuid,
          operationId: "op-1",
          message: "跑一下离线回归测试",
        },
        output: '{"accepted":true}',
      },
    },
    "complete",
  );
  assert.equal(remoteSend.summary, "跑一下离线回归测试");
});

test("Antigravity proxied Paseo MCP shell rows omit opaque UUID hex fragments when title is absent", () => {
  setLocale("zh-CN");
  const uuid = "c2dd13e4-58d7-4622-96d6-79faa845898b";

  const sendRow = toolCallData(
    {
      name: "call_mcp_tool",
      status: "completed",
      detail: {
        type: "shell",
        command: "MCP Tool send_agent_prompt",
        output: JSON.stringify({ agentId: uuid, deliveryStatus: "queued", status: "idle" }),
      },
    },
    "complete",
  );
  assert.equal(sendRow.summary, "已送达");

  const sendTitledRow = toolCallData(
    {
      name: "call_mcp_tool",
      status: "completed",
      detail: {
        type: "shell",
        command: "MCP Tool send_agent_prompt",
        output: JSON.stringify({ agentId: uuid, title: "热重载哨兵", deliveryStatus: "steered" }),
      },
    },
    "complete",
  );
  assert.equal(sendTitledRow.summary, "热重载哨兵 · 已插话");

  const activityRow = toolCallData(
    {
      name: "call_mcp_tool",
      status: "completed",
      detail: {
        type: "shell",
        command: "MCP Tool get_agent_activity",
        output: JSON.stringify({ agentId: uuid, updateCount: 3 }),
      },
    },
    "complete",
  );
  assert.equal(activityRow.summary, "3 条");

  const statusRow = toolCallData(
    {
      name: "call_mcp_tool",
      status: "completed",
      detail: {
        type: "shell",
        command: "MCP Tool get_agent_status",
        output: JSON.stringify({ snapshot: { id: uuid, status: "running" } }),
      },
    },
    "complete",
  );
  assert.equal(statusRow.summary, "running");

  const cancelRow = toolCallData(
    {
      name: "call_mcp_tool",
      status: "completed",
      detail: {
        type: "shell",
        command: "MCP Tool cancel_agent",
        output: JSON.stringify({ agentId: uuid }),
      },
    },
    "complete",
  );
  assert.equal(cancelRow.summary, "");
});
