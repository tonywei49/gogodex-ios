// FILE: claude-session-store.test.js
// Purpose: Verifies Claude Code transcripts are listed and replayed as Codex-shaped threads and
//          turns, and that the phone-facing router keeps Claude conversations read-only.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, fs, os, path, ../src/claude-session-store,
//             ../src/claude-thread-router

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  buildTurns,
  CLAUDE_READ_ONLY_MESSAGE,
  createClaudeSessionStore,
  isClaudeThreadId,
} = require("../src/claude-session-store");
const {
  createClaudeThreadRouter,
  readClaudeSessionsEnabledFromEnv,
} = require("../src/claude-thread-router");

const quietLogger = { log() {}, warn() {} };
const SESSION_ID = "11111111-2222-3333-4444-555555555555";

function userRecord(uuid, content, extra = {}) {
  return { type: "user", uuid, cwd: "/Users/me/app", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content }, ...extra };
}

function assistantRecord(uuid, block) {
  return { type: "assistant", uuid, cwd: "/Users/me/app", timestamp: "2026-12-01T10:00:05.000Z", message: { role: "assistant", content: [block] } };
}

function writeSession(projectsDir, folder, sessionId, records) {
  const dir = path.join(projectsDir, folder);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return filePath;
}

function sampleRecords() {
  return [
    { type: "queue-operation", operation: "enqueue" },
    userRecord("u1", "Fix the login bug"),
    assistantRecord("a1", { type: "thinking", thinking: "Look at auth first." }),
    assistantRecord("a2", { type: "text", text: "I'll check the auth code." }),
    assistantRecord("a3", { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm test" } }),
    userRecord("r1", [{ type: "tool_result", tool_use_id: "tool-1", is_error: true, content: "1 failing" }]),
    assistantRecord("a4", { type: "tool_use", id: "tool-2", name: "Edit", input: { file_path: "/Users/me/app/auth.js" } }),
    userRecord("r2", [{ type: "tool_result", tool_use_id: "tool-2", content: "ok" }]),
    assistantRecord("a5", { type: "text", text: "Fixed." }),
    userRecord("m1", "<local-command-caveat>Caveat</local-command-caveat>", { isMeta: true }),
    userRecord("u2", "<command-name>/review</command-name>\n<command-args>auth</command-args>"),
    assistantRecord("a6", { type: "text", text: "Looks good." }),
    { type: "custom-title", customTitle: "Login bug", sessionId: SESSION_ID },
  ];
}

function makeStore() {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-store-"));
  writeSession(projectsDir, "-Users-me-app", SESSION_ID, sampleRecords());
  // A session with no real prompt and one in a Claude Desktop scratch folder are not listed.
  writeSession(projectsDir, "-Users-me-empty", "22222222-2222-3333-4444-555555555555", [
    { type: "summary", summary: "nothing" },
  ]);
  writeSession(projectsDir, "-scratch", "33333333-2222-3333-4444-555555555555", [
    { ...userRecord("s1", "scratch work"), cwd: "/Users/me/Library/Application Support/Claude/scratch-workspaces/x" },
  ]);
  const appSessionsDir = path.join(projectsDir, "no-app-sessions");
  return { projectsDir, store: createClaudeSessionStore({ projectsDir, appSessionsDir, logger: quietLogger }) };
}

test("lists Claude sessions as read-only Codex-shaped threads", () => {
  const { store } = makeStore();
  const threads = store.listThreads();

  assert.equal(threads.length, 1);
  const [thread] = threads;
  assert.equal(thread.id, `claude-${SESSION_ID}`);
  assert.ok(isClaudeThreadId(thread.id));
  assert.equal(thread.title, "Login bug");
  assert.equal(thread.cwd, "/Users/me/app");
  assert.equal(thread.preview, "/review auth");
  assert.equal(thread.metadata.provider, "claude");
  assert.equal(thread.metadata.readOnly, true);
  assert.equal(thread.createdAt, Date.parse("2026-12-01T10:00:00.000Z") / 1000);
});

test("lists a conversation whose first message carries a large image", () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-store-"));
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(600 * 1024) } };
  writeSession(projectsDir, "-Users-me-app", SESSION_ID, [
    { type: "queue-operation", operation: "enqueue" },
    userRecord("u1", [image, { type: "text", text: "Design a bulldog character" }]),
    assistantRecord("a1", { type: "text", text: "Sure." }),
  ]);
  const store = createClaudeSessionStore({ projectsDir, appSessionsDir: path.join(projectsDir, "none"), logger: quietLogger });

  const threads = store.listThreads();
  assert.equal(threads.length, 1);
  assert.equal(threads[0].title, "[image] Design a bulldog character");
});

