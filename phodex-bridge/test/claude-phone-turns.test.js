// FILE: claude-phone-turns.test.js
// Purpose: Verifies phone turns in Claude Code conversations: streaming, permission prompts,
//          stopping, the Mac-activity warning, new conversations and the Mac notification.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, fs, os, path, ../src/claude-session-store,
//             ../src/claude-thread-router, ../src/claude-live-turn, ../src/mac-notifier

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createClaudeSessionStore } = require("../src/claude-session-store");
const { createClaudeThreadRouter, toClaudeContent } = require("../src/claude-thread-router");
const { createClaudeLiveTurn } = require("../src/claude-live-turn");
const { appleScriptString, createPhoneTurnNotifier } = require("../src/mac-notifier");

const quietLogger = { log() {}, warn() {} };
const SESSION_ID = "aaaaaaaa-2222-3333-4444-555555555555";
const THREAD_ID = `claude-${SESSION_ID}`;
const HOUR = 60 * 60 * 1000;

function writeTranscript(projectsDir, mtimeMs) {
  const dir = path.join(projectsDir, "-Users-me-app");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${SESSION_ID}.jsonl`);
  const records = [
    { type: "user", uuid: "u1", cwd: "/Users/me/app", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: "Hello" } },
    { type: "assistant", uuid: "a1", cwd: "/Users/me/app", timestamp: "2026-12-01T10:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "Hi" }] } },
  ];
  fs.writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  fs.utimesSync(filePath, mtimeMs / 1000, mtimeMs / 1000);
  return filePath;
}

function fakeRunner() {
  const runs = [];
  const runTurn = (options) => {
    const run = { options, interrupted: false, killed: false, steered: [] };
    runs.push(run);
    return {
      steer(content, messageUuid) {
        run.steered.push({ content, messageUuid });
        return true;
      },
      interrupt() {
        run.interrupted = true;
      },
      kill() {
        run.killed = true;
      },
    };
  };
  return { runs, runTurn };
}

function makeRouter({ transcriptAgeMs = HOUR, options = {} } = {}) {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-turns-"));
  const clock = { now: Date.now() };
  writeTranscript(projectsDir, clock.now - transcriptAgeMs);
  const sent = [];
  const notifications = [];
  const runner = fakeRunner();
  const router = createClaudeThreadRouter({
    store: createClaudeSessionStore({ projectsDir, writable: true, logger: quietLogger }),
    sendResponse: (raw) => sent.push(JSON.parse(raw)),
    writable: true,
    claudePath: "/usr/local/bin/claude",
    runTurn: runner.runTurn,
    notifyMac: (notice) => notifications.push(notice),
    now: () => clock.now,
    logger: quietLogger,
    ...options,
  });
  return { router, sent, notifications, runner, clock, projectsDir };
}

// iOS JSONEncoder escapes "/" in method names.
function phoneRequest(id, method, params) {
  return JSON.stringify({ id, method, params }).replace(/\//g, "\\/");
}

async function settle() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function responseFor(sent, id) {
  return sent.find((message) => message.id === id && !message.method);
}

function methods(sent) {
  return sent.filter((message) => message.method).map((message) => message.method);
}

test("a phone turn resumes the conversation and streams Codex-shaped events", async () => {
  const { router, sent, notifications, runner } = makeRouter();
  assert.equal(router.canStartThreads(), true);

  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "Next step?" }] }));
  await settle();
  assert.equal(responseFor(sent, 1).result.turn.status, "inProgress");
  assert.equal(runner.runs.length, 1);
  const { options } = runner.runs[0];
  assert.equal(options.sessionId, SESSION_ID);
  assert.equal(options.resume, true);
  // The turn id is the uuid the CLI saves on the user record, so later reads show the same turn.
  assert.equal(options.messageUuid, responseFor(sent, 1).result.turn.id);
  assert.equal(options.cwd, "/Users/me/app");
  assert.deepEqual(options.content, [{ type: "text", text: "Next step?" }]);

  options.onMessage({ type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 90 } } } });
  options.onMessage({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } });
  options.onMessage({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done" } } });
  options.onMessage({ type: "stream_event", event: { type: "content_block_stop" } });
  options.onMessage({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } });
  options.onMessage({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt" }] } });
  options.onMessage({ type: "result", subtype: "success", is_error: false, modelUsage: { m: { contextWindow: 200000 } } });
  options.onDone({ result: { is_error: false }, interrupted: false, error: null });

  assert.deepEqual(methods(sent), [
    "turn/started",
    "thread/tokenUsage/updated",
    "item/started",
    "item/agentMessage/delta",
    "item/completed",
    "item/started",
    "item/completed",
    "thread/tokenUsage/updated",
    "turn/completed",
  ]);
  const usage = sent.filter((message) => message.method === "thread/tokenUsage/updated").pop().params.usage;
  assert.deepEqual(usage, { tokensUsed: 100, tokenLimit: 200000 });
  const tool = sent.filter((message) => message.method === "item/completed").pop().params.item;
  assert.equal(tool.type, "commandExecution");
  assert.equal(tool.aggregatedOutput, "a.txt");
  assert.equal(sent.find((message) => message.method === "turn/completed").params.turn.status, "completed");
  assert.deepEqual(notifications, [{ title: "Hello", status: "completed" }]);
});

test("a second turn while one is running is refused as busy", async () => {
  const { router, sent } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "one" }] }));
  router.handlePhoneMessage(phoneRequest(2, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "two" }] }));
  await settle();
  assert.equal(responseFor(sent, 2).error.data.errorCode, "claude_busy");
});

test("a message sent while Claude answers is added to the running turn", async () => {
  const { router, sent, runner } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "one" }] }));
  await settle();
  const turnId = responseFor(sent, 1).result.turn.id;
  router.handlePhoneMessage(phoneRequest(2, "turn/steer", { threadId: THREAD_ID, expectedTurnId: turnId, input: [{ type: "text", text: "also this" }] }));
  await settle();

  assert.equal(responseFor(sent, 2).result.turnId, turnId);
  assert.equal(runner.runs.length, 1);
  assert.deepEqual(runner.runs[0].steered.map((entry) => entry.content), [[{ type: "text", text: "also this" }]]);
});

test("a message steered after the turn ended starts a new turn", async () => {
  const { router, sent, runner } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/steer", { threadId: THREAD_ID, expectedTurnId: "gone", input: [{ type: "text", text: "late" }] }));
  await settle();

  assert.equal(responseFor(sent, 1).result.turn.status, "inProgress");
  assert.equal(runner.runs.length, 1);
  assert.deepEqual(runner.runs[0].options.content, [{ type: "text", text: "late" }]);
});

test("permission prompts go to the phone and the phone's answer goes back to Claude", async () => {
  const { router, sent, runner } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  const { options } = runner.runs[0];

  const allowed = options.onPermission({ tool_name: "Bash", input: { command: "rm a.txt" }, tool_use_id: "t1" });
  const request = sent.find((message) => message.method === "item/commandExecution/requestApproval");
  assert.equal(request.params.command, "rm a.txt");
  assert.equal(request.params.threadId, THREAD_ID);
  assert.equal(router.handlePhoneMessage(JSON.stringify({ id: request.id, result: { decision: "accept" } })), true);
  assert.deepEqual(await allowed, { allow: true });

  const declined = options.onPermission({ tool_name: "Write", input: { file_path: "/Users/me/app/b.txt" } });
  const fileRequest = sent.find((message) => message.method === "item/fileChange/requestApproval");
  router.handlePhoneMessage(JSON.stringify({ id: fileRequest.id, result: { decision: "decline" } }));
  assert.deepEqual(await declined, { allow: false });
});

test("a prompt still waiting is sent again when the phone reopens the conversation or the list", async () => {
  const { router, sent, runner } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  const allowed = runner.runs[0].options.onPermission({ tool_name: "Bash", input: { command: "git log" }, tool_use_id: "t1" });
  const prompts = () => sent.filter((message) => message.method === "item/commandExecution/requestApproval");
  assert.equal(prompts().length, 1);

  router.handlePhoneMessage(phoneRequest(2, "thread/resume", { threadId: THREAD_ID }));
  await settle();
  assert.equal(prompts().length, 2);
  assert.equal(prompts()[1].id, prompts()[0].id);

  router.takeProviderParams({ gogodexProviders: ["claude"] });
  await settle();
  assert.equal(prompts().length, 3);

  router.handlePhoneMessage(JSON.stringify({ id: prompts()[0].id, result: { decision: "accept" } }));
  assert.deepEqual(await allowed, { allow: true });
  router.handlePhoneMessage(phoneRequest(3, "thread/read", { threadId: THREAD_ID }));
  await settle();
  assert.equal(prompts().length, 3);
});

test("reads during a turn show it running, so the phone can find it to stop it", async () => {
  const { router, sent, runner } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "Go" }] }));
  await settle();
  const turnId = responseFor(sent, 1).result.turn.id;

  router.handlePhoneMessage(phoneRequest(2, "thread/turns/list", { threadId: THREAD_ID, limit: 5, sortDirection: "desc" }));
  router.handlePhoneMessage(phoneRequest(3, "thread/read", { threadId: THREAD_ID, includeTurns: true }));
  await settle();
  const listed = responseFor(sent, 2).result.data;
  assert.deepEqual(listed.map((turn) => turn.status), ["inProgress", "completed"]);
  assert.equal(listed[0].id, turnId);
  const read = responseFor(sent, 3).result.thread.turns;
  assert.equal(read.at(-1).id, turnId);
  assert.equal(read.at(-1).status, "inProgress");

  router.handlePhoneMessage(phoneRequest(4, "turn/interrupt", { threadId: THREAD_ID, turnId }));
  await settle();
  assert.equal(runner.runs[0].interrupted, true);
});

test("stopping a turn cancels open permission prompts and interrupts Claude without a Mac notice", async () => {
  const { router, sent, runner, notifications } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  const run = runner.runs[0];
  const pending = run.options.onPermission({ tool_name: "Bash", input: { command: "make" } });

  router.handlePhoneMessage(phoneRequest(2, "turn/interrupt", { threadId: THREAD_ID, turnId: "x" }));
  await settle();
  assert.equal(run.interrupted, true);
  assert.equal((await pending).allow, false);
  assert.ok(methods(sent).includes("serverRequest/resolved"));

  run.options.onDone({ result: null, interrupted: true, error: null });
  assert.equal(sent.find((message) => message.method === "turn/completed").params.turn.status, "interrupted");
  assert.deepEqual(notifications, []);
});

test("a login failure is explained in plain words", async () => {
  const { router, sent, runner, notifications } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  runner.runs[0].options.onDone({
    result: { is_error: true, result: "Failed to authenticate. API Error: 401" },
    interrupted: false,
    error: null,
  });
  const completed = sent.find((message) => message.method === "turn/completed").params.turn;
  assert.equal(completed.status, "failed");
  assert.match(completed.error.message, /claude auth login/);
  assert.equal(notifications[0].status, "failed");
});

test("warns once when the Mac changed the conversation in the last two minutes", async () => {
  const { router, sent, runner } = makeRouter({ transcriptAgeMs: 30 * 1000 });
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  assert.equal(responseFor(sent, 1).error.data.errorCode, "claude_session_active_on_mac");
  assert.equal(runner.runs.length, 0);

  router.handlePhoneMessage(phoneRequest(2, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  assert.equal(responseFor(sent, 2).result.turn.status, "inProgress");
  assert.equal(runner.runs.length, 1);
});

test("the phone's own turns do not trigger the Mac warning", async () => {
  const { router, sent, runner, clock, projectsDir } = makeRouter();
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  // The CLI writes the transcript during the turn; the turn ends just after.
  writeTranscript(projectsDir, clock.now);
  clock.now += 500;
  runner.runs[0].options.onDone({ result: { is_error: false }, interrupted: false, error: null });

  clock.now += 10 * 1000;
  router.handlePhoneMessage(phoneRequest(2, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "more" }] }));
  await settle();
  assert.equal(responseFor(sent, 2).result.turn.status, "inProgress");
});

test("starts a new Claude conversation in a project folder", async () => {
  const { router, sent, runner } = makeRouter();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "claude-project-"));

  router.handlePhoneMessage(phoneRequest(1, "thread/start", { cwd, gogodexProvider: "claude" }));
  await settle();
  const thread = responseFor(sent, 1).result.thread;
  assert.match(thread.id, /^claude-/);
  assert.equal(thread.cwd, cwd);
  assert.equal(thread.metadata.readOnly, false);
  assert.ok(methods(sent).includes("thread/started"));

  const listed = router.mergeIntoThreadList({ data: [] });
  assert.ok(listed.data.some((entry) => entry.id === thread.id));

  router.handlePhoneMessage(phoneRequest(2, "thread/read", { threadId: thread.id, includeTurns: true }));
  router.handlePhoneMessage(phoneRequest(3, "turn/start", { threadId: thread.id, input: [{ type: "text", text: "Start" }] }));
  await settle();
  assert.equal(responseFor(sent, 2).result.thread.id, thread.id);
  assert.equal(runner.runs[0].options.resume, false);
  assert.equal(runner.runs[0].options.cwd, cwd);

  router.handlePhoneMessage(phoneRequest(4, "thread/start", { cwd: path.join(cwd, "missing"), gogodexProvider: "claude" }));
  await settle();
  assert.equal(responseFor(sent, 4).error.data.errorCode, "claude_cwd_required");
});

test("with writing off, Claude conversations stay read-only", async () => {
  const { router, sent } = makeRouter({ options: { writable: false } });
  assert.equal(router.canStartThreads(), false);
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  router.handlePhoneMessage(phoneRequest(2, "thread/start", { cwd: os.tmpdir(), gogodexProvider: "claude" }));
  await settle();
  assert.equal(responseFor(sent, 1).error.data.errorCode, "claude_thread_read_only");
  assert.equal(responseFor(sent, 2).error.data.errorCode, "claude_thread_read_only");
});

test("phone images become Claude image blocks", () => {
  const content = toClaudeContent([
    { type: "text", text: "Look" },
    { type: "image", url: "data:image/png;base64,AAAA" },
  ]);
  assert.deepEqual(content, [
    { type: "text", text: "Look" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
  ]);
});

test("subagent messages stay out of the phone's turn", () => {
  const live = createClaudeLiveTurn({ threadId: THREAD_ID, turnId: "t", cwd: "/" });
  const events = live.apply({
    type: "stream_event",
    parent_tool_use_id: "agent-1",
    event: { type: "content_block_start", content_block: { type: "text" } },
  });
  assert.deepEqual(events, []);
});

test("the Mac notification quotes the title safely and only runs on macOS", () => {
  assert.equal(appleScriptString('say "hi" \\ bye'), '"say \\"hi\\" \\\\ bye"');
  const calls = [];
  const runFile = (...args) => calls.push(args);
  createPhoneTurnNotifier({ platform: "linux", runFile })({ title: "x", status: "completed" });
  assert.equal(calls.length, 0);
  createPhoneTurnNotifier({ platform: "darwin", runFile })({ title: 'Fix "auth"', status: "completed" });
  assert.equal(calls[0][0], "osascript");
  assert.match(calls[0][1][1], /Fix \\"auth\\"/);
});

function macSyncRouter(cpu) {
  const timers = [];
  const killed = [];
  const app = "/Users/me/Library/Application Support/Claude/claude-code/2.1.335/x/claude.app/Contents/MacOS/claude";
  const setup = makeRouter({
    options: {
      listProcesses: async () => `555 ${cpu} ${app} --resume=${SESSION_ID}\n556 0.0 claude --resume ${SESSION_ID}`,
      killProcess: (pid) => killed.push(pid),
      setTimer: (callback) => timers.push(callback),
    },
  });
  return { ...setup, timers, killed };
}

test("after a phone turn the Claude app's idle process is ended so the Mac picks the turn up", async () => {
  const { router, runner, timers, killed } = macSyncRouter("0.0");
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  runner.runs[0].options.onDone({ result: { is_error: false }, interrupted: false, error: null });
  assert.equal(timers.length, 1);
  await timers[0]();
  assert.deepEqual(killed, [555]);
});

test("a busy Claude app on the Mac is left alone", async () => {
  const { router, runner, timers, killed } = macSyncRouter("42.0");
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  runner.runs[0].options.onDone({ result: { is_error: false }, interrupted: false, error: null });
  await timers[0]();
  assert.deepEqual(killed, []);
});

test("the Mac is not handed the turn when the conversation changed again meanwhile", async () => {
  const { router, runner, timers, killed, projectsDir } = macSyncRouter("0.0");
  router.handlePhoneMessage(phoneRequest(1, "turn/start", { threadId: THREAD_ID, input: [{ type: "text", text: "go" }] }));
  await settle();
  runner.runs[0].options.onDone({ result: { is_error: false }, interrupted: false, error: null });
  fs.appendFileSync(path.join(projectsDir, "-Users-me-app", `${SESSION_ID}.jsonl`), "{}\n");
  await timers[0]();
  assert.deepEqual(killed, []);
});
