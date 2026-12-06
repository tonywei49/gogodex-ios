// FILE: antigravity-thread-router.js
// Purpose: Answers phone requests about Antigravity conversations from the bridge (they never reach
//          Codex). Conversations made by the Antigravity CLI are served through `agy acp`: the phone
//          can read, continue, stop and approve them. Conversations from the Antigravity desktop app
//          are listed with their titles only, because Google's ACP server refuses to open them.
// Layer: Bridge helper
// Exports: createAntigravityThreadRouter, readAntigravityEnabledFromEnv, ANTIGRAVITY_PROVIDER
// Depends on: ./antigravity-acp-client, ./antigravity-turns, ./antigravity-desktop-store

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createAntigravityAcpClient, resolveAgyPath } = require("./antigravity-acp-client");
const { createAntigravityTurnLog, publicItem } = require("./antigravity-turns");
const { createAntigravityDesktopStore, isAntigravityDesktopThreadId } = require("./antigravity-desktop-store");

const ANTIGRAVITY_PROVIDER = "antigravity";
const PROVIDERS_PARAM = "gogodexProviders";
const NEW_THREAD_PROVIDER_PARAM = "gogodexProvider";
const THREAD_ID_PREFIX = "agy-";
const PERMISSION_ID_PREFIX = "agy-perm-";
const HISTORY_FRESH_MS = 15 * 1000;
const LIST_CACHE_MS = 5 * 1000;
// Starting `agy acp` takes a few seconds. The first thread/list waits for it; later ones wait briefly,
// then use the last known list while the refresh finishes in the background.
const FIRST_LIST_WAIT_MS = 8 * 1000;
const LIST_WAIT_MS = 2500;
const MAX_LIST_PAGES = 10;
// ACP config options that hold the model and the thinking level.
const MODEL_CONFIG_ID = "model";
const EFFORT_CONFIG_ID = "thought_level";
// How long the model list read from Antigravity is reused.

const DESKTOP_READ_ONLY_MESSAGE =
  "Google doesn't let other apps open Antigravity desktop conversations yet. Continue this chat in Antigravity on your Mac. "
  + "這是 Antigravity 桌面 App 的對話，Google 目前不開放其他 App 開啟，請在 Mac 上的 Antigravity 繼續。";
const UNSUPPORTED_MESSAGE =
  "This action isn't available for Antigravity conversations yet. "
  + "Antigravity 對話暫時不支援這個操作。";
const BUSY_MESSAGE =
  "Antigravity is still working on this conversation. Wait for it to finish or stop it first. "
  + "Antigravity 還在處理這個對話，請等它完成或先停止。";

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

function isAntigravityThreadId(value) {
  return typeof value === "string" && value.startsWith(THREAD_ID_PREFIX) && value.length > THREAD_ID_PREFIX.length
    && !value.startsWith(PERMISSION_ID_PREFIX);
}

function toThreadId(sessionId) {
  return `${THREAD_ID_PREFIX}${sessionId}`;
}

function isBlankCursor(cursor) {
  return cursor == null || (typeof cursor === "string" && cursor.trim() === "");
}

function toUnixSeconds(value) {
  const millis = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : null;
}

// Reads GOGODEX_ANTIGRAVITY ("0", "false", "off" or "no" turns Antigravity conversations off).
function readAntigravityEnabledFromEnv(env = process.env) {
  const raw = typeof env?.GOGODEX_ANTIGRAVITY === "string" ? env.GOGODEX_ANTIGRAVITY.trim().toLowerCase() : "";
  return !["0", "false", "off", "no"].includes(raw);
}

// Phone turn input -> ACP prompt blocks. Images arrive as data URLs.
function toPromptBlocks(input) {
  const blocks = [];
  for (const entry of Array.isArray(input) ? input : []) {
    if (entry?.type === "text" && typeof entry.text === "string" && entry.text) {
      blocks.push({ type: "text", text: entry.text });
    } else if (entry?.type === "image") {
      const url = entry.url || entry.image_url || entry.imageUrl;
      const match = typeof url === "string" ? url.match(/^data:([^;,]+);base64,(.+)$/s) : null;
      if (match) {
        blocks.push({ type: "image", mimeType: match[1], data: match[2] });
      }
    }
  }
  return blocks;
}