test("shows the title Claude on the Mac gives a conversation in its sidebar", () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-store-"));
  writeSession(projectsDir, "-Users-me-app", SESSION_ID, sampleRecords());
  const appSessionsDir = path.join(projectsDir, "app");
  const orgDir = path.join(appSessionsDir, "account", "org");
  fs.mkdirSync(orgDir, { recursive: true });
  const recordPath = path.join(orgDir, "local_abc.json");
  fs.writeFileSync(recordPath, JSON.stringify({ sessionId: "local_abc", cliSessionId: SESSION_ID, title: "Fix login on iOS" }));
  fs.writeFileSync(path.join(orgDir, "local_untitled.json"), JSON.stringify({ cliSessionId: "other", title: "" }));
  const store = createClaudeSessionStore({ projectsDir, appSessionsDir, logger: quietLogger });

  assert.equal(store.listThreads()[0].title, "Fix login on iOS");
  assert.equal(store.listThreads()[0].name, "Fix login on iOS");

  fs.writeFileSync(recordPath, JSON.stringify({ sessionId: "local_abc", cliSessionId: SESSION_ID, title: "Login fixed, renamed" }));
  assert.equal(store.listThreads()[0].title, "Login fixed, renamed");

  fs.rmSync(recordPath);
  assert.equal(store.listThreads()[0].title, "Login bug");
});

test("replays a transcript as turns with messages, reasoning and tool calls", () => {
  const turns = buildTurns(sampleRecords());

  assert.equal(turns.length, 2);
  const [first, second] = turns;
  assert.deepEqual(first.items.map((item) => item.type), [
    "userMessage",
    "reasoning",
    "agentMessage",
    "commandExecution",
    "commandExecution",
    "agentMessage",
  ]);
  assert.equal(first.items[0].content[0].text, "Fix the login bug");
  assert.equal(first.items[3].command, "npm test");
  assert.equal(first.items[3].status, "failed");
  assert.equal(first.items[4].command, "Edit /Users/me/app/auth.js");
  assert.equal(first.items[4].status, "completed");
  assert.equal(second.items[0].content[0].text, "/review auth");
  assert.equal(second.items[1].text, "Looks good.");
});

test("shows a message steered into a turn inside that turn", () => {
  const turns = buildTurns([
    userRecord("u1", "Run the tests"),
    assistantRecord("a1", { type: "text", text: "Running." }),
    { type: "attachment", uuid: "q1", attachment: { type: "queued_command", prompt: [{ type: "text", text: "and lint" }], source_uuid: "s1" } },
    assistantRecord("a2", { type: "text", text: "Lint is clean." }),
  ]);

  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].items.map((item) => item.type), ["userMessage", "agentMessage", "userMessage", "agentMessage"]);
  assert.equal(turns[0].items[2].content[0].text, "and lint");
});

