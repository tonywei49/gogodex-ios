// FILE: antigravity-thread-router.test.js
// Purpose: Verifies Antigravity CLI conversations are listed, replayed, continued, stopped and
//          approved from the phone through ACP, and that desktop conversations stay read-only.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, fs, os, path, node:sqlite, ../src/antigravity-*

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createAntigravityThreadRouter,
  selectPermissionOutcome,
  toPromptBlocks,
} = require("../src/antigravity-thread-router");
const { createAntigravityDesktopStore } = require("../src/antigravity-desktop-store");

const quietLogger = { log() {}, warn() {} };
const SESSION_ID = "aaaaaaaa-1111-2222-3333-444444444444";
const THREAD_ID = `agy-${SESSION_ID}`;
const DESKTOP_THREAD = {
  id: "agyd-dddddddd-1111-2222-3333-444444444444",
  title: "Desktop chat",
  metadata: { provider: "antigravity", antigravityDesktop: true, readOnly: true },
};

const REPLAY = [
  { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Fix the login bug" } },
  { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Look at auth." } },
  { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixed " } },
  { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "it." } },
  { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Run the tests" } },
  { sessionUpdate: "tool_call", toolCallId: "call-1", kind: "execute", title: "Run npm test", rawInput: { CommandLine: "npm test" }, status: "completed", rawOutput: "1 passing" },
  { sessionUpdate: "usage_update", used: 1200, size: 1048576 },
  { sessionUpdate: "session_info_update", title: "Login bug" },
];

function makeHarness({ desktopThreads = [DESKTOP_THREAD] } = {}) {
  const sent = [];
  const requests = [];
  const notifications = [];
  let handlers = null;
  let promptControl = null;

  const emit = (update) => handlers.onNotification("session/update", { sessionId: SESSION_ID, update });

  const createClient = (options) => {
    handlers = options;
    return {
      async request(method, params) {
        requests.push({ method, params });
        switch (method) {
          case "session/list":
            return { sessions: [{ sessionId: SESSION_ID, cwd: "/Users/me/app", title: "Login bug", updatedAt: "2026-12-05T17:06:58Z" }] };
          case "session/load":
            REPLAY.forEach(emit);
            return {};
          case "session/new":
            return { sessionId: "bbbbbbbb-1111-2222-3333-444444444444" };
          case "session/prompt":
            return new Promise((resolve, reject) => {
              promptControl = { resolve, reject };
            });
          default:
            throw new Error(`unexpected ${method}`);
        }
      },
      async notify(method, params) {
        notifications.push({ method, params });
      },
      stop() {},
    };
  };

  const router = createAntigravityThreadRouter({
    sendToPhone: (raw) => sent.push(JSON.parse(raw)),
    createClient,
    agyPath: "/fake/agy",
    desktopStore: {
      listThreads: () => desktopThreads,
      readThread: (id) => desktopThreads.find((thread) => thread.id === id),
    },
    logger: quietLogger,
  });

  const settle = async () => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const phone = async (id, method, params) => {
    const handled = router.handlePhoneMessage(JSON.stringify({ id, method, params }).replace(/\//g, "\\/"));
    await settle();
    return handled;
  };
  const responseFor = (id) => sent.find((message) => message.id === id && !message.method);

  return {
    emit,
    get handlers() {
      return handlers;
    },
    get promptControl() {
      return promptControl;
    },
    notifications,
    phone,
    requests,
    responseFor,
    router,
    sent,
    settle,
  };
}

test("adds CLI and desktop Antigravity conversations to the first thread/list page", async () => {
  const { router } = makeHarness();

  assert.equal(router.wantsThreads({ gogodexProviders: ["claude", "antigravity"] }), true);
  assert.equal(router.wantsThreads({ gogodexProviders: ["claude"] }), false);
  assert.equal(router.wantsThreads({ gogodexProviders: ["antigravity"], cursor: "x" }), false);

  const merged = await router.mergeIntoThreadList({ data: [{ id: "codex-1" }], nextCursor: null });
  assert.deepEqual(merged.data.map((thread) => thread.id), ["codex-1", THREAD_ID, DESKTOP_THREAD.id]);
  const cli = merged.data[1];
  assert.equal(cli.title, "Login bug");
  assert.equal(cli.cwd, "/Users/me/app");
  assert.equal(cli.metadata.provider, "antigravity");
  assert.equal(cli.updatedAt, Date.parse("2026-12-05T17:06:58Z") / 1000);
});

test("replays a CLI conversation as Codex-shaped turns", async () => {
  const h = makeHarness();
  assert.equal(await h.phone(1, "thread/resume", { threadId: THREAD_ID }), true);

  const { thread } = h.responseFor(1).result;
  assert.equal(thread.turns.length, 2);
  const [first, second] = thread.turns;
  assert.deepEqual(first.items.map((item) => item.type), ["userMessage", "reasoning", "agentMessage"]);
  assert.equal(first.items[0].content[0].text, "Fix the login bug");
  assert.equal(first.items[2].text, "Fixed it.");
  assert.equal(second.items[1].type, "commandExecution");
  assert.equal(second.items[1].command, "npm test");
  assert.equal(second.items[1].aggregatedOutput, "1 passing");
  assert.equal(second.items[1].acp, undefined);
  assert.equal(h.requests.filter((request) => request.method === "session/load")[0].params.cwd, "/Users/me/app");

  await h.phone(2, "thread/contextWindow/read", { threadId: THREAD_ID });
  assert.deepEqual(h.responseFor(2).result.usage, { tokensUsed: 1200, tokenLimit: 1048576 });

  await h.phone(3, "thread/turns/list", { threadId: THREAD_ID, limit: 1, sortDirection: "desc" });
  assert.equal(h.responseFor(3).result.data[0].items[0].content[0].text, "Run the tests");
  assert.equal(h.responseFor(3).result.nextCursor, "1");
});

test("streams a phone turn and relays permission prompts", async () => {
  const h = makeHarness();
  await h.phone(1, "turn/start", {
    threadId: THREAD_ID,
    input: [{ type: "text", text: "Add a test" }, { type: "image", url: "data:image/png;base64,AAAA" }],
  });

  const started = h.responseFor(1).result.turn;
  assert.equal(started.status, "inProgress");
  const prompt = h.requests.find((request) => request.method === "session/prompt").params.prompt;
  assert.deepEqual(prompt, [{ type: "text", text: "Add a test" }, { type: "image", mimeType: "image/png", data: "AAAA" }]);
  assert.ok(h.sent.some((message) => message.method === "turn/started" && message.params.turnId === started.id));

  h.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Writing it" } });
  h.emit({ sessionUpdate: "tool_call", toolCallId: "call-9", kind: "edit", title: "File auth.test.js", status: "pending" });

  const permission = h.handlers.onRequest("session/request_permission", {
    sessionId: SESSION_ID,
    toolCall: { toolCallId: "call-9", kind: "edit", title: "File auth.test.js" },
    options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }],
  });
  const approval = h.sent.find((message) => message.method === "item/fileChange/requestApproval");
  assert.equal(approval.params.threadId, THREAD_ID);
  assert.equal(approval.params.turnId, started.id);
  assert.equal(approval.params.reason, "File auth.test.js");

  assert.equal(h.router.handlePhoneMessage(JSON.stringify({ id: approval.id, result: { decision: "accept" } })), true);
  assert.deepEqual(await permission, { outcome: { outcome: "selected", optionId: "yes" } });

  h.emit({ sessionUpdate: "tool_call_update", toolCallId: "call-9", status: "completed", content: [{ type: "diff", path: "/Users/me/app/auth.test.js", newText: "x" }] });
  h.promptControl.resolve({ stopReason: "end_turn" });
  await h.settle();

  const methods = h.sent.filter((message) => message.method).map((message) => message.method);
  assert.deepEqual(methods.filter((method) => method !== "thread/name/updated"), [
    "turn/started",
    "item/started",
    "item/agentMessage/delta",
    "item/completed",
    "item/started",
    "item/fileChange/requestApproval",
    "item/completed",
    "turn/completed",
  ]);
  const toolDone = h.sent.filter((message) => message.method === "item/completed")[1].params.item;
  assert.equal(toolDone.status, "completed");
  assert.equal(toolDone.aggregatedOutput, "Edited /Users/me/app/auth.test.js");
  assert.equal(h.sent.at(-1).params.turn.status, "completed");

  // The finished turn is part of the history without another session/load.
  await h.phone(2, "thread/read", { threadId: THREAD_ID, includeTurns: true });
  const turns = h.responseFor(2).result.thread.turns;
  assert.equal(turns.length, 3);
  assert.equal(turns[2].items[0].content[0].text, "Add a test");
  assert.equal(h.requests.filter((request) => request.method === "session/load").length, 1);
});

test("stop cancels the turn and any open permission prompt", async () => {
  const h = makeHarness();
  await h.phone(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "Run it" }] });
  const turnId = h.responseFor(1).result.turn.id;

  await h.phone(2, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "again" }] });
  assert.equal(h.responseFor(2).error.data.errorCode, "antigravity_busy");

  const permission = h.handlers.onRequest("session/request_permission", {
    sessionId: SESSION_ID,
    toolCall: { toolCallId: "call-2", kind: "execute", title: "Run rm", rawInput: { command: "rm -rf build" } },
    options: [{ optionId: "yes", kind: "allow_once" }],
  });
  const approval = h.sent.find((message) => message.method === "item/commandExecution/requestApproval");
  assert.equal(approval.params.command, "rm -rf build");

  await h.phone(3, "turn/interrupt", { threadId: THREAD_ID, turnId });
  assert.deepEqual(h.responseFor(3).result, {});
  assert.deepEqual(h.notifications, [{ method: "session/cancel", params: { sessionId: SESSION_ID } }]);
  assert.deepEqual(await permission, { outcome: { outcome: "cancelled" } });
  assert.ok(h.sent.some((message) => message.method === "serverRequest/resolved" && message.params.requestId === approval.id));

  h.promptControl.resolve({ stopReason: "cancelled" });
  await h.settle();
  assert.equal(h.sent.at(-1).method, "turn/completed");
  assert.equal(h.sent.at(-1).params.turn.status, "interrupted");
});

