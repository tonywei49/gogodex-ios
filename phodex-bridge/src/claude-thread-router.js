// FILE: claude-thread-router.js
// Purpose: Answers phone requests about Claude Code conversations from the bridge (they never reach
//          Codex) and adds Claude conversations to thread/list for apps that ask for them.
//          Reads come from the local transcripts. When writing is on, the phone can also continue a
//          conversation, start a new one, stop a turn and answer permission prompts; each turn runs
//          the Claude Code CLI on the Mac, which stays running between turns of a conversation.
//          With writing off, conversations stay read-only.
// Layer: Bridge helper
// Exports: createClaudeThreadRouter, CLAUDE_PROVIDERS_PARAM, readClaudeSessionsEnabledFromEnv,
//          readClaudeWritableFromEnv, toClaudeContent, permissionDecisionAllows
// Depends on: crypto, fs, ./claude-session-store, ./claude-cli-runner, ./claude-live-turn

const { execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const {
  CLAUDE_READ_ONLY_MESSAGE,
  describeToolUse,
  isClaudeThreadId,
  toClaudeSessionId,
  toClaudeThreadId,
} = require("./claude-session-store");
const { createClaudeProcessPool, resolveClaudePath } = require("./claude-cli-runner");
const { createClaudeLiveTurn } = require("./claude-live-turn");

// Apps that can show Claude conversations send `gogodexProviders: ["claude"]` with thread/list.
const CLAUDE_PROVIDERS_PARAM = "gogodexProviders";
const NEW_THREAD_PROVIDER_PARAM = "gogodexProvider";
const CLAUDE_PROVIDER = "claude";
const READ_ONLY_ERROR_CODE = "claude_thread_read_only";
const PERMISSION_ID_PREFIX = "claude-perm-";
// A transcript the Mac changed this recently may still be open there.
const MAC_ACTIVITY_WINDOW_MS = 2 * 60 * 1000;
// After the warning, sending again within this window continues anyway.
const MAC_ACTIVITY_CONFIRM_MS = 5 * 60 * 1000;

const QUIET_ERROR_CODES = new Set(["claude_busy", "claude_session_active_on_mac"]);

const BUSY_MESSAGE = "Claude is still answering in this conversation. Wait for it to finish or stop it first. "
  + "Claude 還在回覆這個對話，請等它完成或先停止。";
const MAC_ACTIVE_MESSAGE = "This conversation changed on your Mac in the last 2 minutes and may still be open there. "
  + "Send again to continue it from the phone anyway. "
  + "這個對話 2 分鐘內在 Mac 上有更新，可能還開著。確定 Mac 上沒在用的話，再送一次就會從手機繼續。";
const NOT_INSTALLED_MESSAGE = "Claude Code (the claude command) is not installed on this Mac. "
  + "這台 Mac 沒有安裝 Claude Code（claude 指令）。";
const LOGIN_MESSAGE = "Claude Code on your Mac needs you to sign in again: run `claude auth login` in Terminal. "
  + "Mac 上的 Claude Code 需要重新登入：請在終端機執行 `claude auth login`。";
const OPEN_ON_MAC_NOTICE = "This conversation is also open in Claude on your Mac. When this turn ends, Claude there picks it up; reopen the conversation on the Mac to see it. "
  + "這個對話也開在 Mac 上的 Claude 裡。這一輪結束後，Mac 上的 Claude 會接上這次的內容；要在 Mac 上重新打開這個對話才看得到文字。";
// How long the transcript must stay unchanged after a phone turn before the Claude app's
// process for the conversation is ended, and the CPU use above which that process counts as busy.
const MAC_SYNC_DELAY_MS = 5000;
const MAC_BUSY_CPU_PERCENT = 5;
// The Claude app runs Claude Code from here; a claude started in a terminal is never ended.
const CLAUDE_APP_CODE_PATH = "/Application Support/Claude/claude-code/";
const STALL_NOTICE = "Claude on your Mac has not started yet. A macOS window may be waiting for you to allow access on the Mac. "
  + "Mac 上的 Claude 還沒開始，可能有系統視窗在 Mac 上等你按「允許」。";
const STALL_FAILED_MESSAGE = "Claude on your Mac did not start within 3 minutes, so this turn was stopped. "
  + "Check the Mac for a window waiting for you, then send again. "
  + "Mac 上的 Claude 3 分鐘內都沒開始，這次已停止。請看看 Mac 上有沒有等你按的視窗，再重新傳送。";

// A notice the phone shows in the conversation without ending the turn.
const TURN_NOTICE_METHOD = "gogodex/turnNotice";

// Models offered for Claude chats; "default" leaves the choice to Claude Code's own settings.
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_DEFAULT_EFFORT = "high";
const CLAUDE_MODELS = [
  { model: "default", displayName: "Claude Default", description: "Claude Code's own default model" },
  { model: "opus", displayName: "Opus" },
  { model: "fable", displayName: "Fable" },
  { model: "sonnet", displayName: "Sonnet" },
  { model: "haiku", displayName: "Haiku" },
];

function claudeModelList() {
  return {
    provider: CLAUDE_PROVIDER,
    data: CLAUDE_MODELS.map((entry) => ({
      id: entry.model,
      model: entry.model,
      displayName: entry.displayName,
      description: entry.description || "",
      isDefault: entry.model === "default",
      supportsFastMode: false,
      supportedReasoningEfforts: CLAUDE_EFFORTS.map((effort) => ({ reasoningEffort: effort, description: "" })),
      defaultReasoningEffort: CLAUDE_DEFAULT_EFFORT,
    })),
    nextCursor: null,
  };
}

// The phone's model choice as CLI flags. A model that is not on the Claude list (an older app
// sends its Codex model) leaves both to Claude Code's own defaults. Full Access on the phone
// (approval policy "never") lets Claude run tools without asking.
function claudeRuntimeChoice(params) {
  const model = typeof params?.model === "string" ? params.model.trim() : "";
  const effort = typeof params?.effort === "string" ? params.effort.trim() : "";
  const permissionMode = params?.approvalPolicy === "never" ? "bypassPermissions" : null;
  if (!CLAUDE_MODELS.some((entry) => entry.model === model)) {
    return { model: null, effort: null, permissionMode };
  }
  return {
    model: model === "default" ? null : model,
    effort: CLAUDE_EFFORTS.includes(effort) ? effort : null,
    permissionMode,
  };
}

// Lists `pid %cpu command` lines of the Mac's processes (used to spot a conversation open elsewhere).
function listProcessCommands() {
  return new Promise((resolve) => {
    execFile("ps", ["-axww", "-o", "pid=,%cpu=,command="], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? "" : String(stdout || ""));
    });
  });
}