test("returns a prompt's images as images, not as [image] text", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } };
  const turns = buildTurns([
    userRecord("u1", [image, image, { type: "text", text: "Why is this red?" }]),
    assistantRecord("a1", { type: "text", text: "It is an error." }),
  ]);

  assert.deepEqual(turns[0].items[0].content, [
    { type: "text", text: "Why is this red?" },
    { type: "image", url: "data:image/jpeg;base64,QUJD" },
    { type: "image", url: "data:image/jpeg;base64,QUJD" },
  ]);
});

test("does not show a stop marker as a prompt", () => {
  const turns = buildTurns([
    userRecord("u1", "Count to 300"),
    assistantRecord("a1", { type: "text", text: "One, two" }),
    userRecord("x1", [{ type: "text", text: "[Request interrupted by user]" }]),
  ]);

  assert.equal(turns.length, 1);
  assert.equal(turns[0].items.length, 2);
});

test("pages turns newest first from the end of the transcript", async () => {
  const { store } = makeStore();
  const threadId = `claude-${SESSION_ID}`;

  const firstPage = await store.listTurns(threadId, { limit: 1, sortDirection: "desc" });
  assert.equal(firstPage.data.length, 1);
  assert.equal(firstPage.data[0].items[0].content[0].text, "/review auth");
  assert.match(firstPage.nextCursor, /^b\d+$/);

  const secondPage = await store.listTurns(threadId, { limit: 1, cursor: firstPage.nextCursor, sortDirection: "desc" });
  assert.equal(secondPage.data[0].items[0].content[0].text, "Fix the login bug");
  assert.deepEqual(secondPage.data[0].items.map((item) => item.status).filter(Boolean), ["failed", "completed"]);
  assert.equal(secondPage.nextCursor, null);
});

test("still pages oldest first and with a numeric cursor", async () => {
  const { store } = makeStore();
  const threadId = `claude-${SESSION_ID}`;

  const oldestFirst = await store.listTurns(threadId, { limit: 1, sortDirection: "asc" });
  assert.equal(oldestFirst.data[0].items[0].content[0].text, "Fix the login bug");
  assert.equal(oldestFirst.nextCursor, "1");

  const numericCursor = await store.listTurns(threadId, { limit: 1, cursor: "1", sortDirection: "desc" });
  assert.equal(numericCursor.data[0].items[0].content[0].text, "Fix the login bug");
  assert.equal(numericCursor.nextCursor, null);
});

test("pages a long transcript from its end the same as reading it whole", async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-store-"));
  const sessionId = "44444444-2222-3333-4444-555555555555";
  const records = [];
  for (let turn = 0; turn < 23; turn += 1) {
    // Some prompts are longer than a read block, some lines are bookkeeping, one turn is steered.
    records.push(userRecord(`u${turn}`, `prompt ${turn} ${"x".repeat(turn % 7 === 3 ? 700 * 1024 : 40)}`));
    records.push({ type: "file-history-snapshot", note: "y".repeat(turn % 5 === 0 ? 300 * 1024 : 10) });
    records.push(assistantRecord(`a${turn}`, { type: "tool_use", id: `tool-${turn}`, name: "Bash", input: { command: "ls" } }));
    records.push(userRecord(`r${turn}`, [{ type: "tool_result", tool_use_id: `tool-${turn}`, is_error: turn % 2 === 0, content: "out" }]));
    if (turn % 4 === 1) {
      records.push({ type: "attachment", uuid: `q${turn}`, attachment: { type: "queued_command", prompt: "and more" } });
    }
    records.push(assistantRecord(`b${turn}`, { type: "text", text: `answer ${turn}` }));
  }
  writeSession(projectsDir, "-Users-me-app", sessionId, records);
  const store = createClaudeSessionStore({ projectsDir, appSessionsDir: path.join(projectsDir, "none"), logger: quietLogger });
  const threadId = `claude-${sessionId}`;

  const paged = [];
  let cursor;
  let pages = 0;
  do {
    const page = await store.listTurns(threadId, { limit: 5, cursor, sortDirection: "desc" });
    assert.ok(page.data.length > 0 && page.data.length <= 5);
    paged.push(...page.data);
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor && pages < 20);

  const whole = (await store.readThread(threadId, { includeTurns: true })).turns;
  assert.equal(pages, 5);
  assert.deepEqual(paged.reverse(), whole);
});

