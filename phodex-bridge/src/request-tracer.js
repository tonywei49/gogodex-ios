// FILE: request-tracer.js
// Purpose: Logs phone→Codex requests that fail, run slow, or never get a reply, so sync failures can be diagnosed.
// Layer: Bridge helper
// Exports: createPhoneRequestTracer
// Depends on: none

const DEFAULT_SLOW_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SWEEP_INTERVAL_MS = 10_000;
const MAX_TRACKED_REQUESTS = 2_000;
// Requests the phone needs to render its shell after (re)connecting: always log their outcome.
const ALWAYS_LOGGED_METHODS = new Set(["initialize", "thread/list"]);

function safeParse(rawMessage) {
  try {
    return JSON.parse(rawMessage);
  } catch {
    return null;
  }
}

const LEADING_ID_PATTERN = /^\{"id":("(?:[^"\\]|\\.)*"|-?\d+)/;

// Codex responses are serialized as {"id":...,"result":...}; read the id without parsing the body.
// Returns { key, isError } or null when the message does not start with a top-level id.
function readLeadingResponseId(rawMessage) {
  const match = LEADING_ID_PATTERN.exec(rawMessage);
  if (!match) {
    return null;
  }
  const token = match[1];
  let key = token;
  if (token.startsWith('"')) {
    try {
      key = JSON.parse(token);
    } catch {
      return null;
    }
  }
  const isError = rawMessage.startsWith(',"error"', match[0].length);
  return { key: String(key), isError };
}

function createPhoneRequestTracer({
  logger = console,
  logPrefix = "[remodex]",
  now = () => Date.now(),
  slowMs = DEFAULT_SLOW_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  // Diagnostic mode: log every completed request (enabled by the ~/.remodex/trace-all flag file).
  logAll = false,
} = {}) {
  const pending = new Map();
  let sweepTimer = null;

  function ensureSweepTimer() {
    if (sweepTimer || sweepIntervalMs <= 0) {
      return;
    }
    sweepTimer = setIntervalFn(sweep, sweepIntervalMs);
    sweepTimer?.unref?.();
  }

  // Records a phone request right before it is written to Codex.
  function trackPhoneRequest(rawMessage) {
    const parsed = safeParse(rawMessage);
    const method = typeof parsed?.method === "string" ? parsed.method : "";
    if (!method || parsed.id == null) {
      return;
    }

    if (pending.size >= MAX_TRACKED_REQUESTS) {
      const oldestKey = pending.keys().next().value;
      pending.delete(oldestKey);
    }
    pending.set(String(parsed.id), { method, startedAt: now() });
    if (logAll) {
      logger.log(`${logPrefix}[trace] -> ${method} id=${parsed.id} (in flight: ${pending.size})`);
    }
    ensureSweepTimer();
  }

  // Matches a Codex response to its phone request and logs anything noteworthy.
  // Reads only the message head for successful results so large payloads are not parsed twice.
  function observeCodexMessage(rawMessage) {
    if (pending.size === 0 || typeof rawMessage !== "string") {
      return;
    }

    let key = null;
    let isError = false;
    if (rawMessage.startsWith('{"error"')) {
      const parsed = safeParse(rawMessage);
      if (parsed?.id == null) {
        return;
      }
      key = String(parsed.id);
      isError = true;
    } else {
      const head = readLeadingResponseId(rawMessage);
      if (!head) {
        return;
      }
      key = head.key;
      isError = head.isError;
    }

    const entry = pending.get(key);
    if (!entry) {
      return;
    }
    pending.delete(key);

    let errorMessage = null;
    if (isError) {
      const parsed = safeParse(rawMessage);
      errorMessage = typeof parsed?.error?.message === "string" ? parsed.error.message : JSON.stringify(parsed?.error);
    }

    const elapsedMs = now() - entry.startedAt;
    if (errorMessage != null) {
      logger.warn(`${logPrefix}[trace] ${entry.method} id=${key} failed after ${elapsedMs}ms: ${errorMessage}`);
      return;
    }
    if (elapsedMs >= slowMs) {
      logger.warn(`${logPrefix}[trace] ${entry.method} id=${key} slow: ${elapsedMs}ms bytes=${rawMessage.length}`);
      return;
    }
    if (logAll || ALWAYS_LOGGED_METHODS.has(entry.method)) {
      logger.log(`${logPrefix}[trace] ${entry.method} id=${key} ok in ${elapsedMs}ms bytes=${rawMessage.length}`);
    }
  }

  // Reports requests that never received a reply and stops tracking them.
  function sweep() {
    const current = now();
    for (const [key, entry] of pending) {
      if (current - entry.startedAt >= timeoutMs) {
        pending.delete(key);
        logger.warn(`${logPrefix}[trace] ${entry.method} id=${key} got no reply from codex after ${current - entry.startedAt}ms`);
      }
    }
  }

  function stop() {
    if (sweepTimer) {
      clearIntervalFn(sweepTimer);
      sweepTimer = null;
    }
    pending.clear();
  }

  return {
    isLoggingAll: () => logAll,
    observeCodexMessage,
    pendingCount: () => pending.size,
    stop,
    sweep,
    trackPhoneRequest,
  };
}

// Full tracing is opt-in: create an empty `trace-all` file in the bridge state dir (~/.remodex) and restart.
function isTraceAllFlagPresent({ env = process.env, fsImpl = require("fs") } = {}) {
  try {
    const { resolveRemodexStateDir } = require("./daemon-state");
    return fsImpl.existsSync(require("path").join(resolveRemodexStateDir({ env }), "trace-all"));
  } catch {
    return false;
  }
}

module.exports = {
  createPhoneRequestTracer,
  isTraceAllFlagPresent,
};