function promptText(blocks) {
  return blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}

// Picks the ACP permission option for the phone's approval decision.
function selectPermissionOutcome(decision, options = []) {
  const byKind = (...kinds) => kinds.map((kind) => options.find((option) => option?.kind === kind)).find(Boolean);
  let option = null;
  switch (decision) {
    case "accept":
      option = byKind("allow_once", "allow_always");
      break;
    case "acceptForSession":
      option = byKind("allow_always", "allow_once");
      break;
    case "decline":
      option = byKind("reject_once", "reject_always");
      break;
    default:
      break;
  }
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } };
}

function toolCommandText(toolCall) {
  const input = toolCall?.rawInput || {};
  const command = input.command || input.CommandLine || input.commandLine;
  return typeof command === "string" && command.trim() ? command.trim() : String(toolCall?.title || "Run a command");
}

function findConfigOption(configOptions, id) {
  return Array.isArray(configOptions) ? configOptions.find((option) => option?.id === id) || null : null;
}

// Each session's current model and thinking level, from ACP's config options.
function readConfigValues(configOptions) {
  return {
    model: findConfigOption(configOptions, MODEL_CONFIG_ID)?.currentValue ?? null,
    effort: findConfigOption(configOptions, EFFORT_CONFIG_ID)?.currentValue ?? null,
  };
}

// ACP's model and thinking-level options in the shape of Codex's model/list.
function toModelList(configOptions) {
  const modelOption = findConfigOption(configOptions, MODEL_CONFIG_ID);
  const effortOption = findConfigOption(configOptions, EFFORT_CONFIG_ID);
  const efforts = Array.isArray(effortOption?.options)
    ? effortOption.options.map((option) => ({ reasoningEffort: String(option.value), description: option.name || "" }))
    : [];
  const models = Array.isArray(modelOption?.options) ? modelOption.options : [];
  return {
    provider: ANTIGRAVITY_PROVIDER,
    data: models.map((option) => ({
      id: String(option.value),
      model: String(option.value),
      displayName: option.name || String(option.value),
      description: option.description || "",
      isDefault: option.value === modelOption.currentValue,
      supportsFastMode: false,
      supportedReasoningEfforts: efforts,
      defaultReasoningEffort: effortOption?.currentValue ?? null,
    })),
    nextCursor: null,
  };
}