test("a failed prompt ends the turn with the agent's message", async () => {
  const h = makeHarness();
  await h.phone(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "Hi" }] });
  h.promptControl.reject(new Error("Sign in to Antigravity first."));
  await h.settle();
  const completed = h.sent.at(-1);
  assert.equal(completed.params.turn.status, "failed");
  assert.equal(completed.params.turn.error.message, "Sign in to Antigravity first.");
});

test("desktop conversations are listed but stay read-only", async () => {
  const h = makeHarness();
  await h.phone(1, "thread/resume", { threadId: DESKTOP_THREAD.id });
  assert.deepEqual(h.responseFor(1).result.thread.turns, []);

  await h.phone(2, "turn/start", { threadId: DESKTOP_THREAD.id, input: [{ type: "text", text: "Hi" }] });
  const error = h.responseFor(2).error;
  assert.equal(error.data.errorCode, "antigravity_desktop_read_only");
  assert.match(error.message, /Antigravity/);
  assert.equal(h.requests.length, 0);
});

test("starts a new Antigravity conversation when the app asks for one", async () => {
  const h = makeHarness();
  assert.equal(await h.phone(1, "thread/start", { cwd: "/Users/me/app", gogodexProvider: "antigravity" }), true);
  const { thread } = h.responseFor(1).result;
  assert.equal(thread.id, "agy-bbbbbbbb-1111-2222-3333-444444444444");
  assert.equal(thread.cwd, "/Users/me/app");
  assert.ok(h.sent.some((message) => message.method === "thread/started"));

  // Codex threads and unrelated messages are left alone.
  assert.equal(h.router.handlePhoneMessage(JSON.stringify({ id: 2, method: "thread/start", params: { cwd: "/x" } })), false);
  assert.equal(h.router.handlePhoneMessage(JSON.stringify({ id: 3, method: "thread/read", params: { threadId: "codex-1", note: "agy" } })), false);
});

