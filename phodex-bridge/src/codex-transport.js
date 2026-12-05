// FILE: codex-transport.js
// Purpose: Abstracts the Codex-side transport so the bridge can talk to either a spawned app-server or an existing WebSocket endpoint.
// Layer: CLI helper
// Exports: createCodexTransport
// Depends on: child_process, fs, path, ws

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const WebSocket = require("ws");

const MAX_PENDING_MESSAGES_BEFORE_START = 500;

function createCodexTransport({
  endpoint = "",
  env = process.env,
  commandPath = "",
  appPath = "",
  spawnImpl = spawn,
  WebSocketImpl = WebSocket,
} = {}) {
  if (endpoint) {
    return createWebSocketTransport({ endpoint, WebSocketImpl });
  }

  return createSpawnTransport({ env, commandPath, appPath, spawnImpl });
}

function createSpawnTransport({ env, commandPath, appPath, spawnImpl = spawn }) {
  const launchPlans = createCodexLaunchPlans({ env, commandPath, appPath });
  let launchIndex = -1;
  let activeLaunch = null;
  let codex = null;
  // Messages that arrive before the child reports "spawn" wait here, so a failed
  // launch attempt does not swallow requests the phone already sent.
  let isChildStarted = false;
  const pendingMessages = [];
  let stdoutBuffer = "";
  let stderrBuffer = "";
  let didRequestShutdown = false;
  let didReportError = false;
  const listeners = createListenerBag();

  spawnNextLaunch();

  return {
    mode: "spawn",
    describe() {
      return activeLaunch?.description || launchPlans[0]?.description || "`codex app-server`";
    },
    send(message) {
      if (!isChildStarted) {
        if (pendingMessages.length >= MAX_PENDING_MESSAGES_BEFORE_START) {
          pendingMessages.shift();
          console.warn("[remodex] codex not started yet; dropped oldest queued message");
        }
        pendingMessages.push(message);
        return;
      }

      writeToChild(message);
    },
    onMessage(handler) {
      listeners.onMessage = handler;
    },
    onClose(handler) {
      listeners.onClose = handler;
    },
    onError(handler) {
      listeners.onError = handler;
    },
    onStarted(handler) {
      listeners.onStarted = handler;
    },
    shutdown() {
      didRequestShutdown = true;
      shutdownCodexProcess(codex);
    },
  };

  // Keeps launch handling centralized even though discovery now resolves one concrete command.
  function spawnNextLaunch() {
    launchIndex += 1;
    activeLaunch = launchPlans[launchIndex] || null;
    if (!activeLaunch) {
      return;
    }

    stdoutBuffer = "";
    stderrBuffer = "";
    isChildStarted = false;
    codex = spawnImpl(activeLaunch.command, activeLaunch.args, activeLaunch.options);
    attachChildListeners(codex, activeLaunch);
  }

  function writeToChild(message) {
    if (!codex || !codex.stdin.writable || codex.stdin.destroyed || codex.stdin.writableEnded) {
      console.warn("[remodex] codex stdin not writable; message dropped");
      return;
    }

    codex.stdin.write(message.endsWith("\n") ? message : `${message}\n`);
  }

  function flushPendingMessages() {
    while (pendingMessages.length > 0) {
      writeToChild(pendingMessages.shift());
    }
  }

  function attachChildListeners(child, launch) {
    child.on("spawn", () => {
      if (child !== codex) {
        return;
      }

      isChildStarted = true;
      flushPendingMessages();
      listeners.emitStarted({
        mode: "spawn",
        launchDescription: launch.description,
      });
    });
    child.on("error", (error) => {
      if (child !== codex) {
        return;
      }

      if (!didRequestShutdown && shouldRetryLaunchError(error, launchIndex, launchPlans)) {
        spawnNextLaunch();
        return;
      }

      didReportError = true;
      listeners.emitError(error);
    });
    child.on("close", (code, signal) => {
      if (child !== codex) {
        return;
      }

      if (!didRequestShutdown && !didReportError && code !== 0) {
        didReportError = true;
        listeners.emitError(createCodexCloseError({
          code,
          signal,
          stderrBuffer,
          launchDescription: launch.description,
        }));
        return;
      }

      listeners.emitClose(code, signal);
    });
    // Ignore broken-pipe shutdown noise once the child is already going away.
    child.stdin.on("error", (error) => {
      if (child !== codex) {
        return;
      }

      if (didRequestShutdown && isIgnorableStdinShutdownError(error)) {
        return;
      }

      if (isIgnorableStdinShutdownError(error)) {
        return;
      }

      didReportError = true;
      listeners.emitError(error);
    });
    // Keep stderr muted during normal operation, but preserve enough output to
    // explain launch failures when the child exits before the bridge can use it.
    child.stderr.on("data", (chunk) => {
      if (child !== codex) {
        return;
      }
      stderrBuffer = appendOutputBuffer(stderrBuffer, chunk.toString("utf8"));
    });

    child.stdout.on("data", (chunk) => {
      if (child !== codex) {
        return;
      }
      stdoutBuffer += chunk.toString("utf8");
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() || "";

      for (const line of lines) {
        const trimmedLine = line.trim();
        if (trimmedLine) {
          listeners.emitMessage(trimmedLine);
        }
      }
    });
  }
}