function createAntigravityThreadRouter({
  sendToPhone,
  enabled = true,
  createClient = createAntigravityAcpClient,
  desktopStore = createAntigravityDesktopStore({}),
  agyPath = resolveAgyPath(),
  clientVersion = "",
  logger = console,
  logPrefix = "[remodex]",
} = {}) {
  const sessions = new Map();
  const pendingPermissions = new Map();
  let permissionCounter = 0;
  let listCache = null;
  let lastLoggedListCounts = "";
  let listInFlight = null;
  let hasListed = false;
  let modelListCache = null;

  const client = createClient({
    commandPath: agyPath,
    clientVersion,
    logger,
    logPrefix,
    isBusy: () => [...sessions.values()].some((state) => state.running),
    onNotification: handleAgentNotification,
    onRequest: handleAgentRequest,
    onExit: handleAgentExit,
  });

  function send(message) {
    sendToPhone(JSON.stringify(message));
  }

  function respond(id, result) {
    send({ id, result });
  }

  function respondError(id, message, errorCode) {
    send({ id, error: { code: -32000, message, data: { errorCode } } });
  }

  // ── Session state ─────────────────────────────────────────

  function upsertSession(entry) {
    const sessionId = entry?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) {
      return null;
    }
    let state = sessions.get(sessionId);
    if (!state) {
      state = {
        sessionId,
        threadId: toThreadId(sessionId),
        cwd: entry.cwd || null,
        title: null,
        updatedAt: null,
        log: null,
        loaded: false,
        loadPromise: null,
        syncedAt: 0,
        running: null,
        config: { model: null, effort: null },
      };
      sessions.set(sessionId, state);
    }
    if (entry.cwd) {
      state.cwd = entry.cwd;
    }
    if (typeof entry.title === "string" && entry.title.trim()) {
      state.title = entry.title.trim();
    }
    if (entry.updatedAt) {
      state.updatedAt = toUnixSeconds(entry.updatedAt) ?? state.updatedAt;
    }
    return state;
  }

  function toThreadObject(state) {
    const title = state.log?.title || state.title || "Antigravity conversation";
    return {
      id: state.threadId,
      title,
      name: title,
      preview: title,
      createdAt: state.updatedAt,
      updatedAt: state.updatedAt,
      cwd: state.cwd,
      modelProvider: "google",
      metadata: { provider: ANTIGRAVITY_PROVIDER, antigravitySessionId: state.sessionId },
    };
  }

  async function listSessions() {
    if (listCache && Date.now() - listCache.at < LIST_CACHE_MS) {
      return listCache.states;
    }
    if (!listInFlight) {
      listInFlight = (async () => {
        const seen = [];
        let cursor = null;
        for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
          const result = await client.request("session/list", cursor ? { cursor } : {});
          for (const entry of Array.isArray(result?.sessions) ? result.sessions : []) {
            const state = upsertSession(entry);
            if (state) {
              seen.push(state);
            }
          }
          cursor = result?.nextCursor || null;
          if (!cursor) {
            break;
          }
        }
        listCache = { at: Date.now(), states: seen };
        hasListed = true;
        return seen;
      })().finally(() => {
        listInFlight = null;
      });
    }
    return listInFlight;
  }

  async function requireSession(threadId) {
    const sessionId = threadId.slice(THREAD_ID_PREFIX.length);
    if (!sessions.has(sessionId)) {
      listCache = null;
      await listSessions();
    }
    const state = sessions.get(sessionId);
    if (!state) {
      const error = new Error("This Antigravity conversation is no longer on your Mac.");
      error.code = "antigravity_session_missing";
      throw error;
    }
    return state;
  }

  // Replays the conversation through session/load. ACP streams the history as session/update
  // notifications before it answers, so the replayed log is complete when the request resolves.
  function loadSession(state) {
    if (state.loadPromise) {
      return state.loadPromise;
    }
    state.replayLog = createAntigravityTurnLog({ threadId: state.threadId, cwd: state.cwd });
    state.loadPromise = client.request("session/load", { sessionId: state.sessionId, cwd: state.cwd, mcpServers: [] })
      .then((result) => {
        if (Array.isArray(result?.configOptions)) {
          state.config = readConfigValues(result.configOptions);
        }
        state.replayLog.finishTurn("completed");
        state.log = state.replayLog;
        state.loaded = true;
        state.syncedAt = Date.now();
      })
      .finally(() => {
        state.replayLog = null;
        state.loadPromise = null;
      });
    return state.loadPromise;
  }

  async function ensureHistory(state) {
    if (state.running) {
      return;
    }
    if (state.loaded && Date.now() - state.syncedAt < HISTORY_FRESH_MS) {
      return;
    }
    await loadSession(state);
  }

  // ── Agent -> bridge ───────────────────────────────────────

  function forwardEvents(state, events) {
    const threadId = state.threadId;
    for (const event of events) {
      switch (event.type) {
        case "itemStarted":
          send({ method: "item/started", params: { threadId, turnId: event.turn.id, item: publicItem(event.item) } });
          break;
        case "itemCompleted":
          send({ method: "item/completed", params: { threadId, turnId: event.turn.id, item: publicItem(event.item) } });
          break;
        case "delta":
          send({
            method: event.item.type === "agentMessage" ? "item/agentMessage/delta" : "item/reasoning/textDelta",
            params: { threadId, turnId: event.turn.id, itemId: event.item.id, delta: event.delta, contentIndex: 0 },
          });
          break;
        case "usage":
          send({ method: "thread/tokenUsage/updated", params: { threadId, usage: event.usage } });
          break;
        case "title":
          send({ method: "thread/name/updated", params: { threadId, thread_id: threadId, name: event.title, title: event.title } });
          break;
        default:
          break;
      }
    }
  }

  function handleAgentNotification(method, params) {
    if (method !== "session/update") {
      return;
    }
    const state = sessions.get(params?.sessionId);
    if (!state || !params.update) {
      return;
    }
    if (params.update.sessionUpdate === "config_option_update") {
      state.config = readConfigValues(params.update.configOptions);
      return;
    }
    if (state.replayLog) {
      state.replayLog.apply(params.update, { replay: true });
      return;
    }
    if (!state.log) {
      return;
    }
    const events = state.log.apply(params.update);
    if (state.running) {
      forwardEvents(state, events);
    }
  }

  async function handleAgentRequest(method, params) {
    if (method !== "session/request_permission") {
      const error = new Error(`Unsupported request: ${method}`);
      error.code = -32601;
      throw error;
    }
    const state = sessions.get(params?.sessionId);
    if (!state?.running) {
      return { outcome: { outcome: "cancelled" } };
    }
    permissionCounter += 1;
    const requestId = `${PERMISSION_ID_PREFIX}${permissionCounter}`;
    const toolCall = params.toolCall || {};
    const isCommand = toolCall.kind === "execute";
    return new Promise((resolve) => {
      pendingPermissions.set(requestId, { sessionId: state.sessionId, threadId: state.threadId, options: params.options || [], resolve });
      send({
        id: requestId,
        method: isCommand ? "item/commandExecution/requestApproval" : "item/fileChange/requestApproval",
        params: {
          threadId: state.threadId,
          turnId: state.running.turnId,
          itemId: toolCall.toolCallId || null,
          command: isCommand ? toolCommandText(toolCall) : undefined,
          cwd: state.cwd,
          reason: String(toolCall.title || "Antigravity wants to make a change."),
        },
      });
    });
  }

  // Answers the agent for every open permission prompt of a session (stop, turn end, crash).
  function cancelPendingPermissions(sessionId) {
    for (const [requestId, pending] of pendingPermissions) {
      if (pending.sessionId !== sessionId) {
        continue;
      }
      pendingPermissions.delete(requestId);
      pending.resolve({ outcome: { outcome: "cancelled" } });
      send({ method: "serverRequest/resolved", params: { threadId: pending.threadId, requestId } });
    }
  }

  function handleAgentExit(reason) {
    listCache = null;
    for (const state of sessions.values()) {
      state.loaded = false;
      if (state.running) {
        finishRunningTurn(state, "failed", reason?.message || "Antigravity stopped unexpectedly.");
      }
    }
  }

  // ── Turns ─────────────────────────────────────────────────

  function finishRunningTurn(state, status, errorMessage = null) {
    const running = state.running;
    if (!running) {
      return;
    }
    cancelPendingPermissions(state.sessionId);
    forwardEvents(state, state.log ? state.log.finishTurn(status, errorMessage) : []);
    state.running = null;
    state.syncedAt = Date.now();
    state.updatedAt = Math.floor(Date.now() / 1000);
    send({
      method: "turn/completed",
      params: {
        threadId: state.threadId,
        turnId: running.turnId,
        turn: { id: running.turnId, status, items: [], error: errorMessage ? { message: errorMessage } : null },
      },
    });
    logger.log(`${logPrefix}[antigravity] turn ${status}`);
  }

  async function startTurn(state, params) {
    if (state.running) {
      const error = new Error(BUSY_MESSAGE);
      error.code = "antigravity_busy";
      throw error;
    }
    const prompt = toPromptBlocks(params?.input);
    if (prompt.length === 0) {
      const error = new Error("Type a message for Antigravity.");
      error.code = "antigravity_empty_prompt";
      throw error;
    }
    if (!state.loaded || Date.now() - state.syncedAt >= HISTORY_FRESH_MS) {
      await loadSession(state);
    }
    if (state.running) {
      const error = new Error(BUSY_MESSAGE);
      error.code = "antigravity_busy";
      throw error;
    }
    await applyRuntimeChoice(state, params);

    const turn = state.log.beginTurn({ userText: promptText(prompt) });
    state.running = { turnId: turn.id };
    send({ method: "turn/started", params: { threadId: state.threadId, turnId: turn.id, turn: { id: turn.id, status: "inProgress", items: [] } } });
    logger.log(`${logPrefix}[antigravity] turn started`);

    client.request("session/prompt", { sessionId: state.sessionId, prompt }, { timeoutMs: 0 })
      .then((result) => {
        const stopReason = result?.stopReason;
        if (stopReason === "cancelled") {
          finishRunningTurn(state, "interrupted");
        } else if (stopReason === "refusal") {
          finishRunningTurn(state, "failed", "Antigravity declined to answer this message.");
        } else {
          finishRunningTurn(state, "completed");
        }
      })
      .catch((error) => {
        finishRunningTurn(state, "failed", error?.message || "Antigravity could not answer.");
      });

    return { turn: { id: turn.id, status: "inProgress", items: [] } };
  }

  // Switches the conversation to the model and thinking level picked on the phone. A model that
  // is not Antigravity's own (an older app sends its Codex model) leaves both alone.
  async function applyRuntimeChoice(state, params) {
    const model = typeof params?.model === "string" ? params.model.trim() : "";
    const effort = typeof params?.effort === "string" ? params.effort.trim() : "";
    if (!model) {
      return;
    }
    let known;
    try {
      known = await loadModelOptions();
    } catch (error) {
      logger.warn(`${logPrefix}[antigravity] could not read models: ${error?.message || error}`);
      return;
    }
    const isOffered = (configId, value) => Boolean(findConfigOption(known, configId)?.options?.some((entry) => entry.value === value));
    if (!isOffered(MODEL_CONFIG_ID, model)) {
      return;
    }
    const wanted = [[MODEL_CONFIG_ID, "model", model]];
    if (effort && isOffered(EFFORT_CONFIG_ID, effort)) {
      wanted.push([EFFORT_CONFIG_ID, "effort", effort]);
    }
    for (const [configId, key, value] of wanted) {
      if (state.config[key] === value) {
        continue;
      }
      try {
        const result = await client.request("session/set_config_option", { sessionId: state.sessionId, configId, value });
        state.config = Array.isArray(result?.configOptions) ? readConfigValues(result.configOptions) : { ...state.config, [key]: value };
        logger.log(`${logPrefix}[antigravity] ${configId} set to ${value}`);
      } catch (error) {
        logger.warn(`${logPrefix}[antigravity] could not set ${configId}: ${error?.message || error}`);
      }
    }
  }

  // Antigravity's models and thinking levels, read once per bridge run from a throwaway session.
  // agy keeps an empty conversation file for it (not shown in its lists), so it is not re-read.
  function loadModelOptions() {
    if (!modelListCache) {
      modelListCache = readModelOptions().then((configOptions) => {
        if (!configOptions.length) {
          modelListCache = null;
        }
        return configOptions;
      }, (error) => {
        modelListCache = null;
        throw error;
      });
    }
    return modelListCache;
  }

  async function readModelOptions() {
    const cwd = path.join(os.tmpdir(), "gogodex-antigravity-models");
    fs.mkdirSync(cwd, { recursive: true });
    const result = await client.request("session/new", { cwd, mcpServers: [] });
    if (result?.sessionId) {
      client.request("session/close", { sessionId: result.sessionId }).catch(() => {});
    }
    return Array.isArray(result?.configOptions) ? result.configOptions : [];
  }

  async function listModels() {
    return toModelList(await loadModelOptions());
  }

  async function interruptTurn(state) {
    if (!state.running) {
      return {};
    }
    cancelPendingPermissions(state.sessionId);
    await client.notify("session/cancel", { sessionId: state.sessionId });
    return {};
  }

  async function startThread(params) {
    const cwd = typeof params?.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : null;
    if (!cwd) {
      const error = new Error("Choose a project folder for the new Antigravity conversation.");
      error.code = "antigravity_cwd_required";
      throw error;
    }
    const result = await client.request("session/new", { cwd, mcpServers: [] });
    const state = upsertSession({ sessionId: result?.sessionId, cwd, updatedAt: Date.now() });
    if (!state) {
      throw new Error("Antigravity did not create a conversation.");
    }
    if (Array.isArray(result?.configOptions)) {
      state.config = readConfigValues(result.configOptions);
    }
    state.log = createAntigravityTurnLog({ threadId: state.threadId, cwd });
    state.loaded = true;
    state.syncedAt = Date.now();
    listCache = null;
    logger.log(`${logPrefix}[antigravity] new conversation started`);
    const thread = toThreadObject(state);
    send({ method: "thread/started", params: { thread } });
    return { thread };
  }

  // ── Phone -> bridge ───────────────────────────────────────

  async function listTurns(state, params) {
    await ensureHistory(state);
    const turns = state.log ? state.log.turns() : [];
    const ordered = params?.sortDirection === "asc" ? turns : [...turns].reverse();
    const offset = Math.max(0, Number.parseInt(params?.cursor, 10) || 0);
    const pageSize = Number.isInteger(params?.limit) && params.limit > 0 ? params.limit : ordered.length;
    const data = ordered.slice(offset, offset + pageSize);
    const nextOffset = offset + data.length;
    return { data, nextCursor: nextOffset < ordered.length ? String(nextOffset) : null };
  }

  async function readThread(state, includeTurns) {
    if (includeTurns) {
      await ensureHistory(state);
    }
    const thread = toThreadObject(state);
    if (includeTurns) {
      thread.turns = state.log ? state.log.turns() : [];
    }
    return thread;
  }

  function contextUsage(state) {
    return { threadId: state.threadId, usage: state.log?.usage || null };
  }

  async function answerCliThread(method, params, threadId) {
    const state = await requireSession(threadId);
    switch (method) {
      case "thread/read":
        return { thread: await readThread(state, params?.includeTurns === true) };
      case "thread/resume":
        return { thread: await readThread(state, params?.excludeTurns !== true) };
      case "thread/turns/list":
        return listTurns(state, params);
      case "thread/unsubscribe":
        return { status: "ok" };
      case "thread/contextWindow/read":
        return contextUsage(state);
      case "turn/start":
        return startTurn(state, params);
      case "turn/interrupt":
        return interruptTurn(state);
      case "turn/steer": {
        const error = new Error(BUSY_MESSAGE);
        error.code = "antigravity_busy";
        throw error;
      }
      default:
        return null;
    }
  }

  function answerDesktopThread(method, params, threadId) {
    switch (method) {
      case "thread/read":
      case "thread/resume": {
        const thread = desktopStore.readThread(threadId);
        const wantsTurns = method === "thread/resume" ? params?.excludeTurns !== true : params?.includeTurns === true;
        return { thread: wantsTurns ? { ...thread, turns: [] } : thread };
      }
      case "thread/turns/list":
        return { data: [], nextCursor: null };
      case "thread/unsubscribe":
        return { status: "ok" };
      case "thread/contextWindow/read":
        return { threadId, usage: null };
      default: {
        const error = new Error(DESKTOP_READ_ONLY_MESSAGE);
        error.code = "antigravity_desktop_read_only";
        throw error;
      }
    }
  }

  function handlePermissionResponse(message) {
    const pending = pendingPermissions.get(message.id);
    if (!pending) {
      return false;
    }
    pendingPermissions.delete(message.id);
    const decision = message.result?.decision;
    pending.resolve(message.error ? { outcome: { outcome: "cancelled" } } : selectPermissionOutcome(decision, pending.options));
    logger.log(`${logPrefix}[antigravity] permission answered: ${typeof decision === "string" ? decision : "cancelled"}`);
    return true;
  }

  function answerAndRespond(id, method, work) {
    Promise.resolve()
      .then(work)
      .then((result) => {
        if (result == null) {
          respondError(id, UNSUPPORTED_MESSAGE, "antigravity_unsupported");
          return;
        }
        respond(id, result);
      })
      .catch((error) => {
        if (error?.code !== "antigravity_desktop_read_only" && error?.code !== "antigravity_busy") {
          logger.warn(`${logPrefix}[antigravity] ${method} failed: ${error?.message || error}`);
        }
        respondError(id, error?.message || "Antigravity could not do that.", typeof error?.code === "string" ? error.code : "antigravity_failed");
      });
  }

  // Handles any phone message for an Antigravity conversation. Returns true when handled.
  function handlePhoneMessage(rawMessage) {
    if (!enabled || typeof rawMessage !== "string"
      || (!rawMessage.includes("\"agy") && !rawMessage.includes(`"${ANTIGRAVITY_PROVIDER}"`))) {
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
    if (method === "model/list" && parsed.params?.[NEW_THREAD_PROVIDER_PARAM] === ANTIGRAVITY_PROVIDER) {
      if (parsed.id != null) {
        answerAndRespond(parsed.id, method, () => listModels());
      }
      return true;
    }
    if (method === "thread/start" && parsed.params?.[NEW_THREAD_PROVIDER_PARAM] === ANTIGRAVITY_PROVIDER) {
      if (parsed.id != null) {
        answerAndRespond(parsed.id, method, () => startThread(parsed.params));
      }
      return true;
    }
    const threadId = readThreadId(parsed.params);
    const isDesktop = isAntigravityDesktopThreadId(threadId);
    if (!isDesktop && !isAntigravityThreadId(threadId)) {
      return false;
    }
    // Notifications about an Antigravity conversation have nothing to act on in Codex.
    if (parsed.id == null) {
      return true;
    }
    answerAndRespond(parsed.id, method, () => (
      isDesktop ? answerDesktopThread(method, parsed.params, threadId) : answerCliThread(method, parsed.params, threadId)
    ));
    return true;
  }

  // Reports whether a thread/list request asks for Antigravity conversations (first page only).
  function wantsThreads(params = {}) {
    const providers = params?.[PROVIDERS_PARAM];
    return enabled
      && Array.isArray(providers)
      && providers.includes(ANTIGRAVITY_PROVIDER)
      && isBlankCursor(params.cursor)
      && params.archived !== true;
  }

  // Adds Antigravity conversations to the first page of a thread/list result.
  async function mergeIntoThreadList(result) {
    let cliThreads = [];
    if (agyPath) {
      try {
        const states = await Promise.race([
          listSessions(),
          new Promise((resolve) => setTimeout(() => resolve(null), hasListed ? LIST_WAIT_MS : FIRST_LIST_WAIT_MS).unref?.()),
        ]);
        cliThreads = (states || [...sessions.values()]).map(toThreadObject);
      } catch (error) {
        logger.warn(`${logPrefix}[antigravity] listing failed: ${error?.message || error}`);
      }
    }
    const cliIds = new Set(cliThreads.map((thread) => thread.metadata.antigravitySessionId));
    const desktopThreads = desktopStore.listThreads()
      .filter((thread) => !cliIds.has(thread.id.slice("agyd-".length)));
    const added = [...cliThreads, ...desktopThreads];
    if (added.length === 0) {
      return result;
    }
    const listKey = ["data", "items", "threads"].find((key) => Array.isArray(result?.[key])) || "data";
    const existing = Array.isArray(result?.[listKey]) ? result[listKey] : [];
    const countsKey = `${cliThreads.length}/${desktopThreads.length}`;
    if (countsKey !== lastLoggedListCounts) {
      lastLoggedListCounts = countsKey;
      logger.log(`${logPrefix}[antigravity] added ${cliThreads.length} CLI and ${desktopThreads.length} desktop Antigravity conversations to thread/list`);
    }
    return { ...(result || {}), [listKey]: [...existing, ...added] };
  }

  function stop() {
    for (const state of sessions.values()) {
      cancelPendingPermissions(state.sessionId);
    }
    client.stop();
  }

  return {
    canStartThreads: () => enabled && Boolean(agyPath),
    handlePhoneMessage,
    mergeIntoThreadList,
    stop,
    wantsThreads,
  };
}

module.exports = {
  ANTIGRAVITY_PROVIDER,
  createAntigravityThreadRouter,
  isAntigravityThreadId,
  readAntigravityEnabledFromEnv,
  selectPermissionOutcome,
  toModelList,
  toPromptBlocks,
};
