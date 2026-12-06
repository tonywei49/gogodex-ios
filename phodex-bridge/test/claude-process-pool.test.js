// FILE: claude-process-pool.test.js
// Purpose: Verifies that Claude Code conversation processes are kept between turns, replaced when
//          the transcript changed elsewhere, stopped without ending, and closed when idle.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, events, ../src/claude-cli-runner

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const { createClaudeProcessPool } = require("../src/claude-cli-runner");

function stream() {
  const emitter = new EventEmitter();
  emitter.setEncoding = () => {};
  return emitter;
}

function fakeClaude() {
  const spawned = [];
  const spawnProcess = (command, args) => {
    const child = new EventEmitter();
    child.args = args;
    child.written = [];
    child.signals = [];
    child.stdinEnded = false;
    child.stdout = stream();
    child.stderr = stream();
    child.stdin = stream();
    child.stdin.writable = true;
    child.stdin.write = (line) => child.written.push(JSON.parse(line));
    child.exit = () => {
      if (!child.exited) {
        child.exited = true;
        child.emit("exit", 0);
      }
    };
    child.stdin.end = () => {
      child.stdinEnded = true;
      child.stdin.writable = false;
      child.exit();
    };
    child.kill = (signal = "SIGTERM") => {
      child.signals.push(signal);
      child.exit();
    };
    child.print = (message) => child.stdout.emit("data", `${JSON.stringify(message)}\n`);
    child.userMessages = () => child.written.filter((message) => message.type === "user");
    child.controls = (subtype) => child.written.filter((message) => message.request?.subtype === subtype);
    spawned.push(child);
    return child;
  };
  return { spawned, spawnProcess };
}

function manualTimers() {
  const timers = new Set();
  return {
    setTimer(callback) {
      const timer = { callback };
      timers.add(timer);
      return timer;
    },
    clearTimer(timer) {
      timers.delete(timer);
    },
    runAll() {
      for (const timer of [...timers]) {
        timers.delete(timer);
        timer.callback();
      }
    },
    get count() {
      return timers.size;
    },
  };
}

function setup({ maxIdle } = {}) {
  const claude = fakeClaude();
  const timers = manualTimers();
  const pool = createClaudeProcessPool({
    spawnProcess: claude.spawnProcess,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...(maxIdle ? { maxIdle } : {}),
  });
  return { claude, timers, pool };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function turn(pool, overrides = {}) {
  const done = [];
  const controller = pool.runTurn({
    commandPath: "claude",
    cwd: "/repo",
    sessionId: "s1",
    resume: true,
    content: [{ type: "text", text: "hi" }],
    transcriptStamp: () => "stamp-1",
    onDone: (outcome) => done.push(outcome),
    ...overrides,
  });
  return { controller, done };
}

test("a later turn reuses the conversation's process when the transcript did not change", async () => {
  const { claude, pool } = setup();
  const first = turn(pool, { resume: false });
  assert.equal(claude.spawned.length, 1);
  assert.ok(claude.spawned[0].args.includes("--session-id"));
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(first.done.length, 1);
  assert.equal(claude.spawned[0].stdinEnded, false);

  const second = turn(pool);
  assert.equal(claude.spawned.length, 1);
  assert.equal(claude.spawned[0].userMessages().length, 2);
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(second.done[0].interrupted, false);
  assert.equal(pool.size, 1);
});

test("a turn typed on the Mac replaces the process without letting it write", async () => {
  const { claude, pool } = setup();
  turn(pool);
  claude.spawned[0].print({ type: "result", is_error: false });

  const next = turn(pool, { transcriptStamp: () => "stamp-2" });
  await flush();
  assert.deepEqual(claude.spawned[0].signals, ["SIGKILL"]);
  assert.equal(claude.spawned[0].stdinEnded, false);
  assert.equal(claude.spawned.length, 2);
  assert.ok(claude.spawned[1].args.includes("--resume"));
  assert.equal(claude.spawned[1].userMessages().length, 1);
  claude.spawned[1].print({ type: "result", is_error: false });
  assert.equal(next.done.length, 1);
});

test("an idle process closes on its own and reports it", async () => {
  const { claude, timers, pool } = setup();
  let closed = 0;
  turn(pool, { onClosed: () => { closed += 1; } });
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(timers.count, 1);

  timers.runAll();
  await flush();
  assert.equal(claude.spawned[0].stdinEnded, true);
  assert.equal(closed, 1);
  assert.equal(pool.size, 0);
});

test("stopping a turn keeps the process for the next one", async () => {
  const { claude, pool } = setup();
  const stopped = turn(pool);
  stopped.controller.interrupt();
  assert.equal(claude.spawned[0].controls("interrupt").length, 1);
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(stopped.done[0].interrupted, true);

  turn(pool);
  assert.equal(claude.spawned.length, 1);
});

test("a stopped turn that never ends kills its process", async () => {
  const { claude, timers, pool } = setup();
  const stopped = turn(pool);
  stopped.controller.interrupt();
  timers.runAll();
  assert.deepEqual(claude.spawned[0].signals, ["SIGKILL"]);
  assert.equal(stopped.done[0].interrupted, true);
  assert.equal(pool.size, 0);
});

test("a process that exits mid-turn fails the turn and is not reused", async () => {
  const { claude, pool } = setup();
  const crashed = turn(pool);
  claude.spawned[0].stderr.emit("data", "boom\n");
  claude.spawned[0].exit();
  assert.equal(crashed.done[0].result, null);
  assert.equal(crashed.done[0].stderr, "boom");

  turn(pool);
  await flush();
  assert.equal(claude.spawned.length, 2);
});

test("only a few idle processes are kept", async () => {
  const { claude, pool } = setup({ maxIdle: 1 });
  turn(pool, { sessionId: "a" });
  claude.spawned[0].print({ type: "result", is_error: false });
  turn(pool, { sessionId: "b" });
  claude.spawned[1].print({ type: "result", is_error: false });
  await flush();
  assert.equal(pool.size, 1);
  assert.equal(claude.spawned[0].stdinEnded, true);
  assert.equal(claude.spawned[1].stdinEnded, false);
});

test("a steered message taken in mid-turn ends with the turn's answer", async () => {
  const { claude, pool } = setup();
  const running = turn(pool);
  assert.ok(claude.spawned[0].args.includes("--replay-user-messages"));
  assert.equal(running.controller.steer([{ type: "text", text: "also" }], "steer-1"), true);
  assert.equal(claude.spawned[0].userMessages()[1].uuid, "steer-1");
  claude.spawned[0].print({ type: "user", isReplay: true, uuid: "steer-1", message: { content: [{ type: "text", text: "also" }] } });
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(running.done.length, 1);
});

test("a message steered in too late keeps the turn open for its own answer", async () => {
  const { claude, pool } = setup();
  const messages = [];
  const running = turn(pool, { onMessage: (message) => messages.push(message.type) });
  running.controller.steer([{ type: "text", text: "late" }], "steer-2");
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(running.done.length, 0);
  claude.spawned[0].print({ type: "user", isReplay: true, uuid: "steer-2", message: { content: [{ type: "text", text: "late" }] } });
  claude.spawned[0].print({ type: "assistant", message: { content: [{ type: "text", text: "ok" }] } });
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(running.done.length, 1);
  assert.deepEqual(messages, ["result", "user", "assistant", "result"]);
});

test("stopping a turn does not wait for steered messages", async () => {
  const { claude, pool } = setup();
  const running = turn(pool);
  running.controller.steer([{ type: "text", text: "x" }], "steer-3");
  running.controller.interrupt();
  assert.equal(running.controller.steer([{ type: "text", text: "y" }], "steer-4"), false);
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(running.done[0].interrupted, true);
});

test("permission prompts go to the turn that is running", async () => {
  const { claude, pool } = setup();
  const asked = [];
  turn(pool, { onPermission: async (request) => { asked.push(request.tool_name); return { allow: true }; } });
  claude.spawned[0].print({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "ls" } } });
  await flush();
  assert.deepEqual(asked, ["Bash"]);
  const reply = claude.spawned[0].written.find((message) => message.type === "control_response");
  assert.equal(reply.response.response.behavior, "allow");
});

