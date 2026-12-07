// FILE: claude-session-store.js
// Purpose: View of the local Claude Code sessions in ~/.claude/projects, shaped like Codex threads
//          and turns so the phone can browse Claude conversations next to Codex ones.
//          Claude Code writes one JSONL transcript per session; this store reads those files
//          directly (no Claude process is started) and never writes to them. Continuing a
//          conversation is the Claude Code CLI's job (see claude-cli-runner.js).
// Layer: Bridge helper
// Exports: createClaudeSessionStore, isClaudeThreadId, toClaudeSessionId, toClaudeThreadId,
//          describeToolUse, CLAUDE_THREAD_ID_PREFIX, CLAUDE_READ_ONLY_MESSAGE
// Depends on: fs, os, path, readline

const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");

const CLAUDE_THREAD_ID_PREFIX = "claude-";
const CLAUDE_PROVIDER = "claude";
const HEAD_BYTES = 256 * 1024;
// A first message with an image is one long line; the head is read on to its end, up to this.
const MAX_HEAD_SCAN_BYTES = 8 * 1024 * 1024;
const TAIL_BYTES = 256 * 1024;
// Block size for reading a transcript backwards, newest turns first.
const BACKWARD_BLOCK_BYTES = 512 * 1024;
// Cursors of pages read from the end of a transcript: "b" + the byte offset the next page ends at.
const BYTE_CURSOR_PREFIX = "b";
const DEFAULT_MAX_THREADS = 200;
const MAX_TITLE_LENGTH = 80;
const MAX_PREVIEW_LENGTH = 160;
const MAX_PARSED_SESSIONS_CACHED = 4;
const MAX_TOOL_SUMMARY_LENGTH = 160;
// Claude Desktop runs throwaway agent work in scratch folders; those are not projects people browse.
const HIDDEN_CWD_PATTERN = /\/Library\/Application Support\/Claude\/|\/scratch-workspaces\//;
// Claude Desktop keeps one record per conversation here (<account>/<org>/local_<id>.json),
// with the title its sidebar shows and the CLI session it belongs to.
const DEFAULT_APP_SESSIONS_DIR = path.join(os.homedir(), "Library", "Application Support", "Claude", "claude-code-sessions");

// Deliberately free of "not found" wording: the iOS app must not read it as a deleted thread.
const CLAUDE_READ_ONLY_MESSAGE =
  "Claude Code conversations are read-only in this version of Gogodex. Continue this chat in Claude Code on your Mac. "
  + "這個 Claude Code 對話目前只能在手機上查看，請在 Mac 上的 Claude Code 繼續。";

function isClaudeThreadId(value) {
  return typeof value === "string" && value.startsWith(CLAUDE_THREAD_ID_PREFIX) && value.length > CLAUDE_THREAD_ID_PREFIX.length;
}

function toThreadId(sessionId) {
  return `${CLAUDE_THREAD_ID_PREFIX}${sessionId}`;
}

function toSessionId(threadId) {
  return isClaudeThreadId(threadId) ? threadId.slice(CLAUDE_THREAD_ID_PREFIX.length) : "";
}

function safeParse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function toUnixSeconds(value) {
  const millis = typeof value === "number" ? value : Date.parse(value || "");
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : null;
}

