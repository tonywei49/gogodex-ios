// FILE: antigravity-acp-client.js
// Purpose: Runs the Antigravity CLI's Agent Client Protocol server (`agy acp`) on demand and speaks
//          JSON-RPC to it over stdio. The process starts on the first request and stops after a
//          quiet period with no work in flight.
// Layer: Bridge helper
// Exports: createAntigravityAcpClient, resolveAgyPath
// Depends on: child_process, fs, os, path

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ACP_PROTOCOL_VERSION = 1;
const DEFAULT_IDLE_STOP_MS = 10 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60 * 1000;
const STDERR_TAIL_LENGTH = 400;

// Finds the `agy` binary: GOGODEX_AGY_PATH, then the installers' locations (the CLI installer's
// ~/.local/bin, the desktop app's ~/.gemini/bin), then PATH. A launchd bridge's PATH has neither.
function resolveAgyPath({ env = process.env, fileSystem = fs, homeDir = os.homedir() } = {}) {
  const configured = typeof env.GOGODEX_AGY_PATH === "string" ? env.GOGODEX_AGY_PATH.trim() : "";
  if (configured) {
    return configured;
  }
  const candidates = [
    path.join(homeDir, ".local", "bin", "agy"),
    path.join(homeDir, ".gemini", "bin", "agy"),
  ];
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (dir) {
      candidates.push(path.join(dir, "agy"));
    }
  }
  return candidates.find((candidate) => {
    try {
      fileSystem.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) || "";
}

function createAcpError(error, fallbackMessage) {
  const result = new Error(error?.message || fallbackMessage);
  result.code = error?.code;
  result.data = error?.data;
  return result;
}

function createAntigravityAcpClient({
  commandPath,
  onNotification = () => {},
  onRequest = async () => null,
  onExit = () => {},
  isBusy = () => false,
  spawnProcess = spawn,
  idleStopMs = DEFAULT_IDLE_STOP_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  clientVersion = "",
  logger = console,
  logPrefix = "[remodex]",
} = {}) {
  let child = null;
  let startPromise = null;
  let nextId = 0;
  let stdoutBuffer = "";
  let stderrTail = "";
  let idleTimer = null;
  const pending = new Map();

  function write(message) {
    if (!child?.stdin?.writable) {
      return false;
    }
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    return true;
  }

  function scheduleIdleStop() {
    clearTimeout(idleTimer);
    if (!child || idleStopMs <= 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      if (pending.size > 0 || isBusy()) {
        scheduleIdleStop();
        return;
      }
      logger.log(`${logPrefix}[antigravity] stopping idle agy acp`);
      stop();
    }, idleStopMs);
    idleTimer.unref?.();
  }

  async function answerAgentRequest(message) {
    try {
      const result = await onRequest(message.method, message.params || {});
      write({ id: message.id, result: result ?? null });
    } catch (error) {
      write({
        id: message.id,
        error: { code: Number.isInteger(error?.code) ? error.code : -32603, message: error?.message || "Request failed" },
      });
    }
  }

  function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id != null && !message.method) {
      const waiter = pending.get(message.id);
      if (!waiter) {
        return;
      }
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) {
        waiter.reject(createAcpError(message.error, `${waiter.method} failed`));
      } else {
        waiter.resolve(message.result);
      }
      scheduleIdleStop();
      return;
    }
    if (typeof message.method !== "string") {
      return;
    }
    if (message.id != null) {
      answerAgentRequest(message);
      return;
    }
    try {
      onNotification(message.method, message.params || {});
    } catch (error) {
      logger.warn(`${logPrefix}[antigravity] notification handler failed: ${error?.message || error}`);
    }
  }

  function handleExit(code, signal) {
    const exited = child;
    child = null;
    startPromise = null;
    clearTimeout(idleTimer);
    const reason = new Error(
      `Antigravity stopped unexpectedly${stderrTail.trim() ? `: ${stderrTail.trim().split("\n").pop()}` : "."}`
    );
    reason.code = "antigravity_process_exited";
    for (const [id, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
      pending.delete(id);
    }
    if (exited) {
      logger.log(`${logPrefix}[antigravity] agy acp exited code=${code ?? "none"} signal=${signal ?? "none"}`);
      onExit(reason);
    }
  }

  function sendRaw(method, params, { timeoutMs = requestTimeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      nextId += 1;
      const id = nextId;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          pending.delete(id);
          const error = new Error(`Antigravity did not answer ${method} in time.`);
          error.code = "antigravity_timeout";
          reject(error);
        }, timeoutMs)
        : null;
      timer?.unref?.();
      pending.set(id, { method, resolve, reject, timer });
      if (!write({ id, method, params })) {
        pending.delete(id);
        clearTimeout(timer);
        reject(new Error("Antigravity is not running."));
      }
    });
  }

  function start() {
    if (startPromise) {
      return startPromise;
    }
    if (!commandPath) {
      const error = new Error("The Antigravity CLI (agy) is not installed on this Mac.");
      error.code = "antigravity_not_installed";
      return Promise.reject(error);
    }
    stdoutBuffer = "";
    stderrTail = "";
    child = spawnProcess(commandPath, ["acp"], {
      cwd: os.homedir(),
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      let index;
      while ((index = stdoutBuffer.indexOf("\n")) >= 0) {
        const line = stdoutBuffer.slice(0, index);
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        if (line.trim()) {
          handleLine(line);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LENGTH);
    });
    child.on("error", (error) => {
      stderrTail = error?.message || stderrTail;
      handleExit(null, null);
    });
    child.on("exit", handleExit);
    child.stdin.on("error", () => {});

    logger.log(`${logPrefix}[antigravity] started agy acp`);
    startPromise = sendRaw("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "gogodex", version: clientVersion },
    }).catch((error) => {
      stop();
      throw error;
    });
    return startPromise;
  }

  async function request(method, params, options) {
    await start();
    try {
      return await sendRaw(method, params, options);
    } finally {
      scheduleIdleStop();
    }
  }

  async function notify(method, params) {
    await start();
    write({ method, params });
    scheduleIdleStop();
  }

  function stop() {
    clearTimeout(idleTimer);
    if (child) {
      child.kill();
    }
  }

  return {
    isRunning: () => child != null,
    notify,
    request,
    stop,
  };
}

module.exports = {
  createAntigravityAcpClient,
  resolveAgyPath,
};