// Other Claude Code processes (the Claude app or a terminal) that have this conversation open.
function findOtherClaude(processList, sessionId, ownPid) {
  const pattern = new RegExp(`--(?:resume|session-id)[= ]${sessionId.replace(/[^0-9a-f-]/gi, "")}(?:\\s|$)`);
  const found = [];
  for (const line of processList.split("\n")) {
    // `ps` prints %cpu with a decimal point ("0.0"), which tells it apart from the command.
    const match = line.trim().match(/^(\d+)\s+(?:(\d+\.\d+)\s+)?(.*)$/);
    if (!match || Number(match[1]) === ownPid || !/claude/i.test(match[3]) || !pattern.test(match[3])) {
      continue;
    }
    found.push({ pid: Number(match[1]), cpu: match[2] == null ? 0 : Number(match[2]), command: match[3] });
  }
  return found;
}

function isOpenInOtherClaude(processList, sessionId, ownPid) {
  return findOtherClaude(processList, sessionId, ownPid).length > 0;
}

// The Claude app's own Claude Code process for the conversation (not its launcher, not a terminal).
function claudeAppProcesses(processList, sessionId, ownPid) {
  return findOtherClaude(processList, sessionId, ownPid)
    .filter((entry) => entry.command.includes(CLAUDE_APP_CODE_PATH) && !entry.command.includes("/Helpers/"));
}

function safeParse(rawMessage) {
  try {
    return JSON.parse(rawMessage);
  } catch {
    return null;
  }
}

