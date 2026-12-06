// FILE: antigravity-turns.js
// Purpose: Turns Antigravity ACP `session/update` events into Codex-shaped turns and items, both when
//          a conversation's history is replayed by `session/load` and while a live turn streams.
//          Live updates also come back as events the router forwards to the phone.
// Layer: Bridge helper
// Exports: createAntigravityTurnLog, toolCallToItem
// Depends on: none

const MAX_TOOL_OUTPUT_LENGTH = 4000;

function truncate(text, maxLength) {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function readText(content) {
  return content?.type === "text" && typeof content.text === "string" ? content.text : "";
}

function toItemStatus(acpStatus) {
  switch (acpStatus) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "inProgress";
  }
}

function isTerminalStatus(status) {
  return status === "completed" || status === "failed";
}

function describeToolCommand(update) {
  const input = update.rawInput || update.args || {};
  if (update.kind === "execute") {
    const command = input.command || input.CommandLine || input.commandLine;
    if (typeof command === "string" && command.trim()) {
      return command.trim();
    }
  }
  return String(update.title || update.name || "Tool").trim();
}

function describeToolOutput(update) {
  const parts = [];
  for (const entry of Array.isArray(update.content) ? update.content : []) {
    if (entry?.type === "content") {
      const text = readText(entry.content);
      if (text) {
        parts.push(text);
      }
    } else if (entry?.type === "diff" && entry.path) {
      parts.push(`Edited ${entry.path}`);
    }
  }
  if (parts.length === 0 && typeof update.rawOutput === "string" && update.rawOutput.trim()) {
    parts.push(update.rawOutput.trim());
  }
  return parts.length > 0 ? truncate(parts.join("\n"), MAX_TOOL_OUTPUT_LENGTH) : null;
}

// Builds (or refreshes) the Codex commandExecution item for an ACP tool call.
function toolCallToItem(update, { cwd, previous } = {}) {
  const item = previous || {
    type: "commandExecution",
    id: update.toolCallId,
    command: "",
    cwd: cwd || null,
    status: "inProgress",
    aggregatedOutput: null,
    exitCode: null,
  };
  if (update.title || update.name || update.rawInput || update.args) {
    item.command = describeToolCommand({ ...item.acp, ...update });
  }
  if (update.status) {
    item.status = toItemStatus(update.status);
  }
  const output = describeToolOutput(update);
  if (output) {
    item.aggregatedOutput = output;
  }
  item.acp = { kind: update.kind ?? item.acp?.kind, title: update.title ?? item.acp?.title, rawInput: update.rawInput ?? item.acp?.rawInput };
  return item;
}

// Drops bridge-only bookkeeping before an item is sent to the phone.
function publicItem(item) {
  if (!item) {
    return item;
  }
  const { acp, ...rest } = item;
  return rest;
}