// Resolves one platform-aware launch path before the bridge publishes pairing data.
function createCodexLaunchPlans({
  env = process.env,
  commandPath = "",
  appPath = "",
  platform = process.platform,
  fsImpl = fs,
  pathImpl = path,
} = {}) {
  const resolvedCommand = resolveCodexCommand({
    env,
    commandPath,
    appPath,
    platform,
    fsImpl,
    pathImpl,
  });
  const sharedOptions = {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...env },
  };

  if (platform === "win32" && /\.(cmd|bat)$/i.test(resolvedCommand)) {
    return [{
      command: env.ComSpec || "cmd.exe",
      args: ["/d", "/c", `"${resolvedCommand}" app-server`],
      options: {
        ...sharedOptions,
        windowsHide: true,
      },
      description: `\`${resolvedCommand} app-server\``,
    }];
  }

  return [{
    command: resolvedCommand,
    args: ["app-server"],
    options: platform === "win32"
      ? { ...sharedOptions, windowsHide: true }
      : sharedOptions,
    description: `\`${resolvedCommand} app-server\``,
  }];
}

function resolveCodexCommand({
  env,
  commandPath,
  appPath,
  platform,
  fsImpl,
  pathImpl,
}) {
  const explicitPath = typeof commandPath === "string" ? commandPath.trim() : "";
  if (explicitPath) {
    if (!isLaunchableFile(explicitPath, { fsImpl })) {
      throw new Error(`Configured Codex CLI was not found at ${explicitPath}.`);
    }
    return explicitPath;
  }

  const platformPath = platform === "win32" ? (pathImpl.win32 || pathImpl) : pathImpl;
  const executableNames = platform === "win32"
    ? ["codex.exe", "codex.cmd", "codex.bat", "codex"]
    : ["codex"];
  const pathSeparator = platform === "win32" ? ";" : (pathImpl.delimiter || ":");
  const pathCandidates = String(env.PATH || "")
    .split(pathSeparator)
    .map((directory) => directory.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean)
    .flatMap((directory) => executableNames.map((name) => platformPath.join(directory, name)));
  const standaloneCandidates = platform === "win32"
    ? executableNames.map((name) => env.LOCALAPPDATA
      ? platformPath.join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", name)
      : "")
    : [env.HOME ? platformPath.join(env.HOME, ".local", "bin", "codex") : ""];
  const appCandidates = platform === "darwin"
    ? [
      buildBundledCodexPath(appPath, { fsImpl, pathImpl }),
      buildBundledCodexPath("/Applications/ChatGPT.app", { fsImpl, pathImpl }),
      buildBundledCodexPath("/Applications/Codex.app", { fsImpl, pathImpl }),
      buildBundledCodexPath(
        env.HOME ? platformPath.join(env.HOME, "Applications", "ChatGPT.app") : "",
        { fsImpl, pathImpl }
      ),
      buildBundledCodexPath(
        env.HOME ? platformPath.join(env.HOME, "Applications", "Codex.app") : "",
        { fsImpl, pathImpl }
      ),
    ]
    : [];

  const resolved = [...new Set([
    ...pathCandidates,
    ...standaloneCandidates,
    ...appCandidates,
  ].filter(Boolean))].find((candidate) => isLaunchableFile(candidate, { fsImpl }));
  if (!resolved) {
    throw new Error(
      "Codex CLI was not found. Install it or set REMODEX_CODEX_PATH to its absolute executable path."
    );
  }
  return resolved;
}

