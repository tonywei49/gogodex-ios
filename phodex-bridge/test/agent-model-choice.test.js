// FILE: agent-model-choice.test.js
// Purpose: Verifies the model lists and model choices for Claude Code and Antigravity chats, and
//          spotting a Claude conversation that is also open on the Mac.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, ../src/claude-thread-router, ../src/antigravity-thread-router

const test = require("node:test");
const assert = require("node:assert/strict");
const { claudeRuntimeChoice, isOpenInOtherClaude, claudeAppProcesses } = require("../src/claude-thread-router");
const { toModelList } = require("../src/antigravity-thread-router");

const SESSION = "7dca61ce-a165-404e-9068-c05d4465937d";

test("a Claude model picked on the phone becomes CLI flags", () => {
  assert.deepEqual(claudeRuntimeChoice({ model: "opus", effort: "max" }), { model: "opus", effort: "max", permissionMode: null });
  assert.deepEqual(claudeRuntimeChoice({ model: "default", effort: "low" }), { model: null, effort: "low", permissionMode: null });
});

test("an older app's Codex model leaves Claude on its own defaults", () => {
  assert.deepEqual(claudeRuntimeChoice({ model: "gpt-6.2-sol", effort: "medium" }), { model: null, effort: null, permissionMode: null });
  assert.deepEqual(claudeRuntimeChoice({}), { model: null, effort: null, permissionMode: null });
});

test("a conversation open in another Claude process is spotted, but not the bridge's own", () => {
  const list = [
    `101 /Applications/Claude.app/claude --output-format stream-json --resume=${SESSION} --verbose`,
    `202 /Users/me/.local/bin/claude -p --resume ${SESSION}`,
    "303 /usr/bin/vim notes.txt",
  ].join("\n");
  assert.equal(isOpenInOtherClaude(list, SESSION, 202), true);
  assert.equal(isOpenInOtherClaude(list.split("\n").slice(1).join("\n"), SESSION, 202), false);
  assert.equal(isOpenInOtherClaude(list, "00000000-0000-0000-0000-000000000000", 202), false);
});

test("Antigravity's config options become a model list", () => {
  const list = toModelList([
    { id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }] },
    { id: "thought_level", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  ]);
  assert.equal(list.provider, "antigravity");
  assert.deepEqual(list.data.map((model) => [model.model, model.displayName, model.isDefault]), [
    ["gemini-4-neon", "Gemini 4 Neon", true],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5", false],
  ]);
  assert.deepEqual(list.data[0].supportedReasoningEfforts.map((effort) => effort.reasoningEffort), ["low", "high"]);
  assert.equal(list.data[0].defaultReasoningEffort, "high");
});

test("Full Access on the phone lets Claude run tools without asking", () => {
  assert.equal(claudeRuntimeChoice({ approvalPolicy: "never" }).permissionMode, "bypassPermissions");
  assert.equal(claudeRuntimeChoice({ model: "sonnet", approvalPolicy: "never" }).permissionMode, "bypassPermissions");
  assert.equal(claudeRuntimeChoice({ approvalPolicy: "on-request" }).permissionMode, null);
});

test("only the Claude app's own idle-or-busy process is picked to hand a phone turn to", () => {
  const app = "/Users/me/Library/Application Support/Claude/claude-code/2.1.335/x/claude.app/Contents/MacOS/claude";
  const list = [
    `100  0.0 /Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- ${app} --resume=${SESSION}`,
    `101  0.3 ${app} --output-format stream-json --resume=${SESSION}`,
    `102  0.0 claude --resume ${SESSION}`,
    `202 12.0 /Users/me/.local/bin/claude -p --resume ${SESSION}`,
  ].join("\n");
  assert.deepEqual(claudeAppProcesses(list, SESSION, 202).map((entry) => [entry.pid, entry.cpu]), [[101, 0.3]]);
  assert.equal(isOpenInOtherClaude(`102  0.0 claude --resume ${SESSION}`, SESSION, 202), true);
});
