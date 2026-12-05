// FILE: thread-ownership.js
// Purpose: Codex lets only one process write a thread at a time. When another Codex app on the Mac
//          (for example Codex Desktop) holds a thread, the phone's resume fails with "active writer"
//          and its follow-up turn/start fails with "thread not found", which the iOS app treats as a
//          deleted thread and silently continues in a brand-new thread. This tracker rewrites those
//          errors into a clear "open elsewhere" message so the phone stops and tells the user instead.
//          It also records which threads the phone holds so the bridge can release them later.
// Layer: Bridge helper
// Exports: createThreadOwnershipTracker, THREAD_IN_USE_ELSEWHERE_MESSAGE
// Depends on: none

const ACTIVE_WRITER_PATTERN = /already has an active writer/i;
const THREAD_NOT_FOUND_PATTERN = /thread not found|unknown thread/i;
const HELD_ELSEWHERE_TTL_MS = 10 * 60_000;
const MAX_PENDING_REQUESTS = 500;
const TRACKED_REQUEST_PATTERN = /"(?:thread\\?\/(?:resume|start|read|fork)|turn\\?\/(?:start|steer))"/;
const TURN_NOTIFICATION_PATTERN = /^\{"method":"turn\/(started|completed)"/;
const LEADING_ID_PATTERN = /^\{"id":("(?:[^"\\]|\\.)*"|-?\d+)/;

// Deliberately free of "not found" wording: the iOS app must not read it as a deleted thread.
const THREAD_IN_USE_ELSEWHERE_MESSAGE =
  "This chat is open in another Codex app on your Mac (such as Codex Desktop). "
  + "Quit that app (⌘Q), then try again from your phone. "
  + "這個對話正在 Mac 上的另一個 Codex（例如桌面版）使用中，請先結束 Mac 上的 Codex 桌面版（⌘Q），再從手機繼續。";
const THREAD_IN_USE_ELSEWHERE_ERROR_CODE = "thread_in_use_elsewhere";

function safeParse(rawMessage) {
  try {
    return JSON.parse(rawMessage);
  } catch {
    return null;
  }
}

function readThreadId(params) {
  const value = params?.threadId ?? params?.thread_id ?? params?.conversationId;
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function readResponseKey(rawMessage) {
  if (rawMessage.startsWith('{"error"')) {
    const parsed = safeParse(rawMessage);
    return parsed?.id == null ? null : { key: String(parsed.id), isError: true, parsed };
  }
  const match = LEADING_ID_PATTERN.exec(rawMessage);
  if (!match) {
    return null;
  }
  let key = match[1];
  if (key.startsWith('"')) {
    try {
      key = JSON.parse(key);
    } catch {
      return null;
    }
  }
  return { key: String(key), isError: rawMessage.startsWith(',"error"', match[0].length), parsed: null };
}

function createThreadOwnershipTracker({
  now = () => Date.now(),
  logger = console,
  logPrefix = "[remodex]",
} = {}) {
  // Phone request id -> { method, threadId }
  const pendingRequests = new Map();
  // Threads another process on the Mac refused to hand over: threadId -> refusedAt
  const heldElsewhere = new Map();
  // Threads the phone opened in the bridge's Codex: threadId -> lastUsedAt
  const phoneThreads = new Map();
  // Threads with a turn currently running in the bridge's Codex.
  const runningThreads = new Set();
  // Threads the bridge released after the phone moved on; a later turn/start must resume them first.
  const releasedThreads = new Set();
  let currentThreadId = "";
  let lastPhoneActivityAt = 0;

  function isHeldElsewhere(threadId) {
    const refusedAt = heldElsewhere.get(threadId);
    if (refusedAt == null) {
      return false;
    }
    if (now() - refusedAt > HELD_ELSEWHERE_TTL_MS) {
      heldElsewhere.delete(threadId);
      return false;
    }
    return true;
  }

  // Call with every phone message that is about to be written to Codex.
  function observePhoneRequest(rawMessage) {
    lastPhoneActivityAt = now();
    if (typeof rawMessage !== "string" || !TRACKED_REQUEST_PATTERN.test(rawMessage)) {
      return;
    }
    const parsed = safeParse(rawMessage);
    const method = typeof parsed?.method === "string" ? parsed.method : "";
    if (!method || parsed.id == null) {
      return;
    }
    const threadId = readThreadId(parsed.params);
    if (pendingRequests.size >= MAX_PENDING_REQUESTS) {
      pendingRequests.delete(pendingRequests.keys().next().value);
    }
    pendingRequests.set(String(parsed.id), { method, threadId });
    if (threadId && method !== "thread/read") {
      phoneThreads.set(threadId, now());
      currentThreadId = threadId;
    }
  }

  // Call for every phone message (even ones the bridge answers itself) so quiet periods are real.
  function notePhoneActivity() {
    lastPhoneActivityAt = now();
  }

  function rewriteAsInUseElsewhere(parsed, threadId) {
    return JSON.stringify({
      id: parsed.id,
      error: {
        code: parsed.error?.code ?? -32000,
        message: THREAD_IN_USE_ELSEWHERE_MESSAGE,
        data: {
          ...(parsed.error?.data && typeof parsed.error.data === "object" ? parsed.error.data : {}),
          errorCode: THREAD_IN_USE_ELSEWHERE_ERROR_CODE,
          threadId,
          codexMessage: parsed.error?.message || "",
        },
      },
    });
  }

  // Call with every Codex message headed to the phone; returns the message to forward.
  function rewriteCodexMessage(rawMessage) {
    if (typeof rawMessage !== "string") {
      return rawMessage;
    }

    const turnMatch = TURN_NOTIFICATION_PATTERN.exec(rawMessage);
    if (turnMatch) {
      const threadId = readThreadId(safeParse(rawMessage)?.params);
      if (threadId) {
        if (turnMatch[1] === "started") {
          runningThreads.add(threadId);
        } else {
          runningThreads.delete(threadId);
        }
      }
      return rawMessage;
    }

    if (pendingRequests.size === 0) {
      return rawMessage;
    }
    const head = readResponseKey(rawMessage);
    if (!head) {
      return rawMessage;
    }
    const request = pendingRequests.get(head.key);
    if (!request) {
      return rawMessage;
    }
    pendingRequests.delete(head.key);

    if (!head.isError) {
      if (request.threadId && (request.method === "thread/resume" || request.method === "turn/start")) {
        heldElsewhere.delete(request.threadId);
        releasedThreads.delete(request.threadId);
      }
      if (request.method === "thread/start" || request.method === "thread/fork") {
        const startedId = safeParse(rawMessage)?.result?.thread?.id;
        if (typeof startedId === "string" && startedId) {
          phoneThreads.set(startedId, now());
          currentThreadId = startedId;
        }
      }
      return rawMessage;
    }

    const parsed = head.parsed || safeParse(rawMessage);
    const errorMessage = typeof parsed?.error?.message === "string" ? parsed.error.message : "";
    if (!parsed || !request.threadId) {
      return rawMessage;
    }

    if (ACTIVE_WRITER_PATTERN.test(errorMessage)) {
      heldElsewhere.set(request.threadId, now());
      phoneThreads.delete(request.threadId);
      logger.warn(`${logPrefix}[threads] ${request.method} ${request.threadId}: held by another Codex app on this Mac`);
      return rewriteAsInUseElsewhere(parsed, request.threadId);
    }

    // The phone only sees "thread not found" here because its resume was refused; keep the iOS app
    // from treating the thread as deleted and forking the conversation into a new thread.
    if (THREAD_NOT_FOUND_PATTERN.test(errorMessage) && isHeldElsewhere(request.threadId)) {
      logger.warn(`${logPrefix}[threads] ${request.method} ${request.threadId}: refused, thread is open elsewhere`);
      return rewriteAsInUseElsewhere(parsed, request.threadId);
    }

    return rawMessage;
  }

  // Threads to hand back so another Codex app on the Mac can write them: everything the phone
  // holds except a thread with a running turn, and except the thread the phone is on while it is
  // still active. Once the phone has been quiet for `quietMs` (backgrounded or disconnected),
  // its current thread is released too.
  function collectThreadsToRelease({ quietMs }) {
    const phoneIsQuiet = now() - lastPhoneActivityAt >= quietMs;
    return [...phoneThreads.keys()].filter((threadId) => !runningThreads.has(threadId)
      && (phoneIsQuiet || threadId !== currentThreadId));
  }

  function markReleased(threadId) {
    phoneThreads.delete(threadId);
    releasedThreads.add(threadId);
  }

  // The bridge resumed a released thread on the phone's behalf.
  function markResumedByBridge(threadId) {
    releasedThreads.delete(threadId);
    heldElsewhere.delete(threadId);
    phoneThreads.set(threadId, now());
    currentThreadId = threadId;
  }

  // Phone turn/start for a thread the bridge released must reload the thread first, or Codex answers
  // "thread not found" and the iOS app forks the conversation.
  function needsResumeBeforeTurn(rawMessage) {
    if (releasedThreads.size === 0 || typeof rawMessage !== "string" || !/"turn\\?\/start"/.test(rawMessage)) {
      return null;
    }
    const parsed = safeParse(rawMessage);
    if (parsed?.method !== "turn/start" || parsed.id == null) {
      return null;
    }
    const threadId = readThreadId(parsed.params);
    return threadId && releasedThreads.has(threadId) ? { id: parsed.id, threadId } : null;
  }

  // Builds the phone-facing error for a turn/start the bridge could not hand back to the phone.
  function buildInUseElsewhereResponse(requestId, threadId, codexMessage = "") {
    heldElsewhere.set(threadId, now());
    return rewriteAsInUseElsewhere({ id: requestId, error: { message: codexMessage } }, threadId);
  }

  return {
    buildInUseElsewhereResponse,
    collectThreadsToRelease,
    isHeldElsewhere,
    isRunning: (threadId) => runningThreads.has(threadId),
    markReleased,
    markResumedByBridge,
    needsResumeBeforeTurn,
    notePhoneActivity,
    observePhoneRequest,
    phoneThreadIds: () => [...phoneThreads.keys()],
    rewriteCodexMessage,
  };
}

module.exports = {
  ACTIVE_WRITER_PATTERN,
  createThreadOwnershipTracker,
  THREAD_IN_USE_ELSEWHERE_MESSAGE,
};
