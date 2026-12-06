// FILE: claude-cli-runner.js
// Purpose: Runs turns of a Claude Code conversation with the Claude Code CLI on the Mac
//          (`claude -p` with stream-json on stdin and stdout). A conversation keeps its process
//          between turns, so later turns start right away; the process is replaced whenever the
//          transcript changed since the last phone turn (a turn typed on the Mac), so every turn
//          still continues from the latest transcript. Idle processes end after a while.
//          Permission prompts and stop requests go through the CLI's stdio control messages.
//          Messages sent while a turn runs are steered into it: the CLI takes them in at its next
//          step, or right after the answer it was writing, and the turn ends once all are answered.
//          A turn the CLI does not take in for a while is reported (macOS may be waiting for the
//          user to allow access on the Mac) and, much later, given up.
// Layer: Bridge helper
// Exports: createClaudeProcessPool, resolveClaudePath
// Depends on: child_process, fs, os, path

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const STDERR_TAIL_LENGTH = 600;
// An idle conversation process ends after this long.
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
// At most this many idle processes are kept; the least recently used one ends first.
const DEFAULT_MAX_IDLE = 3;
// A process asked to end gets this long before it is killed.
const EXIT_GRACE_MS = 5000;
// A stopped turn that has not ended after this long kills its process.
const INTERRUPT_GRACE_MS = 10000;
// A turn the CLI has not taken in after this long is reported to the phone.
const STALL_NOTICE_MS = 20 * 1000;
// ... and after this long it is given up and its process killed.
const STALL_LIMIT_MS = 3 * 60 * 1000;