test("maps approval decisions and phone input to ACP", () => {
  const options = [
    { optionId: "a1", kind: "allow_once" },
    { optionId: "a2", kind: "allow_always" },
    { optionId: "r1", kind: "reject_once" },
  ];
  assert.equal(selectPermissionOutcome("accept", options).outcome.optionId, "a1");
  assert.equal(selectPermissionOutcome("acceptForSession", options).outcome.optionId, "a2");
  assert.equal(selectPermissionOutcome("decline", options).outcome.optionId, "r1");
  assert.deepEqual(selectPermissionOutcome("cancel", options), { outcome: { outcome: "cancelled" } });
  assert.deepEqual(selectPermissionOutcome("decline", [options[0]]), { outcome: { outcome: "cancelled" } });

  assert.deepEqual(toPromptBlocks([
    { type: "text", text: "hi" },
    { type: "image", image_url: "data:image/jpeg;base64,QUJD" },
    { type: "skill", name: "x" },
  ]), [{ type: "text", text: "hi" }, { type: "image", mimeType: "image/jpeg", data: "QUJD" }]);
});

test("reads desktop conversations from the summary database without the CLI ones", () => {
  const { DatabaseSync } = require("node:sqlite");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-desktop-"));
  const dbPath = path.join(dir, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (conversation_id text, title text, preview text,
    last_modified_time datetime, workspace_uris text, source text, parent_conversation_id text, killed numeric)`);
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run("desk-1", "Plan the launch", "Let's plan", "2026-05-20 07:12:24.637391+00:00", "[\"file:///Users/me/site\"]", "", "", 0);
  insert.run("cli-1", "", "cli", "2026-05-21 07:12:24+00:00", "[\"file:///Users/me/app\"]", "CORTEX_TRAJECTORY_SOURCE_CLI", "", 0);
  insert.run("child-1", "Sub", "sub", "2026-05-22 07:12:24+00:00", "[]", "", "desk-1", 0);
  db.close();

  const store = createAntigravityDesktopStore({ dbPath, logger: quietLogger });
  const threads = store.listThreads();
  assert.deepEqual(threads.map((thread) => thread.id), ["agyd-desk-1"]);
  assert.equal(threads[0].title, "Plan the launch");
  assert.equal(threads[0].cwd, "/Users/me/site");
  assert.equal(threads[0].updatedAt, Date.parse("2026-05-20T07:12:24.637Z") / 1000 | 0);
  assert.equal(threads[0].metadata.antigravityDesktop, true);

  assert.deepEqual(createAntigravityDesktopStore({ dbPath: path.join(dir, "missing.db") }).listThreads(), []);
});