function makeRouter(options = {}) {
  const { store } = makeStore();
  const responses = [];
  const router = createClaudeThreadRouter({
    store,
    sendResponse: (raw) => responses.push(JSON.parse(raw)),
    logger: quietLogger,
    ...options,
  });
  const waitForResponses = async (count) => {
    for (let attempt = 0; attempt < 50 && responses.length < count; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { router, responses, waitForResponses };
}

// iOS JSONEncoder escapes "/" in method names.
function phoneRequest(id, method, params) {
  return JSON.stringify({ id, method, params }).replace(/\//g, "\\/");
}

test("serves reads for Claude threads and refuses changes with a read-only message", async () => {
  const { router, responses, waitForResponses } = makeRouter();
  const threadId = `claude-${SESSION_ID}`;

  assert.equal(router.handlePhoneMessage(phoneRequest(1, "thread/turns/list", { threadId, limit: 10, sortDirection: "desc" })), true);
  assert.equal(router.handlePhoneMessage(phoneRequest(2, "thread/resume", { threadId })), true);
  assert.equal(router.handlePhoneMessage(phoneRequest(3, "turn/start", { threadId, input: [] })), true);
  assert.equal(router.handlePhoneMessage(phoneRequest(4, "thread/read", { threadId: "codex-thread" })), false);
  assert.equal(router.handlePhoneMessage(phoneRequest(5, "thread/contextWindow/read", { threadId })), true);
  await waitForResponses(4);

  const byId = Object.fromEntries(responses.map((response) => [response.id, response]));
  assert.equal(byId[1].result.data.length, 2);
  assert.equal(byId[2].result.thread.id, threadId);
  assert.equal(byId[2].result.thread.turns.length, 2);
  assert.equal(byId[3].error.message, CLAUDE_READ_ONLY_MESSAGE);
  assert.equal(byId[3].error.data.errorCode, "claude_thread_read_only");
  assert.doesNotMatch(byId[3].error.message, /not found|unknown thread/i);
  assert.deepEqual(byId[5].result, { threadId, usage: null });
});

test("adds Claude threads to the first thread/list page only when the app asks for them", () => {
  const { router } = makeRouter();

  const optedIn = router.takeProviderParams({ gogodexProviders: ["claude"], cursor: null, limit: 50 });
  assert.equal(optedIn.wantsClaude, true);
  assert.deepEqual(optedIn.params, { cursor: null, limit: 50 });
  const merged = router.mergeIntoThreadList({ data: [{ id: "codex-1" }], nextCursor: null });
  assert.deepEqual(merged.data.map((thread) => thread.id), ["codex-1", `claude-${SESSION_ID}`]);

  assert.equal(router.takeProviderParams({ cursor: "abc", gogodexProviders: ["claude"] }).wantsClaude, false);
  assert.equal(router.takeProviderParams({ archived: true, gogodexProviders: ["claude"] }).wantsClaude, false);
  assert.equal(router.takeProviderParams({ limit: 5 }).wantsClaude, false);
});

test("GOGODEX_CLAUDE_SESSIONS=0 turns Claude conversations off", () => {
  assert.equal(readClaudeSessionsEnabledFromEnv({}), true);
  assert.equal(readClaudeSessionsEnabledFromEnv({ GOGODEX_CLAUDE_SESSIONS: "0" }), false);

  const { router } = makeRouter({ enabled: false });
  assert.equal(router.handlePhoneMessage(phoneRequest(1, "thread/read", { threadId: `claude-${SESSION_ID}` })), false);
  assert.equal(router.takeProviderParams({ gogodexProviders: ["claude"] }).wantsClaude, false);
});