function truncate(text, maxLength) {
  const singleLine = String(text || "").replace(/\s+/g, " ").trim();
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength - 1)}…` : singleLine;
}

// Slash commands are stored as tagged text; show them the way the user typed them.
function cleanCommandText(text) {
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1]?.trim();
  if (!name) {
    return text;
  }
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

// Returns the prompt text of a real user turn, or "" for tool results, meta and command output.
// Images read as "[image]" unless `imagePlaceholders` is false (the turn carries them as images).
function readUserPromptText(record, { imagePlaceholders = true } = {}) {
  if (record?.type !== "user" || record.isMeta || record.isSidechain || record.isCompactSummary
    || record.isVisibleInTranscriptOnly) {
    return "";
  }
  const content = record.message?.content;
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    if (content.some((block) => block?.type === "tool_result")) {
      return "";
    }
    const parts = [];
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
      } else if (block?.type === "image" && imagePlaceholders) {
        parts.push("[image]");
      }
    }
    text = parts.join("\n");
  }
  text = text.trim();
  // The CLI records a stop as "[Request interrupted by user…]"; it is a marker, not a prompt.
  if (!text || /^<local-command-(stdout|stderr|caveat)>/.test(text) || /^\[Request interrupted by user[^\]]*\]$/.test(text)) {
    return "";
  }
  return cleanCommandText(text).trim();
}

// The prompt's images as the phone's history shape ({ type: "image", url: data URL }), so the
// phone shows them as thumbnails and matches the row it sent itself.
function readUserPromptImages(record) {
  const content = record?.message?.content;
  if (!Array.isArray(content)) {
    return [];
  }
  const images = [];
  for (const block of content) {
    const source = block?.type === "image" ? block.source : null;
    if (source?.type === "base64" && typeof source.data === "string" && typeof source.media_type === "string") {
      images.push({ type: "image", url: `data:${source.media_type};base64,${source.data}` });
    } else if (source?.type === "url" && typeof source.url === "string") {
      images.push({ type: "image", url: source.url });
    }
  }
  return images;
}

function describeToolUse(name, input = {}) {
  const pick = (...keys) => keys.map((key) => input?.[key]).find((value) => typeof value === "string" && value.trim());
  let summary;
  switch (name) {
    case "Bash":
      summary = pick("command") || "Bash";
      break;
    case "Read":
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      summary = `${name} ${pick("file_path", "notebook_path") || ""}`;
      break;
    case "Grep":
    case "Glob":
      summary = `${name} ${pick("pattern") || ""}`;
      break;
    case "WebFetch":
      summary = `WebFetch ${pick("url") || ""}`;
      break;
    case "WebSearch":
      summary = `WebSearch ${pick("query") || ""}`;
      break;
    case "Agent":
    case "Task":
      summary = `Agent ${pick("description") || ""}`;
      break;
    default: {
      const mcpMatch = /^mcp__(.+?)__(.+)$/.exec(name || "");
      summary = mcpMatch ? `${mcpMatch[2]} (MCP)` : (name || "tool");
    }
  }
  return truncate(summary, MAX_TOOL_SUMMARY_LENGTH);
}

function queuedCommandText(prompt) {
  if (typeof prompt === "string") {
    return prompt.trim();
  }
  if (!Array.isArray(prompt)) {
    return "";
  }
  return prompt
    .map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : block?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n")
    .trim();
}

// Turns Claude transcript records into Codex-shaped turns (oldest first), one record at a time so
// huge transcripts never sit in memory as raw records.
function createTurnBuilder() {
  const turns = [];
  const toolItemsById = new Map();
  let currentTurn = null;
  let lastItem = null;

  const ensureTurn = (record) => {
    if (!currentTurn) {
      currentTurn = {
        id: record.uuid || `turn-${turns.length}`,
        status: "completed",
        createdAt: toUnixSeconds(record.timestamp),
        items: [],
      };
      turns.push(currentTurn);
    }
    return currentTurn;
  };

  function add(record) {
    if (!record || record.isSidechain) {
      return;
    }
    // A message the phone or Mac sent while Claude was answering, taken into the same turn.
    if (record.type === "attachment" && record.attachment?.type === "queued_command") {
      const text = queuedCommandText(record.attachment.prompt);
      if (currentTurn && text) {
        lastItem = {
          type: "userMessage",
          id: record.attachment.source_uuid || record.uuid || `${currentTurn.id}-steer-${currentTurn.items.length}`,
          content: [{ type: "text", text }],
          createdAt: toUnixSeconds(record.timestamp),
        };
        currentTurn.items.push(lastItem);
      }
      return;
    }
    if (record.type === "user") {
      const content = record.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === "tool_result") {
            const toolItem = toolItemsById.get(block.tool_use_id);
            if (toolItem) {
              toolItem.status = block.is_error ? "failed" : "completed";
            }
          }
        }
      }
      const prompt = readUserPromptText(record);
      if (!prompt) {
        return;
      }
      currentTurn = null;
      const turn = ensureTurn(record);
      const images = readUserPromptImages(record);
      const text = images.length > 0 ? readUserPromptText(record, { imagePlaceholders: false }) : prompt;
      lastItem = {
        type: "userMessage",
        id: record.uuid || `${turn.id}-user`,
        content: [...(text ? [{ type: "text", text }] : []), ...images],
        createdAt: toUnixSeconds(record.timestamp),
      };
      turn.items.push(lastItem);
      return;
    }

    if (record.type !== "assistant" || !Array.isArray(record.message?.content)) {
      return;
    }
    const turn = ensureTurn(record);
    const createdAt = toUnixSeconds(record.timestamp);
    record.message.content.forEach((block, index) => {
      const itemId = `${record.uuid || turn.id}-${index}`;
      if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        // Claude streams one block per record; join consecutive text blocks into one message.
        if (lastItem?.type === "agentMessage") {
          lastItem.text = `${lastItem.text}\n\n${block.text.trim()}`;
          return;
        }
        lastItem = { type: "agentMessage", id: itemId, text: block.text.trim(), createdAt };
        turn.items.push(lastItem);
      } else if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
        lastItem = { type: "reasoning", id: itemId, summary: [], content: [block.thinking.trim()], createdAt };
        turn.items.push(lastItem);
      } else if (block?.type === "tool_use") {
        lastItem = {
          type: "commandExecution",
          id: block.id || itemId,
          command: describeToolUse(block.name, block.input),
          status: "completed",
          createdAt,
        };
        if (block.id) {
          toolItemsById.set(block.id, lastItem);
        }
        turn.items.push(lastItem);
      }
    });
  }

  return {
    add,
    finish: () => turns.filter((turn) => turn.items.length > 0),
  };
}

function buildTurns(records) {
  const builder = createTurnBuilder();
  records.forEach((record) => builder.add(record));
  return builder.finish();
}

function readChunk(fileSystem, filePath, start, length) {
  const handle = fileSystem.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const bytesRead = fileSystem.readSync(handle, buffer, 0, length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    fileSystem.closeSync(handle);
  }
}

// Calls `onLine` with whole lines from the start of a transcript until it returns false or
// MAX_HEAD_SCAN_BYTES have been read.
function scanHeadLines(fileSystem, filePath, size, onLine) {
  const handle = fileSystem.openSync(filePath, "r");
  try {
    let offset = 0;
    let pending = Buffer.alloc(0);
    while (offset < size && offset < MAX_HEAD_SCAN_BYTES) {
      const buffer = Buffer.alloc(Math.min(HEAD_BYTES, size - offset));
      const bytesRead = fileSystem.readSync(handle, buffer, 0, buffer.length, offset);
      if (bytesRead <= 0) {
        return;
      }
      offset += bytesRead;
      pending = Buffer.concat([pending, buffer.subarray(0, bytesRead)]);
      let newline;
      while ((newline = pending.indexOf(10)) >= 0) {
        const line = pending.subarray(0, newline).toString("utf8");
        pending = pending.subarray(newline + 1);
        if (onLine(line) === false) {
          return;
        }
      }
    }
    if (offset >= size && pending.length > 0) {
      onLine(pending.toString("utf8"));
    }
  } finally {
    fileSystem.closeSync(handle);
  }
}

// True for transcript lines that can add to a turn; bulky bookkeeping lines are skipped unparsed.
// Takes a line as a string or as a Buffer.
function isTurnLine(line) {
  const opensRecord = typeof line === "string" ? line.startsWith('{"') : line[0] === 0x7b && line[1] === 0x22;
  return opensRecord && (line.includes('"type":"user"') || line.includes('"type":"assistant"')
    || line.includes('"queued_command"'));
}

// Calls `onLine(line, offset)` with whole lines (as Buffers) and their byte offsets, walking back
// from byte `end` to the start of the file, until it returns false. `end` must be a line boundary.
function scanLinesBackward(fileSystem, filePath, end, onLine) {
  const handle = fileSystem.openSync(filePath, "r");
  try {
    let position = end;
    // The end of a line whose beginning lies in a block not read yet.
    let rest = Buffer.alloc(0);
    while (position > 0) {
      const start = Math.max(0, position - BACKWARD_BLOCK_BYTES);
      const block = Buffer.alloc(position - start);
      if (fileSystem.readSync(handle, block, 0, block.length, start) !== block.length) {
        return;
      }
      const buffer = rest.length > 0 ? Buffer.concat([block, rest]) : block;
      let lineEnd = buffer.length;
      rest = Buffer.alloc(0);
      while (lineEnd > 0) {
        // Skip the line's own trailing newline when looking for the one before it.
        const newline = lineEnd >= 2 ? buffer.lastIndexOf(10, lineEnd - 2) : -1;
        if (newline < 0 && start > 0) {
          rest = buffer.subarray(0, lineEnd);
          break;
        }
        const lineStart = newline + 1;
        if (onLine(buffer.subarray(lineStart, lineEnd), start + lineStart) === false) {
          return;
        }
        lineEnd = lineStart;
      }
      position = start;
    }
  } finally {
    fileSystem.closeSync(handle);
  }
}

// Reads the newest `limit` turns that start before byte `end`, without touching the rest of the
// transcript. Returns them newest first, with the cursor for the page before them (null at the start).
function readNewestTurns(fileSystem, filePath, end, limit) {
  const records = [];
  let prompts = 0;
  let pageStart = 0;
  let hasOlder = false;
  scanLinesBackward(fileSystem, filePath, end, (line, offset) => {
    if (!isTurnLine(line)) {
      return true;
    }
    const record = safeParse(line.toString("utf8"));
    if (!record || record.isSidechain) {
      return true;
    }
    if (prompts >= limit) {
      hasOlder = true;
      return false;
    }
    records.push(record);
    // Every turn opens with a prompt, so the page starts at its oldest prompt.
    if (readUserPromptText(record)) {
      prompts += 1;
      pageStart = offset;
    }
    return true;
  });
  const builder = createTurnBuilder();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    builder.add(records[index]);
  }
  return {
    data: builder.finish().reverse(),
    nextCursor: hasOlder ? `${BYTE_CURSOR_PREFIX}${pageStart}` : null,
  };
}

// The byte offset a newest-first page ends at: the transcript's end for the first page, the
// offset in a byte cursor after that. Null for cursors this store did not issue as byte cursors.
function readByteCursor(cursor, size) {
  if (cursor == null || cursor === "") {
    return size;
  }
  const match = /^b(\d+)$/.exec(String(cursor));
  return match ? Math.min(Number(match[1]), size) : null;
}

// Reads only the head and tail of a transcript: enough for the listing without loading 50 MB files.
function summarizeSessionFile(fileSystem, filePath, stat) {
  const sessionId = path.basename(filePath, ".jsonl");
  let cwd = "";
  let createdAt = null;
  let firstPrompt = "";
  scanHeadLines(fileSystem, filePath, stat.size, (line) => {
    const record = safeParse(line);
    if (!record) {
      return true;
    }
    if (!cwd && typeof record.cwd === "string") {
      cwd = record.cwd;
    }
    if (createdAt == null && record.timestamp) {
      createdAt = toUnixSeconds(record.timestamp);
    }
    if (!firstPrompt) {
      firstPrompt = readUserPromptText(record);
    }
    return !(cwd && createdAt != null && firstPrompt);
  });

  let customTitle = "";
  let lastPrompt = "";
  if (stat.size > 0) {
    const tailStart = Math.max(0, stat.size - TAIL_BYTES);
    const tailLines = readChunk(fileSystem, filePath, tailStart, stat.size - tailStart).split("\n");
    if (tailStart > 0) {
      tailLines.shift();
    }
    for (let index = tailLines.length - 1; index >= 0 && (!customTitle || !lastPrompt); index -= 1) {
      const line = tailLines[index];
      if (!customTitle && line.includes('"custom-title"')) {
        const record = safeParse(line);
        if (record?.type === "custom-title" && typeof record.customTitle === "string") {
          customTitle = record.customTitle.trim();
        }
      } else if (!lastPrompt && line.includes('"type":"user"')) {
        lastPrompt = readUserPromptText(safeParse(line));
      }
    }
  }

  if (!cwd || !firstPrompt) {
    return null;
  }
  return {
    sessionId,
    filePath,
    cwd,
    title: truncate(customTitle || firstPrompt, MAX_TITLE_LENGTH),
    preview: truncate(lastPrompt || firstPrompt, MAX_PREVIEW_LENGTH),
    createdAt: createdAt ?? toUnixSeconds(stat.birthtimeMs) ?? toUnixSeconds(stat.mtimeMs),
    updatedAt: toUnixSeconds(stat.mtimeMs),
  };
}

function toThreadObject(summary, { writable = false } = {}) {
  return {
    id: toThreadId(summary.sessionId),
    title: summary.title,
    name: summary.title,
    preview: summary.preview,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    cwd: summary.cwd,
    modelProvider: "anthropic",
    metadata: {
      provider: CLAUDE_PROVIDER,
      readOnly: !writable,
      claudeSessionId: summary.sessionId,
    },
  };
}

function createClaudeSessionStore({
  projectsDir = path.join(os.homedir(), ".claude", "projects"),
  appSessionsDir = DEFAULT_APP_SESSIONS_DIR,
  fileSystem = fs,
  maxThreads = DEFAULT_MAX_THREADS,
  writable = false,
  logger = console,
  logPrefix = "[remodex]",
} = {}) {
  const threadOptions = { writable };
  // filePath -> { mtimeMs, size, summary }
  const summaryCache = new Map();
  // sessionId -> { mtimeMs, size, turns }
  const parsedSessions = new Map();
  // record file -> { mtimeMs, size, entry: { cliSessionIds, title } | null }
  const appRecordCache = new Map();

  function listDirectory(dirPath) {
    try {
      return fileSystem.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return [];
    }
  }

  function readAppRecord(filePath) {
    try {
      const record = JSON.parse(fileSystem.readFileSync(filePath, "utf8"));
      const title = typeof record?.title === "string" ? record.title.trim() : "";
      const cliSessionIds = [record?.cliSessionId, record?.lastAssistantCliSessionId].filter((id) => typeof id === "string" && id);
      return title && cliSessionIds.length > 0 ? { cliSessionIds, title } : null;
    } catch {
      return null;
    }
  }

  // CLI session id -> the title Claude Desktop's sidebar shows for that conversation.
  function readAppTitles() {
    const titles = new Map();
    const seen = new Set();
    for (const account of listDirectory(appSessionsDir)) {
      if (!account.isDirectory()) continue;
      for (const org of listDirectory(path.join(appSessionsDir, account.name))) {
        if (!org.isDirectory()) continue;
        const orgDir = path.join(appSessionsDir, account.name, org.name);
        for (const file of listDirectory(orgDir)) {
          if (!file.isFile() || !/^local_.*\.json$/.test(file.name)) continue;
          const filePath = path.join(orgDir, file.name);
          seen.add(filePath);
          let stat;
          try {
            stat = fileSystem.statSync(filePath);
          } catch {
            continue;
          }
          let cached = appRecordCache.get(filePath);
          if (!cached || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
            cached = { mtimeMs: stat.mtimeMs, size: stat.size, entry: readAppRecord(filePath) };
            appRecordCache.set(filePath, cached);
          }
          for (const id of cached.entry?.cliSessionIds || []) {
            titles.set(id, cached.entry.title);
          }
        }
      }
    }
    for (const filePath of appRecordCache.keys()) {
      if (!seen.has(filePath)) appRecordCache.delete(filePath);
    }
    return titles;
  }

  function withAppTitle(summary, titles) {
    const title = titles.get(summary.sessionId);
    return title ? { ...summary, title: truncate(title, MAX_TITLE_LENGTH) } : summary;
  }

  function listSessionFiles() {
    let projectDirs = [];
    try {
      projectDirs = fileSystem.readdirSync(projectsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const files = [];
    for (const entry of projectDirs) {
      if (!entry.isDirectory()) {
        continue;
      }
      const dirPath = path.join(projectsDir, entry.name);
      let names = [];
      try {
        names = fileSystem.readdirSync(dirPath);
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.endsWith(".jsonl")) {
          files.push(path.join(dirPath, name));
        }
      }
    }
    return files;
  }

  function readSummaries() {
    const seen = new Set();
    const summaries = [];
    for (const filePath of listSessionFiles()) {
      seen.add(filePath);
      let stat;
      try {
        stat = fileSystem.statSync(filePath);
      } catch {
        continue;
      }
      const cached = summaryCache.get(filePath);
      let summary = cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size ? cached.summary : undefined;
      if (summary === undefined) {
        try {
          summary = summarizeSessionFile(fileSystem, filePath, stat);
        } catch (error) {
          logger.warn(`${logPrefix}[claude] could not read a session file: ${error?.message || error}`);
          summary = null;
        }
        summaryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, summary });
      }
      if (summary && !HIDDEN_CWD_PATTERN.test(summary.cwd)) {
        summaries.push(summary);
      }
    }
    for (const filePath of summaryCache.keys()) {
      if (!seen.has(filePath)) {
        summaryCache.delete(filePath);
      }
    }
    summaries.sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0));
    return summaries;
  }

  // Newest Claude sessions as Codex-shaped thread objects.
  function listThreads() {
    const titles = readAppTitles();
    return readSummaries().slice(0, maxThreads).map((summary) => toThreadObject(withAppTitle(summary, titles), threadOptions));
  }

  function findSummary(threadId) {
    const sessionId = toSessionId(threadId);
    if (!sessionId) {
      return null;
    }
    for (const entry of summaryCache.values()) {
      if (entry.summary?.sessionId === sessionId) {
        return entry.summary;
      }
    }
    return readSummaries().find((summary) => summary.sessionId === sessionId) || null;
  }

  async function readTurns(summary) {
    const stat = fileSystem.statSync(summary.filePath);
    const cached = parsedSessions.get(summary.sessionId);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.turns;
    }
    const builder = createTurnBuilder();
    const input = fileSystem.createReadStream(summary.filePath, { encoding: "utf8" });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (isTurnLine(line)) {
        builder.add(safeParse(line));
      }
    }
    const turns = builder.finish();
    parsedSessions.delete(summary.sessionId);
    parsedSessions.set(summary.sessionId, { mtimeMs: stat.mtimeMs, size: stat.size, turns });
    while (parsedSessions.size > MAX_PARSED_SESSIONS_CACHED) {
      parsedSessions.delete(parsedSessions.keys().next().value);
    }
    return turns;
  }

  function requireSummary(threadId) {
    const summary = findSummary(threadId);
    if (!summary) {
      const error = new Error("This Claude Code conversation is no longer on your Mac.");
      error.code = "claude_session_missing";
      throw error;
    }
    return summary;
  }

  async function readThread(threadId, { includeTurns = false } = {}) {
    const summary = requireSummary(threadId);
    const thread = toThreadObject(withAppTitle(summary, readAppTitles()), threadOptions);
    if (includeTurns) {
      thread.turns = await readTurns(summary);
    }
    return thread;
  }

  // Pages turns like Codex thread/turns/list. Newest-first pages are read from the end of the
  // transcript, so opening a huge conversation only costs its last turns; their cursor is a byte
  // offset, which stays valid while Claude keeps appending. Other requests read the whole
  // transcript, with the number of turns already returned as the cursor.
  async function listTurns(threadId, { limit, cursor, sortDirection = "desc" } = {}) {
    const summary = requireSummary(threadId);
    if (sortDirection !== "asc" && Number.isInteger(limit) && limit > 0) {
      const end = readByteCursor(cursor, fileSystem.statSync(summary.filePath).size);
      if (end != null) {
        return readNewestTurns(fileSystem, summary.filePath, end, limit);
      }
    }
    const turns = await readTurns(summary);
    const ordered = sortDirection === "asc" ? turns : [...turns].reverse();
    const offset = Math.max(0, Number.parseInt(cursor, 10) || 0);
    const pageSize = Number.isInteger(limit) && limit > 0 ? limit : ordered.length;
    const data = ordered.slice(offset, offset + pageSize);
    const nextOffset = offset + data.length;
    return { data, nextCursor: nextOffset < ordered.length ? String(nextOffset) : null };
  }

  // The session's listing summary (cwd, title, transcript path), or null when it has no transcript.
  function findSession(threadId) {
    return findSummary(threadId);
  }

  return {
    findSession,
    listThreads,
    listTurns,
    readThread,
  };
}

module.exports = {
  buildTurns,
  CLAUDE_READ_ONLY_MESSAGE,
  CLAUDE_THREAD_ID_PREFIX,
  createClaudeSessionStore,
  describeToolUse,
  isClaudeThreadId,
  toClaudeSessionId: toSessionId,
  toClaudeThreadId: toThreadId,
};