test("bridge shutdown ends running and idle processes", async () => {
  const { claude, pool } = setup();
  turn(pool, { sessionId: "idle" });
  claude.spawned[0].print({ type: "result", is_error: false });
  turn(pool, { sessionId: "busy" });
  pool.closeAll();
  await flush();
  assert.equal(claude.spawned[0].stdinEnded, true);
  assert.deepEqual(claude.spawned[1].signals, ["SIGTERM"]);
  assert.equal(pool.size, 0);
});

test("the chosen model and effort reach the CLI, and a new choice starts a new process", async () => {
  const { claude, pool } = setup();
  turn(pool, { model: "opus", effort: "max" });
  const args = claude.spawned[0].args;
  assert.equal(args[args.indexOf("--model") + 1], "opus");
  assert.equal(args[args.indexOf("--effort") + 1], "max");
  claude.spawned[0].print({ type: "result", is_error: false });

  turn(pool, { model: "opus", effort: "max" });
  assert.equal(claude.spawned.length, 1);
  claude.spawned[0].print({ type: "result", is_error: false });

  turn(pool, { model: "sonnet" });
  await flush();
  assert.equal(claude.spawned.length, 2);
  assert.ok(!claude.spawned[1].args.includes("--effort"));
});

test("Full Access reaches the CLI as a permission mode, and changing it starts a new process", async () => {
  const { claude, pool } = setup();
  turn(pool, { permissionMode: "bypassPermissions" });
  const args = claude.spawned[0].args;
  assert.equal(args[args.indexOf("--permission-mode") + 1], "bypassPermissions");
  claude.spawned[0].print({ type: "result", is_error: false });

  turn(pool);
  await flush();
  assert.equal(claude.spawned.length, 2);
  assert.ok(!claude.spawned[1].args.includes("--permission-mode"));
});

test("a turn the CLI does not take in is reported, then given up", async () => {
  const { claude, timers, pool } = setup();
  let stalls = 0;
  const waiting = turn(pool, { onStall: () => { stalls += 1; } });
  timers.runAll();
  assert.equal(stalls, 1);
  assert.deepEqual(claude.spawned[0].signals, ["SIGKILL"]);
  assert.equal(waiting.done[0].stalled, true);
});

test("a turn the CLI takes in is not reported as stalled", async () => {
  const { claude, timers, pool } = setup();
  let stalls = 0;
  const running = turn(pool, { messageUuid: "m1", onStall: () => { stalls += 1; } });
  claude.spawned[0].print({ type: "user", isReplay: true, uuid: "m1", message: { content: [] } });
  timers.runAll();
  assert.equal(stalls, 0);
  assert.deepEqual(claude.spawned[0].signals, []);
  claude.spawned[0].print({ type: "result", is_error: false });
  assert.equal(running.done[0].stalled, false);
});