function readThreadId(params) {
  const value = params?.threadId ?? params?.thread_id ?? params?.conversationId;
  return typeof value === "string" ? value.trim() : "";
}

function isBlankCursor(cursor) {
  return cursor == null || (typeof cursor === "string" && cursor.trim() === "");
}

function readFlag(value, fallback) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw) {
    return fallback;
  }
  return !["0", "false", "off", "no"].includes(raw);
}

// Reads GOGODEX_CLAUDE_SESSIONS ("0", "false" or "off" turns Claude conversations off).
function readClaudeSessionsEnabledFromEnv(env = process.env) {
  return readFlag(env?.GOGODEX_CLAUDE_SESSIONS, true);
}

// Reads GOGODEX_CLAUDE_WRITE ("0", "false" or "off" keeps Claude conversations read-only).
function readClaudeWritableFromEnv(env = process.env) {
  return readFlag(env?.GOGODEX_CLAUDE_WRITE, true);
}

// Phone turn input -> Claude message content. Images arrive as data URLs.
function toClaudeContent(input) {
  const content = [];
  for (const entry of Array.isArray(input) ? input : []) {
    if (entry?.type === "text" && typeof entry.text === "string" && entry.text) {
      content.push({ type: "text", text: entry.text });
    } else if (entry?.type === "image") {
      const url = entry.url || entry.image_url || entry.imageUrl;
      const match = typeof url === "string" ? url.match(/^data:([^;,]+);base64,(.+)$/s) : null;
      if (match) {
        content.push({ type: "image", source: { type: "base64", media_type: match[1], data: match[2] } });
      }
    }
  }
  return content;
}

function contentText(content) {
  return content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}

// Whether the phone's approval decision lets Claude go ahead.
function permissionDecisionAllows(decision) {
  return decision === "accept" || decision === "acceptForSession";
}

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Turns a failed CLI run into something the phone can show.
function describeFailure({ result, error, stderr }) {
  if (error?.code === "ENOENT") {
    return NOT_INSTALLED_MESSAGE;
  }
  const text = [
    typeof result?.result === "string" ? result.result : "",
    Array.isArray(result?.errors) ? result.errors.join("\n") : "",
    stderr || "",
  ].join("\n");
  if (/authenticat|log ?in|sign in/i.test(text) && /fail|expired|time limit|again/i.test(text)) {
    return LOGIN_MESSAGE;
  }
  const firstLine = text.trim().split("\n").find(Boolean);
  return firstLine || error?.message || "Claude Code stopped before answering.";
}