// Finds the `claude` binary: GOGODEX_CLAUDE_PATH, the installer's locations, then PATH.
function resolveClaudePath({ env = process.env, fileSystem = fs, homeDir = os.homedir() } = {}) {
  const configured = typeof env.GOGODEX_CLAUDE_PATH === "string" ? env.GOGODEX_CLAUDE_PATH.trim() : "";
  if (configured) {
    return configured;
  }
  const candidates = [
    path.join(homeDir, ".local", "bin", "claude"),
    path.join(homeDir, ".claude", "local", "claude"),
  ];
  for (const dir of String(env.PATH || "").split(path.delimiter)) {
    if (dir) {
      candidates.push(path.join(dir, "claude"));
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

// Last useful line of what the CLI printed on stderr or in a failed result.
function lastLine(text) {
  return String(text || "").trim().split("\n").filter(Boolean).pop() || "";
}

// Starts one Claude Code process for a conversation. It runs one turn at a time; `onExit` runs
// once the process is gone.
function spawnClaudeProcess({
  commandPath,
  cwd,
  sessionId,
  resume,
  model,
  effort,
  permissionMode,
  spawnProcess,
  env,
  setTimer,
  clearTimer,
  onExit,
}) {
  let stdoutBuffer = "";
  let stderrTail = "";
  let controlCounter = 0;
  let turn = null;
  let exited = false;
  let killTimer = null;
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const args = [
    "-p",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    // Echoes each user message as the CLI takes it in, so steered messages can be tracked.
    "--replay-user-messages",
    "--permission-prompt-tool", "stdio",
    resume ? "--resume" : "--session-id", sessionId,
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
    ...(permissionMode ? ["--permission-mode", permissionMode] : []),
  ];
  const child = spawnProcess(commandPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

  function write(message) {
    if (!exited && child.stdin?.writable) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    }
  }

  function sendControl(request) {
    controlCounter += 1;
    write({ type: "control_request", request_id: `gogodex-${controlCounter}`, request });
  }

  async function answerControlRequest(message) {
    const request = message.request || {};
    if (request.subtype !== "can_use_tool") {
      write({
        type: "control_response",
        response: { subtype: "error", request_id: message.request_id, error: `Unsupported request: ${request.subtype}` },
      });
      return;
    }
    let decision;
    try {
      decision = turn ? await turn.onPermission(request) : { allow: false };
    } catch {
      decision = { allow: false };
    }
    const response = decision?.allow
      ? { behavior: "allow", updatedInput: request.input || {} }
      : { behavior: "deny", message: decision?.message || "The user declined this on their phone." };
    write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
  }

  function clearStallTimers(current) {
    for (const key of ["stallNoticeTimer", "stallLimitTimer"]) {
      if (current[key]) {
        clearTimer(current[key]);
        current[key] = null;
      }
    }
  }

  function endTurn(error) {
    const current = turn;
    if (!current) {
      return;
    }
    turn = null;
    if (current.interruptTimer) {
      clearTimer(current.interruptTimer);
    }
    clearStallTimers(current);
    current.onDone({
      result: current.result,
      interrupted: current.interrupted,
      stalled: current.stalled,
      error: error || null,
      stderr: lastLine(stderrTail),
    });
  }

  // The CLI has taken the turn in once it echoes the message back or starts answering.
  function noteTaken(message) {
    if (turn.taken) {
      return;
    }
    const isOwnReplay = message.type === "user" && message.isReplay
      && (!turn.messageUuid || message.uuid === turn.messageUuid);
    if (isOwnReplay || message.type === "assistant" || message.type === "stream_event" || message.type === "result") {
      turn.taken = true;
      clearStallTimers(turn);
    }
  }

  function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "control_request") {
      answerControlRequest(message);
      return;
    }
    if (message.type === "control_response" || !turn) {
      return;
    }
    noteTaken(message);
    if (message.type === "user" && message.isReplay && typeof message.uuid === "string") {
      turn.pendingSteers.delete(message.uuid);
    }
    if (message.type === "result") {
      turn.result = message;
      turn.onMessage(message);
      // A message steered in too late for this answer gets its own answer next; wait for it.
      if (turn.pendingSteers.size === 0 || turn.interrupted) {
        endTurn(null);
      }
      return;
    }
    turn.onMessage(message);
  }

  function handleExit(error) {
    if (exited) {
      return;
    }
    exited = true;
    if (killTimer) {
      clearTimer(killTimer);
    }
    endTurn(error);
    resolveExit();
    onExit();
  }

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
  child.stdin.on("error", () => {});
  child.on("error", (error) => handleExit(error));
  child.on("exit", () => handleExit(null));

  sendControl({ subtype: "initialize" });

  return {
    cwd,
    exitPromise,
    get exited() {
      return exited;
    },
    get busy() {
      return turn != null;
    },
    get pid() {
      return child.pid;
    },
    model: model || null,
    effort: effort || null,
    permissionMode: permissionMode || null,
    startTurn({ content, messageUuid, onMessage, onPermission, onStall, onDone }) {
      const current = {
        onMessage,
        onPermission,
        onDone,
        messageUuid: messageUuid || null,
        result: null,
        interrupted: false,
        interruptTimer: null,
        pendingSteers: new Set(),
        taken: false,
        stalled: false,
        stallNoticeTimer: null,
        stallLimitTimer: null,
      };
      turn = current;
      const stillWaiting = () => turn === current && !current.taken && !current.interrupted && !exited;
      current.stallNoticeTimer = setTimer(() => {
        if (stillWaiting()) {
          onStall?.();
        }
      }, STALL_NOTICE_MS);
      current.stallLimitTimer = setTimer(() => {
        if (stillWaiting()) {
          current.stalled = true;
          child.kill("SIGKILL");
        }
      }, STALL_LIMIT_MS);
      // The CLI keeps this uuid on the transcript record, so the phone's turn id matches later reads.
      write({ type: "user", ...(messageUuid ? { uuid: messageUuid } : {}), message: { role: "user", content } });
    },
    // Adds a message to the running turn. Returns false when no turn can take it.
    steer(content, messageUuid) {
      if (!turn || turn.interrupted || exited) {
        return false;
      }
      turn.pendingSteers.add(messageUuid);
      write({ type: "user", uuid: messageUuid, message: { role: "user", content } });
      return true;
    },
    interrupt() {
      if (!turn || turn.interrupted) {
        return;
      }
      turn.interrupted = true;
      clearStallTimers(turn);
      sendControl({ subtype: "interrupt" });
      turn.interruptTimer = setTimer(() => child.kill("SIGKILL"), INTERRUPT_GRACE_MS);
    },
    // "graceful" closes stdin (the CLI saves its resume point), "terminate" sends SIGTERM and
    // "discard" ends the process without letting it write anything more to the transcript.
    close(mode) {
      if (exited) {
        return;
      }
      if (mode === "discard") {
        child.kill("SIGKILL");
        return;
      }
      if (mode === "terminate") {
        child.kill();
      } else {
        child.stdin.end();
      }
      if (!killTimer) {
        killTimer = setTimer(() => child.kill("SIGKILL"), EXIT_GRACE_MS);
      }
    },
  };
}

// Keeps one Claude Code process per conversation. `runTurn` takes the turn's options and returns
// { steer, interrupt, kill }; `onDone` gets { result, interrupted, error, stderr } when the turn ends.
// `transcriptStamp()` describes the transcript's current state; a process is reused only while
// it is unchanged since the process's last turn.
function createClaudeProcessPool({
  spawnProcess = spawn,
  env = process.env,
  idleMs = DEFAULT_IDLE_MS,
  maxIdle = DEFAULT_MAX_IDLE,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  // sessionId -> { process, stamp, transcriptStamp, onClosed, idleTimer, lastUsedAt }
  const entries = new Map();

  function clearIdleTimer(entry) {
    if (entry.idleTimer) {
      clearTimer(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function isUntouched(entry) {
    return entry.stamp != null && entry.stamp === entry.transcriptStamp();
  }

  // Ends a process. One whose transcript changed elsewhere is discarded, so its resume point
  // cannot override what was added on the Mac.
  function retire(sessionId, entry) {
    clearIdleTimer(entry);
    if (entries.get(sessionId) === entry) {
      entries.delete(sessionId);
    }
    if (isUntouched(entry)) {
      entry.process.close("graceful");
      entry.process.exitPromise.then(() => entry.onClosed());
    } else {
      entry.process.close("discard");
    }
    return entry.process.exitPromise;
  }

  function retireExtraIdle() {
    const idle = [...entries.entries()].filter(([, entry]) => !entry.process.busy && !entry.process.exited);
    idle.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    while (idle.length > maxIdle) {
      const [sessionId, entry] = idle.shift();
      retire(sessionId, entry);
    }
  }

  function runTurn(options) {
    const {
      commandPath,
      cwd,
      sessionId,
      resume,
      model = null,
      effort = null,
      permissionMode = null,
      transcriptStamp = () => null,
      onClosed = () => {},
    } = options;
    const state = { interrupted: false, killed: false, process: null };

    const existing = entries.get(sessionId);
    if (existing) {
      existing.transcriptStamp = transcriptStamp;
    }
    const reusable = existing
      && !existing.process.exited
      && !existing.process.busy
      && existing.process.cwd === cwd
      && existing.process.model === (model || null)
      && existing.process.effort === (effort || null)
      && existing.process.permissionMode === (permissionMode || null)
      && isUntouched(existing);
    // A replaced process must be gone before the new one reads the transcript.
    const replaced = existing && !reusable ? retire(sessionId, existing) : null;
    let entry = reusable ? existing : null;
    if (entry) {
      clearIdleTimer(entry);
    }

    function begin() {
      if (state.interrupted || state.killed) {
        options.onDone({ result: null, interrupted: true, error: null, stderr: "" });
        return;
      }
      if (!entry) {
        entry = { process: null, stamp: null, transcriptStamp, onClosed, idleTimer: null, lastUsedAt: 0 };
        const created = entry;
        created.process = spawnClaudeProcess({
          commandPath,
          cwd,
          sessionId,
          // A conversation whose process was replaced already has a transcript.
          resume: resume || Boolean(existing),
          model,
          effort,
          permissionMode,
          spawnProcess,
          env,
          setTimer,
          clearTimer,
          onExit: () => {
            clearIdleTimer(created);
            if (entries.get(sessionId) === created) {
              entries.delete(sessionId);
            }
          },
        });
        entries.set(sessionId, created);
      }
      entry.transcriptStamp = transcriptStamp;
      entry.onClosed = onClosed;
      entry.stamp = null;
      state.process = entry.process;
      const current = entry;
      current.process.startTurn({
        content: options.content,
        messageUuid: options.messageUuid,
        onMessage: options.onMessage || (() => {}),
        onPermission: options.onPermission || (async () => ({ allow: false })),
        onStall: options.onStall,
        onDone: (outcome) => {
          current.lastUsedAt = Date.now();
          if (!current.process.exited) {
            current.stamp = outcome.result ? transcriptStamp() : null;
            if (current.stamp == null) {
              retire(sessionId, current);
            } else {
              current.idleTimer = setTimer(() => retire(sessionId, current), idleMs);
              retireExtraIdle();
            }
          }
          options.onDone(outcome);
        },
      });
    }

    if (replaced) {
      replaced.then(begin);
    } else {
      begin();
    }

    return {
      steer(content, messageUuid) {
        return Boolean(state.process && !state.interrupted && state.process.steer(content, messageUuid));
      },
      interrupt() {
        if (state.interrupted) {
          return;
        }
        state.interrupted = true;
        state.process?.interrupt();
      },
      // Ends the process outright (bridge shutdown).
      kill() {
        state.killed = true;
        state.process?.close("terminate");
      },
    };
  }

  // Ends every process (bridge shutdown).
  function closeAll() {
    for (const [sessionId, entry] of [...entries]) {
      if (entry.process.busy) {
        clearIdleTimer(entry);
        entries.delete(sessionId);
        entry.process.close("terminate");
      } else {
        retire(sessionId, entry);
      }
    }
  }

  // The process id of a conversation's process, if it has one.
  function pidOf(sessionId) {
    const entry = entries.get(sessionId);
    return entry && !entry.process.exited ? entry.process.pid : null;
  }

  return {
    closeAll,
    pidOf,
    runTurn,
    get size() {
      return entries.size;
    },
  };
}

module.exports = {
  createClaudeProcessPool,
  resolveClaudePath,
};
