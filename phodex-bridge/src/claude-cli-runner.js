// FILE: claude-cli-runner.js
// Purpose: Runs one turn of a Claude Code conversation with the Claude Code CLI on the Mac
//          (`claude -p` with stream-json on stdin and stdout). Every turn starts a fresh process,
//          so it always continues from the latest transcript, including turns typed on the Mac.
//          Permission prompts and stop requests go through the CLI's stdio control messages.
// Layer: Bridge helper
// Exports: startClaudeTurn, resolveClaudePath
// Depends on: child_process, fs, os, path

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const STDERR_TAIL_LENGTH = 600;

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

// Starts a turn. `onMessage` gets every stream-json message from the CLI; `onPermission` gets a
// can_use_tool request and resolves to { allow: boolean, message? }; `onDone` gets
// { result, interrupted, error } once the process has exited.
function startClaudeTurn({
  commandPath,
  cwd,
  sessionId,
  resume,
  content,
  messageUuid = null,
  onMessage = () => {},
  onPermission = async () => ({ allow: false }),
  onDone = () => {},
  spawnProcess = spawn,
  env = process.env,
}) {
  let stdoutBuffer = "";
  let stderrTail = "";
  let result = null;
  let interrupted = false;
  let finished = false;
  let controlCounter = 0;

  const args = [
    "-p",
    "--output-format", "stream-json",
    "--input-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool", "stdio",
    resume ? "--resume" : "--session-id", sessionId,
  ];
  const child = spawnProcess(commandPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

  function write(message) {
    if (child.stdin?.writable) {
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
      decision = await onPermission(request);
    } catch {
      decision = { allow: false };
    }
    const response = decision?.allow
      ? { behavior: "allow", updatedInput: request.input || {} }
      : { behavior: "deny", message: decision?.message || "The user declined this on their phone." };
    write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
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
    if (message.type === "control_response") {
      return;
    }
    if (message.type === "result") {
      result = message;
      child.stdin?.end();
    }
    onMessage(message);
  }

  function finish(error) {
    if (finished) {
      return;
    }
    finished = true;
    onDone({ result, interrupted, error: error || null, stderr: lastLine(stderrTail) });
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
  child.on("error", (error) => finish(error));
  child.on("exit", () => finish(null));

  sendControl({ subtype: "initialize" });
  // The CLI keeps this uuid on the transcript record, so the phone's turn id matches later reads.
  write({ type: "user", ...(messageUuid ? { uuid: messageUuid } : {}), message: { role: "user", content } });

  return {
    interrupt() {
      if (finished || interrupted) {
        return;
      }
      interrupted = true;
      sendControl({ subtype: "interrupt" });
    },
    // Ends the process outright (bridge shutdown).
    kill() {
      interrupted = true;
      child.kill();
    },
  };
}

module.exports = {
  resolveClaudePath,
  startClaudeTurn,
};
