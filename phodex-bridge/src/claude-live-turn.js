// FILE: claude-live-turn.js
// Purpose: Turns the Claude Code CLI's stream-json messages for one running turn into Codex-shaped
//          items and the events the phone streams (item started, text deltas, item completed,
//          context usage).
// Layer: Bridge helper
// Exports: createClaudeLiveTurn
// Depends on: ./claude-session-store

const { describeToolUse } = require("./claude-session-store");

const MAX_TOOL_OUTPUT_LENGTH = 4000;

function truncate(text, maxLength) {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function toolResultText(block) {
  const content = block?.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((entry) => (entry?.type === "text" && typeof entry.text === "string" ? entry.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function createClaudeLiveTurn({ threadId, turnId, cwd, userText = "" }) {
  const turn = { id: turnId, status: "inProgress", items: [] };
  if (userText) {
    turn.items.push({ type: "userMessage", id: turnId, content: [{ type: "text", text: userText }] });
  }
  const toolItems = new Map();
  let openItem = null;
  let usage = null;

  function nextItemId() {
    return `${turnId}-i${turn.items.length}`;
  }

  function closeOpenItem(events) {
    if (openItem) {
      events.push({ type: "itemCompleted", item: openItem });
      openItem = null;
    }
  }

  function startStreamItem(kind, events) {
    closeOpenItem(events);
    openItem = kind === "agentMessage"
      ? { type: "agentMessage", id: nextItemId(), text: "" }
      : { type: "reasoning", id: nextItemId(), summary: [], content: [""] };
    turn.items.push(openItem);
    events.push({ type: "itemStarted", item: openItem });
  }

  function appendDelta(kind, text, events) {
    if (!text) {
      return;
    }
    if (openItem?.type !== kind) {
      startStreamItem(kind, events);
    }
    if (kind === "agentMessage") {
      openItem.text += text;
    } else {
      openItem.content[0] += text;
    }
    events.push({ type: "delta", item: openItem, delta: text });
  }

  function applyStreamEvent(event, events) {
    switch (event?.type) {
      case "message_start": {
        const messageUsage = event.message?.usage;
        if (messageUsage) {
          const used = (messageUsage.input_tokens || 0)
            + (messageUsage.cache_creation_input_tokens || 0)
            + (messageUsage.cache_read_input_tokens || 0);
          usage = { tokensUsed: used, tokenLimit: usage?.tokenLimit ?? null };
          events.push({ type: "usage", usage });
        }
        break;
      }
      case "content_block_start":
        if (event.content_block?.type === "text") {
          startStreamItem("agentMessage", events);
        } else if (event.content_block?.type === "thinking") {
          startStreamItem("reasoning", events);
        } else {
          closeOpenItem(events);
        }
        break;
      case "content_block_delta":
        if (event.delta?.type === "text_delta") {
          appendDelta("agentMessage", event.delta.text, events);
        } else if (event.delta?.type === "thinking_delta") {
          appendDelta("reasoning", event.delta.thinking, events);
        }
        break;
      case "content_block_stop":
        // Empty blocks (redacted thinking) leave nothing worth keeping.
        if (openItem && !(openItem.type === "agentMessage" ? openItem.text : openItem.content[0])) {
          turn.items.splice(turn.items.indexOf(openItem), 1);
          openItem = null;
        } else {
          closeOpenItem(events);
        }
        break;
      default:
        break;
    }
  }

  // Tool calls come complete in the assistant message (their input streams as raw JSON otherwise).
  function applyAssistantMessage(message, events) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type !== "tool_use" || !block.id || toolItems.has(block.id)) {
        continue;
      }
      closeOpenItem(events);
      const item = {
        type: "commandExecution",
        id: block.id,
        command: describeToolUse(block.name, block.input),
        cwd: cwd || null,
        status: "inProgress",
        aggregatedOutput: null,
        exitCode: null,
      };
      toolItems.set(block.id, item);
      turn.items.push(item);
      events.push({ type: "itemStarted", item });
    }
  }

  function applyToolResults(message, events) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type !== "tool_result") {
        continue;
      }
      const item = toolItems.get(block.tool_use_id);
      if (!item || item.status !== "inProgress") {
        continue;
      }
      item.status = block.is_error ? "failed" : "completed";
      const output = toolResultText(block).trim();
      if (output) {
        item.aggregatedOutput = truncate(output, MAX_TOOL_OUTPUT_LENGTH);
      }
      events.push({ type: "itemCompleted", item });
    }
  }

  // Applies one stream-json message and returns the events for the phone.
  function apply(message) {
    const events = [];
    if (message?.parent_tool_use_id) {
      // Subagent output stays inside its Agent tool call.
      return events;
    }
    switch (message?.type) {
      case "stream_event":
        applyStreamEvent(message.event, events);
        break;
      case "assistant":
        applyAssistantMessage(message.message, events);
        break;
      case "user":
        applyToolResults(message.message, events);
        break;
      case "result": {
        const contextWindow = Object.values(message.modelUsage || {})
          .map((entry) => entry?.contextWindow)
          .find((value) => Number.isFinite(value));
        if (usage && contextWindow) {
          usage = { ...usage, tokenLimit: contextWindow };
          events.push({ type: "usage", usage });
        }
        break;
      }
      default:
        break;
    }
    return events;
  }

  // Ends the turn: "completed", "interrupted" or "failed".
  function finish(status, errorMessage = null) {
    const events = [];
    closeOpenItem(events);
    for (const item of toolItems.values()) {
      if (item.status === "inProgress") {
        item.status = status === "completed" ? "completed" : "failed";
        events.push({ type: "itemCompleted", item });
      }
    }
    turn.status = status;
    if (errorMessage) {
      turn.error = { message: errorMessage };
    }
    return events;
  }

  return {
    apply,
    finish,
    get usage() {
      return usage;
    },
    get turn() {
      return turn;
    },
    threadId,
  };
}

module.exports = {
  createClaudeLiveTurn,
};
