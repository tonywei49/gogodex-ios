// FILE: claude-thread-router.js
// Purpose: Answers phone requests about Claude Code conversations from the bridge (they never reach
//          Codex) and adds Claude conversations to thread/list for apps that ask for them.
//          Claude conversations are read-only for now: reads are served from the local transcript,
//          everything that would change a conversation gets a clear "read-only" error.
// Layer: Bridge helper
// Exports: createClaudeThreadRouter, CLAUDE_PROVIDERS_PARAM, readClaudeSessionsEnabledFromEnv
// Depends on: ./claude-session-store

const { CLAUDE_READ_ONLY_MESSAGE, isClaudeThreadId } = require("./claude-session-store");

// Apps that can show Claude conversations send `gogodexProviders: ["claude"]` with thread/list.
const CLAUDE_PROVIDERS_PARAM = "gogodexProviders";
const CLAUDE_PROVIDER = "claude";
const CLAUDE_THREAD_PATTERN = /"claude-/;
const READ_ONLY_ERROR_CODE = "claude_thread_read_only";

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

// Reads GOGODEX_CLAUDE_SESSIONS ("0", "false" or "off" turns Claude conversations off).
function readClaudeSessionsEnabledFromEnv(env = process.env) {
  const raw = typeof env?.GOGODEX_CLAUDE_SESSIONS === "string" ? env.GOGODEX_CLAUDE_SESSIONS.trim().toLowerCase() : "";
  return !["0", "false", "off", "no"].includes(raw);
}

function createClaudeThreadRouter({
  store,
  sendResponse,
  enabled = true,
  logger = console,
  logPrefix = "[remodex]",
} = {}) {
  function respond(id, result) {
    sendResponse(JSON.stringify({ id, result }));
  }

  function respondError(id, message, errorCode) {
    sendResponse(JSON.stringify({
      id,
      error: { code: -32000, message, data: { errorCode } },
    }));
  }

  async function answer(id, method, params) {
    const threadId = readThreadId(params);
    switch (method) {
      case "thread/read":
        return { thread: await store.readThread(threadId, { includeTurns: params?.includeTurns === true }) };
      case "thread/resume":
        return { thread: await store.readThread(threadId, { includeTurns: params?.excludeTurns !== true }) };
      case "thread/turns/list":
        return store.listTurns(threadId, {
          limit: params?.limit,
          cursor: params?.cursor,
          sortDirection: params?.sortDirection,
        });
      case "thread/unsubscribe":
        return { status: "ok" };
      // Claude transcripts carry no Codex context-window usage; the app falls back to its default.
      case "thread/contextWindow/read":
        return { threadId, usage: null };
      default:
        return null;
    }
  }

  // Handles any phone message that targets a Claude conversation. Returns true when handled.
  function handlePhoneMessage(rawMessage) {
    if (!enabled || typeof rawMessage !== "string" || !CLAUDE_THREAD_PATTERN.test(rawMessage)) {
      return false;
    }
    const parsed = safeParse(rawMessage);
    const method = typeof parsed?.method === "string" ? parsed.method : "";
    if (!method || !isClaudeThreadId(readThreadId(parsed.params))) {
      return false;
    }
    // Notifications about a Claude conversation have nothing to act on in Codex.
    if (parsed.id == null) {
      return true;
    }

    answer(parsed.id, method, parsed.params)
      .then((result) => {
        if (result == null) {
          logger.log(`${logPrefix}[claude] ${method} refused: Claude conversations are read-only`);
          respondError(parsed.id, CLAUDE_READ_ONLY_MESSAGE, READ_ONLY_ERROR_CODE);
          return;
        }
        respond(parsed.id, result);
      })
      .catch((error) => {
        logger.warn(`${logPrefix}[claude] ${method} failed: ${error?.message || error}`);
        respondError(parsed.id, error?.message || "Could not read the Claude Code conversation.", error?.code || "claude_thread_failed");
      });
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
    return { params: rest, wantsClaude };
  }

  // Adds Claude conversations to the first page of a Codex thread/list result.
  function mergeIntoThreadList(result) {
    let claudeThreads = [];
    try {
      claudeThreads = store.listThreads();
    } catch (error) {
      logger.warn(`${logPrefix}[claude] listing failed: ${error?.message || error}`);
      return result;
    }
    if (claudeThreads.length === 0) {
      return result;
    }
    const listKey = ["data", "items", "threads"].find((key) => Array.isArray(result?.[key])) || "data";
    const codexThreads = Array.isArray(result?.[listKey]) ? result[listKey] : [];
    logger.log(`${logPrefix}[claude] added ${claudeThreads.length} Claude Code conversations to thread/list`);
    return { ...(result || {}), [listKey]: [...codexThreads, ...claudeThreads] };
  }

  return {
    handlePhoneMessage,
    mergeIntoThreadList,
    takeProviderParams,
  };
}

module.exports = {
  CLAUDE_PROVIDERS_PARAM,
  createClaudeThreadRouter,
  readClaudeSessionsEnabledFromEnv,
};
