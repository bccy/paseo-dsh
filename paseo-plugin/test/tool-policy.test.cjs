require("./register-typescript.cjs");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { PROVIDER_CAPABILITIES } = require("@getpaseo/plugin/server/provider");
const { createDshProvider } = require("../server/provider.ts");
const { isPreapprovedMcpTool, modes } = require("../server/session.ts");

test("dsh modes declare explicit Paseo 0.20 permissionTier", () => {
  const byId = Object.fromEntries(modes().map((mode) => [mode.id, mode]));
  assert.equal(byId.plan?.permissionTier, "planning");
  assert.equal(byId.build?.permissionTier, "moderate");
});

test("dsh provider negotiates permission.tool_policy capability", async () => {
  assert.ok(PROVIDER_CAPABILITIES.includes("permission.tool_policy"));
  const provider = createDshProvider();
  const conn = await provider.connect({
    capabilities: [...PROVIDER_CAPABILITIES],
    emit() {},
    settings: {
      read: async () => ({ status: "ready", revision: "1", values: {} }),
      subscribe: () => () => {},
    },
    pluginId: "dsh-paseo",
  });
  try {
    assert.ok(
      conn.capabilities.includes("permission.tool_policy"),
      "connection must advertise permission.tool_policy for Paseo Hub triggers",
    );
  } finally {
    await conn.close();
  }
});

test("isPreapprovedMcpTool matches exact mcp__<server>__<tool> grants only", () => {
  const policy = {
    preapproved: [
      { kind: "mcp", server: "hub", tool: "finish_execution" },
      { kind: "mcp", server: "paseo", tool: "create_agent" },
    ],
  };
  assert.equal(isPreapprovedMcpTool("mcp__hub__finish_execution", policy), true);
  assert.equal(isPreapprovedMcpTool("mcp__paseo__create_agent", policy), true);
  assert.equal(isPreapprovedMcpTool("mcp__hub__finish_execution_extra", policy), false);
  assert.equal(isPreapprovedMcpTool("mcp__hub__other", policy), false);
  assert.equal(isPreapprovedMcpTool("mcp__other__finish_execution", policy), false);
  assert.equal(isPreapprovedMcpTool("bash", policy), false);
  assert.equal(isPreapprovedMcpTool("mcp__hub__finish_execution", undefined), false);
  assert.equal(isPreapprovedMcpTool("mcp__hub__finish_execution", { preapproved: [] }), false);
});
