// FILE: codex-transport.test.js
// Purpose: Verifies endpoint-backed Codex transport only sends after the websocket is open.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, ../src/codex-transport

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  createCodexLaunchPlans,
  createCodexTransport,
} = require("../src/codex-transport");

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static latestInstance = null;

  constructor(endpoint) {
    this.endpoint = endpoint;
    this.readyState = FakeWebSocket.CONNECTING;
    this.handlers = {};
    this.sentMessages = [];
    FakeWebSocket.latestInstance = this;
  }

  on(eventName, handler) {
    this.handlers[eventName] = handler;
  }

  send(message) {
    this.sentMessages.push(message);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }

  emit(eventName, ...args) {
    this.handlers[eventName]?.(...args);
  }
}

test("endpoint transport only sends outbound messages after the websocket opens", () => {
  const transport = createCodexTransport({
    endpoint: "ws://127.0.0.1:4321/codex",
    WebSocketImpl: FakeWebSocket,
  });

  const socket = FakeWebSocket.latestInstance;
  assert.ok(socket);
  assert.equal(socket.endpoint, "ws://127.0.0.1:4321/codex");

  transport.send('{"id":"init-1","method":"initialize"}');
  transport.send('{"id":"list-1","method":"thread/list"}');
  assert.deepEqual(socket.sentMessages, []);

  socket.readyState = FakeWebSocket.OPEN;
  socket.emit("open");

  assert.deepEqual(socket.sentMessages, []);

  transport.send('{"id":"list-2","method":"thread/list"}');
  assert.deepEqual(socket.sentMessages, ['{"id":"list-2","method":"thread/list"}']);
});

function makeExecutable(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return filePath;
}

test("spawn launch plans fall back to the bundled Codex app binary when codex is not on PATH", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "remodex-codex-app-"));
  const appPath = path.join(tempDir, "Codex.app");
  const bundledCodexPath = makeExecutable(path.join(appPath, "Contents", "Resources", "codex"));

  try {
    const launches = createCodexLaunchPlans({
      env: { PATH: path.join(tempDir, "empty-bin"), HOME: tempDir },
      appPath,
      platform: "darwin",
    });

    assert.deepEqual(launches.map((launch) => launch.command), [bundledCodexPath]);
    assert.deepEqual(launches[0].args, ["app-server"]);
    assert.equal(launches[0].description, `\`${bundledCodexPath} app-server\``);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("spawn launch plans prefer codex on PATH over the bundled app binary", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "remodex-codex-path-"));
  const appPath = path.join(tempDir, "Codex.app");
  makeExecutable(path.join(appPath, "Contents", "Resources", "codex"));
  const pathCodex = makeExecutable(path.join(tempDir, "bin", "codex"));

  try {
    const launches = createCodexLaunchPlans({
      env: { PATH: path.join(tempDir, "bin"), HOME: tempDir },
      appPath,
      platform: "darwin",
    });

    assert.deepEqual(launches.map((launch) => launch.command), [pathCodex]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("spawn launch plans use an explicit command path and reject one that does not exist", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "remodex-codex-explicit-"));
  const explicitCodex = makeExecutable(path.join(tempDir, "custom", "codex"));

  try {
    const launches = createCodexLaunchPlans({
      env: { PATH: "/usr/bin:/bin", HOME: tempDir },
      commandPath: explicitCodex,
      platform: "darwin",
    });
    assert.deepEqual(launches.map((launch) => launch.command), [explicitCodex]);

    assert.throws(
      () => createCodexLaunchPlans({
        env: { PATH: "/usr/bin:/bin", HOME: tempDir },
        commandPath: path.join(tempDir, "missing", "codex"),
        platform: "darwin",
      }),
      /Configured Codex CLI was not found/
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("spawn transport queues messages until the child starts, then writes directly", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "remodex-codex-queue-"));
  const codexPath = makeExecutable(path.join(tempDir, "bin", "codex"));

  const spawnCalls = [];
  const children = [];
  const spawnImpl = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    const child = createFakeChild();
    children.push(child);
    return child;
  };

  try {
    let startedInfo = null;
    const transport = createCodexTransport({
      env: { PATH: "/usr/bin:/bin", HOME: tempDir },
      commandPath: codexPath,
      spawnImpl,
    });
    transport.onStarted((info) => {
      startedInfo = info;
    });

    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].command, codexPath);

    transport.send('{"id":"init-1","method":"initialize"}');
    transport.send('{"id":"list-1","method":"thread/list"}');
    assert.deepEqual(children[0].written, []);
    assert.equal(startedInfo, null);

    children[0].emit("spawn");
    assert.deepEqual(children[0].written, [
      '{"id":"init-1","method":"initialize"}\n',
      '{"id":"list-1","method":"thread/list"}\n',
    ]);
    assert.deepEqual(startedInfo, {
      mode: "spawn",
      launchDescription: `\`${codexPath} app-server\``,
    });
    assert.equal(transport.describe(), `\`${codexPath} app-server\``);

    transport.send('{"id":"list-2","method":"thread/list"}');
    assert.equal(children[0].written.at(-1), '{"id":"list-2","method":"thread/list"}\n');
    assert.equal(children[0].written.length, 3);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function createFakeChild() {
  const handlers = new Map();
  const stdinHandlers = new Map();

  const written = [];

  return {
    killed: false,
    exitCode: null,
    pid: 123,
    written,
    stdin: {
      writable: true,
      destroyed: false,
      writableEnded: false,
      on(eventName, handler) {
        stdinHandlers.set(eventName, handler);
      },
      write(chunk) {
        written.push(chunk);
      },
    },
    stdout: {
      on(eventName, handler) {
        handlers.set(`stdout:${eventName}`, handler);
      },
    },
    stderr: {
      on(eventName, handler) {
        handlers.set(`stderr:${eventName}`, handler);
      },
    },
    on(eventName, handler) {
      handlers.set(eventName, handler);
    },
    kill() {
      this.killed = true;
    },
    emit(eventName, ...args) {
      handlers.get(eventName)?.(...args);
    },
    emitStdout(eventName, ...args) {
      handlers.get(`stdout:${eventName}`)?.(...args);
    },
    emitStderr(eventName, ...args) {
      handlers.get(`stderr:${eventName}`)?.(...args);
    },
    emitStdin(eventName, ...args) {
      stdinHandlers.get(eventName)?.(...args);
    },
  };
}