function createAntigravityTurnLog({ threadId, cwd } = {}) {
  const turns = [];
  let current = null;
  let openItem = null;
  const toolItems = new Map();
  let usage = null;
  let title = null;

  function nextItemId(turn) {
    return `${turn.id}-i${turn.items.length}`;
  }

  function closeOpenItem(events) {
    if (!openItem) {
      return;
    }
    if (current) {
      events.push({ type: "itemCompleted", turn: current, item: openItem });
    }
    openItem = null;
  }

  function beginTurn({ userText = "", status = "inProgress" } = {}, events = []) {
    closeOpenItem(events);
    if (current && current.status === "inProgress") {
      current.status = "completed";
    }
    current = { id: `${threadId}-t${turns.length}`, status, items: [] };
    turns.push(current);
    if (userText) {
      current.items.push({ type: "userMessage", id: `${current.id}-user`, content: [{ type: "text", text: userText }] });
    }
    return current;
  }

  function ensureTurn(events) {
    return current || beginTurn({}, events);
  }

  function appendStreamText(kind, text, events) {
    if (!text) {
      return;
    }
    const turn = ensureTurn(events);
    if (openItem?.type !== kind) {
      closeOpenItem(events);
      openItem = kind === "agentMessage"
        ? { type: "agentMessage", id: nextItemId(turn), text: "" }
        : { type: "reasoning", id: nextItemId(turn), summary: [], content: [""] };
      turn.items.push(openItem);
      events.push({ type: "itemStarted", turn, item: openItem });
    }
    if (kind === "agentMessage") {
      openItem.text += text;
    } else {
      openItem.content[0] += text;
    }
    events.push({ type: "delta", turn, item: openItem, delta: text });
  }

  // Applies one ACP update. During replay, user messages start new turns; during a live turn the
  // router has already started the turn with the phone's prompt.
  function apply(update, { replay = false } = {}) {
    const events = [];
    switch (update?.sessionUpdate) {
      case "user_message_chunk": {
        if (!replay) {
          break;
        }
        const text = readText(update.content);
        const startsNewTurn = !current || current.items.some((item) => item.type !== "userMessage");
        const turn = startsNewTurn ? beginTurn({}, events) : current;
        const userItem = turn.items.find((item) => item.type === "userMessage");
        if (userItem) {
          userItem.content[0].text += text;
        } else if (text) {
          turn.items.push({ type: "userMessage", id: `${turn.id}-user`, content: [{ type: "text", text }] });
        }
        break;
      }
      case "agent_message_chunk":
        appendStreamText("agentMessage", readText(update.content), events);
        break;
      case "agent_thought_chunk":
        appendStreamText("reasoning", readText(update.content), events);
        break;
      case "tool_call": {
        if (!update.toolCallId) {
          break;
        }
        closeOpenItem(events);
        const turn = ensureTurn(events);
        const existing = toolItems.get(update.toolCallId);
        const item = toolCallToItem(update, { cwd, previous: existing });
        if (!existing) {
          toolItems.set(update.toolCallId, item);
          turn.items.push(item);
          events.push({ type: "itemStarted", turn, item });
        }
        if (isTerminalStatus(item.status)) {
          events.push({ type: "itemCompleted", turn, item });
        }
        break;
      }
      case "tool_call_update": {
        const existing = toolItems.get(update.toolCallId);
        if (!existing) {
          break;
        }
        const wasTerminal = isTerminalStatus(existing.status);
        toolCallToItem(update, { cwd, previous: existing });
        if (!wasTerminal && isTerminalStatus(existing.status) && current) {
          events.push({ type: "itemCompleted", turn: current, item: existing });
        }
        break;
      }
      case "usage_update":
        if (Number.isFinite(update.used)) {
          usage = { tokensUsed: update.used, tokenLimit: Number.isFinite(update.size) ? update.size : null };
          events.push({ type: "usage", usage });
        }
        break;
      case "session_info_update":
        if (typeof update.title === "string" && update.title.trim()) {
          title = update.title.trim();
          events.push({ type: "title", title });
        }
        break;
      default:
        break;
    }
    return events;
  }

  // Ends the current turn: "completed", "interrupted" or "failed".
  function finishTurn(status = "completed", errorMessage = null) {
    const events = [];
    closeOpenItem(events);
    if (!current) {
      return events;
    }
    for (const item of current.items) {
      if (item.type === "commandExecution" && item.status === "inProgress") {
        item.status = status === "completed" ? "completed" : "failed";
        events.push({ type: "itemCompleted", turn: current, item });
      }
    }
    current.status = status;
    if (errorMessage) {
      current.error = { message: errorMessage };
    }
    return events;
  }

  return {
    apply,
    beginTurn: (options) => beginTurn(options),
    finishTurn,
    get title() {
      return title;
    },
    get usage() {
      return usage;
    },
    // Turns without bridge bookkeeping, oldest first.
    turns: () => turns
      .filter((turn) => turn.items.length > 0 || turn.status === "inProgress")
      .map((turn) => ({ ...turn, items: turn.items.map(publicItem) })),
  };
}

module.exports = {
  createAntigravityTurnLog,
  publicItem,
  toolCallToItem,
};