function buildBundledCodexPath(appPath, { fsImpl = fs, pathImpl = path } = {}) {
  if (typeof appPath !== "string" || !appPath.trim()) {
    return "";
  }

  const candidate = pathImpl.join(appPath.trim(), "Contents", "Resources", "codex");
  return isLaunchableFile(candidate, { fsImpl }) ? candidate : "";
}

function isLaunchableFile(candidatePath, { fsImpl = fs } = {}) {
  try {
    return fsImpl.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

// Stops the exact process tree we launched on Windows so the shell wrapper
// does not leave a child Codex process running in the background.
function shutdownCodexProcess(codex) {
  if (codex.killed || codex.exitCode !== null) {
    return;
  }

  if (process.platform === "win32" && codex.pid) {
    const killer = spawn("taskkill", ["/pid", String(codex.pid), "/t", "/f"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => {
      codex.kill();
    });
    return;
  }

  codex.kill("SIGTERM");
}

function createCodexCloseError({ code, signal, stderrBuffer, launchDescription }) {
  const details = stderrBuffer.trim();
  const reason = details || `Process exited with code ${code}${signal ? ` (signal: ${signal})` : ""}.`;
  return new Error(`Codex launcher ${launchDescription} failed: ${reason}`);
}

function appendOutputBuffer(buffer, chunk) {
  const next = `${buffer}${chunk}`;
  return next.slice(-4_096);
}

function isIgnorableStdinShutdownError(error) {
  return error?.code === "EPIPE" || error?.code === "ERR_STREAM_DESTROYED";
}

function shouldRetryLaunchError(error, launchIndex, launchPlans) {
  return error?.code === "ENOENT" && launchIndex < launchPlans.length - 1;
}

function createWebSocketTransport({ endpoint, WebSocketImpl = WebSocket }) {
  const socket = new WebSocketImpl(endpoint);
  const listeners = createListenerBag();
  const openState = WebSocketImpl.OPEN ?? WebSocket.OPEN ?? 1;
  const connectingState = WebSocketImpl.CONNECTING ?? WebSocket.CONNECTING ?? 0;

  socket.on("message", (chunk) => {
    const message = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (message.trim()) {
      listeners.emitMessage(message);
    }
  });
  socket.on("open", () => {
    listeners.emitStarted({
      mode: "websocket",
      launchDescription: endpoint,
    });
  });

  socket.on("close", (code, reason) => {
    const safeReason = reason ? reason.toString("utf8") : "no reason";
    listeners.emitClose(code, safeReason);
  });

  socket.on("error", (error) => listeners.emitError(error));

  return {
    mode: "websocket",
    describe() {
      return endpoint;
    },
    send(message) {
      if (socket.readyState === openState) {
        socket.send(message);
      }
    },
    onMessage(handler) {
      listeners.onMessage = handler;
    },
    onClose(handler) {
      listeners.onClose = handler;
    },
    onError(handler) {
      listeners.onError = handler;
    },
    onStarted(handler) {
      listeners.onStarted = handler;
    },
    shutdown() {
      if (socket.readyState === openState || socket.readyState === connectingState) {
        socket.close();
      }
    },
  };
}

function createListenerBag() {
  return {
    onMessage: null,
    onClose: null,
    onError: null,
    onStarted: null,
    emitMessage(message) {
      this.onMessage?.(message);
    },
    emitClose(...args) {
      this.onClose?.(...args);
    },
    emitError(error) {
      this.onError?.(error);
    },
    emitStarted(info) {
      this.onStarted?.(info);
    },
  };
}

module.exports = {
  createCodexLaunchPlans,
  createCodexTransport,
};