function createClaudeThreadRouter({
  store,
  sendResponse,
  enabled = true,
  writable = false,
  claudePath = resolveClaudePath(),
  runTurn = null,
  notifyMac = () => {},
  listProcesses = listProcessCommands,
  killProcess = (pid) => process.kill(pid, "SIGTERM"),
  setTimer = setTimeout,
  fileSystem = fs,
  now = () => Date.now(),
  logger = console,
  logPrefix = "[remodex]",
} = {}) {
  const canWrite = enabled && writable && Boolean(claudePath);
  // Conversation processes (unless a test supplies its own turn runner).
  const processPool = runTurn ? null : createClaudeProcessPool();
  const runClaudeTurn = runTurn || processPool.runTurn;
  // sessionId -> { threadId, cwd, title, live, controller }
  const running = new Map();
  // sessionId -> { cwd, createdAt } for conversations started on the phone with no transcript yet.
  const newSessions = new Map();
  // sessionId -> when a phone turn last ended (the transcript changes then too).
  const phoneActivity = new Map();
  // sessionId -> when the phone was warned that the Mac may be using the conversation.
  const macActivityWarnings = new Map();
  // requestId -> { sessionId, threadId, resolve }
  const pendingPermissions = new Map();
  let permissionCounter = 0;

  function send(message) {
    sendResponse(JSON.stringify(message));
  }

  function respond(id, result) {
    send({ id, result });
  }

  function respondError(id, message, errorCode) {
    send({ id, error: { code: -32000, message, data: { errorCode } } });
  }

  function sendNotice(threadId, turnId, message) {
    send({ method: TURN_NOTICE_METHOD, params: { threadId, turnId, message } });
  }

  // Tells the phone, without stopping the turn, when Claude on the Mac also has the conversation open.
  async function noticeIfOpenOnMac(sessionId, entry) {
    const processList = await listProcesses();
    if (running.get(sessionId) !== entry) {
      return;
    }
    if (isOpenInOtherClaude(processList, sessionId, processPool?.pidOf(sessionId) ?? null)) {
      sendNotice(entry.threadId, entry.live.turn.id, OPEN_ON_MAC_NOTICE);
      logger.log(`${logPrefix}[claude] conversation is also open in Claude on the Mac`);
    }
  }

  // The Claude app keeps a conversation in memory and never rereads it, so a message typed there
  // after a phone turn would branch off before that turn. Once the phone turn has settled, the
  // app's idle process for the conversation is ended; the app starts a new one from the
  // transcript the next time it is used there.
  function syncClaudeAppAfterTurn(sessionId, threadId) {
    const stampAtEnd = transcriptStamp(threadId);
    setTimer(async () => {
      try {
        if (running.has(sessionId) || transcriptStamp(threadId) !== stampAtEnd) {
          return;
        }
        const processes = claudeAppProcesses(await listProcesses(), sessionId, processPool?.pidOf(sessionId) ?? null);
        if (processes.length === 0) {
          return;
        }
        if (processes.some((entry) => entry.cpu > MAC_BUSY_CPU_PERCENT)) {
          logger.log(`${logPrefix}[claude] Claude on the Mac is busy; it was not handed this turn`);
          return;
        }
        for (const entry of processes) {
          killProcess(entry.pid);
        }
        logger.log(`${logPrefix}[claude] Claude on the Mac will pick up this turn`);
      } catch (error) {
        logger.warn(`${logPrefix}[claude] could not hand the turn to Claude on the Mac: ${error?.message || error}`);
      }
    }, MAC_SYNC_DELAY_MS);
  }

  // ── Turns ─────────────────────────────────────────────────

  function forwardEvents(threadId, turnId, events) {
    for (const event of events) {
      switch (event.type) {
        case "itemStarted":
          send({ method: "item/started", params: { threadId, turnId, item: event.item } });
          break;
        case "itemCompleted":
          send({ method: "item/completed", params: { threadId, turnId, item: event.item } });
          break;
        case "delta":
          send({
            method: event.item.type === "agentMessage" ? "item/agentMessage/delta" : "item/reasoning/textDelta",
            params: { threadId, turnId, itemId: event.item.id, delta: event.delta, contentIndex: 0 },
          });
          break;
        case "usage":
          send({ method: "thread/tokenUsage/updated", params: { threadId, usage: event.usage } });
          break;
        default:
          break;
      }
    }
  }

  function cancelPendingPermissions(sessionId) {
    for (const [requestId, pending] of pendingPermissions) {
      if (pending.sessionId !== sessionId) {
        continue;
      }
      pendingPermissions.delete(requestId);
      pending.resolve({ allow: false, message: "The user stopped this turn on their phone." });
      send({ method: "serverRequest/resolved", params: { threadId: pending.threadId, requestId } });
    }
  }

  function askPhonePermission(sessionId, request) {
    const entry = running.get(sessionId);
    if (!entry) {
      return Promise.resolve({ allow: false });
    }
    permissionCounter += 1;
    const requestId = `${PERMISSION_ID_PREFIX}${permissionCounter}`;
    const toolName = request.tool_name || request.display_name || "tool";
    const isCommand = toolName === "Bash";
    const message = {
      id: requestId,
      method: isCommand ? "item/commandExecution/requestApproval" : "item/fileChange/requestApproval",
      params: {
        threadId: entry.threadId,
        turnId: entry.live.turn.id,
        itemId: request.tool_use_id || null,
        command: isCommand ? String(request.input?.command || "") : undefined,
        cwd: entry.cwd,
        reason: `Claude wants to use ${describeToolUse(toolName, request.input || {})}`,
      },
    };
    return new Promise((resolve) => {
      pendingPermissions.set(requestId, { sessionId, threadId: entry.threadId, resolve, message });
      send(message);
    });
  }

  // The phone forgets approval prompts when it disconnects, so prompts still waiting are sent
  // again (same id, which the phone replaces) when it opens the conversation or reloads the list.
  function resendPendingPermissions(threadId = null) {
    for (const pending of pendingPermissions.values()) {
      if (!threadId || pending.threadId === threadId) {
        send(pending.message);
      }
    }
  }

  function finishTurn(sessionId, status, errorMessage = null) {
    const entry = running.get(sessionId);
    if (!entry) {
      return;
    }
    running.delete(sessionId);
    cancelPendingPermissions(sessionId);
    const { threadId, live } = entry;
    forwardEvents(threadId, live.turn.id, live.finish(status, errorMessage));
    phoneActivity.set(sessionId, now());
    send({
      method: "turn/completed",
      params: {
        threadId,
        turnId: live.turn.id,
        turn: { id: live.turn.id, status, items: [], error: errorMessage ? { message: errorMessage } : null },
      },
    });
    logger.log(`${logPrefix}[claude] turn ${status}`);
    if (status !== "interrupted") {
      try {
        notifyMac({ title: entry.title, status });
      } catch {
        // Notifications are best effort.
      }
    }
  }

  function transcriptChangedAt(summary) {
    try {
      return fileSystem.statSync(summary.filePath).mtimeMs;
    } catch {
      return 0;
    }
  }

  // The transcript's current state; a conversation process is reused only while it is unchanged.
  function transcriptStamp(threadId) {
    const summary = store.findSession(threadId);
    if (!summary) {
      return null;
    }
    try {
      const stat = fileSystem.statSync(summary.filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  // Refuses once when the Mac touched the conversation recently and the phone did not.
  function checkMacActivity(sessionId, summary) {
    const changedAt = transcriptChangedAt(summary);
    const current = now();
    const phoneAt = phoneActivity.get(sessionId) || 0;
    const macRecentlyActive = current - changedAt < MAC_ACTIVITY_WINDOW_MS && changedAt > phoneAt + 1000;
    if (!macRecentlyActive) {
      return;
    }
    const warnedAt = macActivityWarnings.get(sessionId) || 0;
    if (current - warnedAt < MAC_ACTIVITY_CONFIRM_MS) {
      macActivityWarnings.delete(sessionId);
      return;
    }
    macActivityWarnings.set(sessionId, current);
    throw codedError(MAC_ACTIVE_MESSAGE, "claude_session_active_on_mac");
  }

  function startTurn(threadId, params) {
    const sessionId = toClaudeSessionId(threadId);
    if (running.has(sessionId)) {
      throw codedError(BUSY_MESSAGE, "claude_busy");
    }
    const content = toClaudeContent(params?.input);
    if (content.length === 0) {
      throw codedError("Type a message for Claude.", "claude_empty_prompt");
    }

    const summary = store.findSession(threadId);
    const pendingNew = newSessions.get(sessionId);
    if (!summary && !pendingNew) {
      throw codedError("This Claude Code conversation is no longer on your Mac.", "claude_session_missing");
    }
    if (summary) {
      checkMacActivity(sessionId, summary);
    }
    const cwd = summary?.cwd || pendingNew.cwd;
    const resume = Boolean(summary);

    // Same id as the transcript's user record, so the turn is not shown twice once it is saved.
    const turnId = crypto.randomUUID();
    const live = createClaudeLiveTurn({ threadId, turnId, cwd, userText: contentText(content) });
    const entry = { threadId, cwd, live, title: summary?.title || "New Claude chat", controller: null };
    running.set(sessionId, entry);
    send({ method: "turn/started", params: { threadId, turnId, turn: { id: turnId, status: "inProgress", items: [] } } });
    const { model, effort, permissionMode } = claudeRuntimeChoice(params);
    logger.log(`${logPrefix}[claude] turn started (model ${model || "default"}, effort ${effort || "default"}${permissionMode ? ", full access" : ""})`);
    if (resume) {
      noticeIfOpenOnMac(sessionId, entry).catch(() => {});
    }

    entry.controller = runClaudeTurn({
      commandPath: claudePath,
      cwd,
      sessionId,
      resume,
      model,
      effort,
      permissionMode,
      content,
      messageUuid: turnId,
      transcriptStamp: () => transcriptStamp(threadId),
      // An idle process saves its resume point as it ends; that is the phone's own change.
      onClosed: () => phoneActivity.set(sessionId, now()),
      onMessage: (message) => {
        if (running.get(sessionId) === entry) {
          forwardEvents(threadId, turnId, live.apply(message));
        }
      },
      onPermission: (request) => askPhonePermission(sessionId, request),
      onStall: () => {
        if (running.get(sessionId) === entry) {
          sendNotice(threadId, turnId, STALL_NOTICE);
          logger.log(`${logPrefix}[claude] Claude has not taken the turn in yet`);
        }
      },
      onDone: (outcome) => {
        if (newSessions.has(sessionId) && store.findSession(threadId)) {
          newSessions.delete(sessionId);
        }
        if (!outcome.stalled) {
          syncClaudeAppAfterTurn(sessionId, threadId);
        }
        if (outcome.stalled) {
          finishTurn(sessionId, "failed", STALL_FAILED_MESSAGE);
        } else if (outcome.interrupted) {
          finishTurn(sessionId, "interrupted");
        } else if (outcome.result && !outcome.result.is_error) {
          finishTurn(sessionId, "completed");
        } else {
          finishTurn(sessionId, "failed", describeFailure(outcome));
        }
      },
    });

    return { turn: { id: turnId, status: "inProgress", items: [] } };
  }

  // Adds the phone's message to the running turn; with nothing running it starts a new turn.
  function steerTurn(threadId, params) {
    const sessionId = toClaudeSessionId(threadId);
    const entry = running.get(sessionId);
    if (!entry) {
      return startTurn(threadId, params);
    }
    const content = toClaudeContent(params?.input);
    if (content.length === 0) {
      throw codedError("Type a message for Claude.", "claude_empty_prompt");
    }
    if (!entry.controller?.steer?.(content, crypto.randomUUID())) {
      throw codedError(BUSY_MESSAGE, "claude_busy");
    }
    logger.log(`${logPrefix}[claude] message added to the running turn`);
    return { turnId: entry.live.turn.id };
  }

  function interruptTurn(threadId) {
    const sessionId = toClaudeSessionId(threadId);
    const entry = running.get(sessionId);
    if (entry) {
      cancelPendingPermissions(sessionId);
      entry.controller?.interrupt();
    }
    return {};
  }

  function newThreadObject(sessionId) {
    const pending = newSessions.get(sessionId);
    return {
      id: toClaudeThreadId(sessionId),
      title: "New Claude chat",
      name: "New Claude chat",
      preview: "",
      createdAt: pending.createdAt,
      updatedAt: pending.createdAt,
      cwd: pending.cwd,
      modelProvider: "anthropic",
      metadata: { provider: CLAUDE_PROVIDER, readOnly: false, claudeSessionId: sessionId },
    };
  }

  function startThread(params) {
    const cwd = typeof params?.cwd === "string" ? params.cwd.trim() : "";
    let isDirectory = false;
    try {
      isDirectory = Boolean(cwd) && fileSystem.statSync(cwd).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw codedError("Choose a project folder on your Mac for the new Claude chat.", "claude_cwd_required");
    }
    const sessionId = crypto.randomUUID();
    newSessions.set(sessionId, { cwd, createdAt: Math.floor(now() / 1000) });
    const thread = newThreadObject(sessionId);
    send({ method: "thread/started", params: { thread } });
    logger.log(`${logPrefix}[claude] new conversation started`);
    return { thread };
  }

  // ── Phone -> bridge ───────────────────────────────────────

  // Conversations started on the phone have no transcript until their first turn finishes writing.
  function isUnsavedNewSession(threadId) {
    return newSessions.has(toClaudeSessionId(threadId)) && !store.findSession(threadId);
  }

  function liveTurns(threadId) {
    const entry = running.get(toClaudeSessionId(threadId));
    return entry ? [entry.live.turn] : [];
  }

  async function readThread(threadId, includeTurns) {
    if (isUnsavedNewSession(threadId)) {
      const thread = newThreadObject(toClaudeSessionId(threadId));
      if (includeTurns) {
        thread.turns = liveTurns(threadId);
      }
      return thread;
    }
    const thread = await store.readThread(threadId, { includeTurns });
    if (includeTurns && Array.isArray(thread?.turns)) {
      thread.turns = withLiveTurn(thread.turns, threadId, false);
    }
    return thread;
  }

  // A running turn replaces its half-written transcript copy, so the phone sees it in progress
  // (and can find it to stop it).
  function withLiveTurn(turns, threadId, newestFirst) {
    const [live] = liveTurns(threadId);
    if (!live) {
      return turns;
    }
    const others = turns.filter((turn) => turn?.id !== live.id);
    return newestFirst ? [live, ...others] : [...others, live];
  }

  async function listTurns(threadId, params) {
    if (isUnsavedNewSession(threadId)) {
      return { data: liveTurns(threadId), nextCursor: null };
    }
    const result = await store.listTurns(threadId, {
      limit: params?.limit,
      cursor: params?.cursor,
      sortDirection: params?.sortDirection,
    });
    const newestFirst = params?.sortDirection !== "asc";
    const holdsNewest = newestFirst ? !params?.cursor : !result?.nextCursor;
    if (holdsNewest && Array.isArray(result?.data)) {
      result.data = withLiveTurn(result.data, threadId, newestFirst);
    }
    return result;
  }

  async function answer(method, params, threadId) {
    switch (method) {
      case "thread/read":
        return { thread: await readThread(threadId, params?.includeTurns === true) };
      case "thread/resume":
        return { thread: await readThread(threadId, params?.excludeTurns !== true) };
      case "thread/turns/list":
        return listTurns(threadId, params);
      case "thread/unsubscribe":
        return { status: "ok" };
      case "thread/contextWindow/read":
        return { threadId, usage: running.get(toClaudeSessionId(threadId))?.live.usage || null };
      default:
        break;
    }
    if (!canWrite) {
      return null;
    }
    switch (method) {
      case "turn/start":
        return startTurn(threadId, params);
      case "turn/interrupt":
        return interruptTurn(threadId);
      case "turn/steer":
        return steerTurn(threadId, params);
      default:
        throw codedError(
          "Gogodex can't do that with Claude Code conversations yet. Gogodex 目前還不能對 Claude Code 對話做這個操作。",
          "claude_unsupported"
        );
    }
  }

  function handlePermissionResponse(message) {
    const pending = pendingPermissions.get(message.id);
    if (!pending) {
      return false;
    }
    pendingPermissions.delete(message.id);
    const decision = message.result?.decision;
    const allow = !message.error && permissionDecisionAllows(decision);
    pending.resolve({ allow });
    logger.log(`${logPrefix}[claude] permission answered: ${typeof decision === "string" ? decision : "cancelled"}`);
    return true;
  }

  function answerAndRespond(id, method, work) {
    Promise.resolve()
      .then(work)
      .then((result) => {
        if (result == null) {
          logger.log(`${logPrefix}[claude] ${method} refused: Claude conversations are read-only`);
          respondError(id, CLAUDE_READ_ONLY_MESSAGE, READ_ONLY_ERROR_CODE);
          return;
        }
        respond(id, result);
      })
      .catch((error) => {
        const code = typeof error?.code === "string" ? error.code : "claude_thread_failed";
        if (!QUIET_ERROR_CODES.has(code) && !method.startsWith("workspace/checkpoint")) {
          logger.warn(`${logPrefix}[claude] ${method} failed: ${error?.message || error}`);
        }
        respondError(id, error?.message || "Claude Code could not do that.", code);
      });
  }

  // Handles any phone message that targets a Claude conversation. Returns true when handled.
  function handlePhoneMessage(rawMessage) {
    if (!enabled || typeof rawMessage !== "string" || !rawMessage.includes("claude")) {
      return false;
    }
    const parsed = safeParse(rawMessage);
    if (!parsed) {
      return false;
    }
    if (!parsed.method && typeof parsed.id === "string" && parsed.id.startsWith(PERMISSION_ID_PREFIX)) {
      return handlePermissionResponse(parsed);
    }
    const method = typeof parsed.method === "string" ? parsed.method : "";
    if (!method) {
      return false;
    }
    if (method === "model/list" && parsed.params?.[NEW_THREAD_PROVIDER_PARAM] === CLAUDE_PROVIDER) {
      if (parsed.id != null) {
        respond(parsed.id, claudeModelList());
      }
      return true;
    }
    if (method === "thread/start" && parsed.params?.[NEW_THREAD_PROVIDER_PARAM] === CLAUDE_PROVIDER) {
      if (parsed.id != null) {
        answerAndRespond(parsed.id, method, () => {
          if (!canWrite) {
            throw codedError(CLAUDE_READ_ONLY_MESSAGE, READ_ONLY_ERROR_CODE);
          }
          return startThread(parsed.params);
        });
      }
      return true;
    }
    const threadId = readThreadId(parsed.params);
    if (!isClaudeThreadId(threadId)) {
      return false;
    }
    // Notifications about a Claude conversation have nothing to act on in Codex.
    if (parsed.id == null) {
      return true;
    }
    answerAndRespond(parsed.id, method, () => answer(method, parsed.params, threadId));
    if (method === "thread/read" || method === "thread/resume") {
      setImmediate(() => resendPendingPermissions(threadId));
    }
    return true;
  }

  // Removes the provider opt-in before params reach Codex; reports whether Claude was requested.
  function takeProviderParams(params = {}) {
    if (!Object.prototype.hasOwnProperty.call(params, CLAUDE_PROVIDERS_PARAM)) {
      return { params, wantsClaude: false };
    }
    const { [CLAUDE_PROVIDERS_PARAM]: providers, ...rest } = params;
    const wantsClaude = enabled
      && Array.isArray(providers)
      && providers.includes(CLAUDE_PROVIDER)
      && isBlankCursor(rest.cursor)
      && rest.archived !== true;
    if (wantsClaude) {
      setImmediate(() => resendPendingPermissions());
    }
    return { params: rest, wantsClaude };
  }

  // Adds Claude conversations (and ones just started on the phone) to a Codex thread/list result.
  function mergeIntoThreadList(result) {
    let claudeThreads = [];
    try {
      claudeThreads = store.listThreads();
    } catch (error) {
      logger.warn(`${logPrefix}[claude] listing failed: ${error?.message || error}`);
      return result;
    }
    const listedIds = new Set(claudeThreads.map((thread) => thread.id));
    for (const sessionId of newSessions.keys()) {
      if (!listedIds.has(toClaudeThreadId(sessionId))) {
        claudeThreads.unshift(newThreadObject(sessionId));
      }
    }
    if (claudeThreads.length === 0) {
      return result;
    }
    const listKey = ["data", "items", "threads"].find((key) => Array.isArray(result?.[key])) || "data";
    const codexThreads = Array.isArray(result?.[listKey]) ? result[listKey] : [];
    return { ...(result || {}), [listKey]: [...codexThreads, ...claudeThreads] };
  }

  // Ends running turns and idle conversation processes (bridge shutdown).
  function stop() {
    for (const [sessionId, entry] of running) {
      cancelPendingPermissions(sessionId);
      entry.controller?.kill?.();
    }
    processPool?.closeAll();
  }

  return {
    canStartThreads: () => canWrite,
    handlePhoneMessage,
    mergeIntoThreadList,
    stop,
    takeProviderParams,
  };
}

module.exports = {
  CLAUDE_PROVIDERS_PARAM,
  claudeRuntimeChoice,
  claudeAppProcesses,
  createClaudeThreadRouter,
  isOpenInOtherClaude,
  permissionDecisionAllows,
  readClaudeSessionsEnabledFromEnv,
  readClaudeWritableFromEnv,
  toClaudeContent,
};
