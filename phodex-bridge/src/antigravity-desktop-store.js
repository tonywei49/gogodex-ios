// FILE: antigravity-desktop-store.js
// Purpose: Lists conversations from the Antigravity desktop app so the phone can show them. Google's
//          ACP server refuses to open desktop conversations from other apps, so these are titles
//          only: the bridge reads the app's summary database read-only and never writes to it.
// Layer: Bridge helper
// Exports: createAntigravityDesktopStore, ANTIGRAVITY_DESKTOP_THREAD_PREFIX, isAntigravityDesktopThreadId
// Depends on: fs, os, path, url, node:sqlite (optional; desktop conversations are skipped without it)

const fs = require("fs");
const os = require("os");
const path = require("path");
const { fileURLToPath } = require("url");

const ANTIGRAVITY_DESKTOP_THREAD_PREFIX = "agyd-";
const CLI_SOURCE = "CORTEX_TRAJECTORY_SOURCE_CLI";
const DEFAULT_MAX_THREADS = 100;
const MAX_PREVIEW_LENGTH = 160;

function isAntigravityDesktopThreadId(value) {
  return typeof value === "string"
    && value.startsWith(ANTIGRAVITY_DESKTOP_THREAD_PREFIX)
    && value.length > ANTIGRAVITY_DESKTOP_THREAD_PREFIX.length;
}

// "2026-05-20 07:12:24.637391+00:00" -> unix seconds.
function toUnixSeconds(value) {
  if (typeof value !== "string" || value.startsWith("0001-")) {
    return null;
  }
  const normalized = value.trim().replace(" ", "T").replace(/(\.\d{3})\d+/, "$1");
  const millis = Date.parse(normalized);
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : null;
}

function firstWorkspacePath(workspaceUris) {
  try {
    const uris = JSON.parse(workspaceUris || "[]");
    const first = Array.isArray(uris) ? uris.find((uri) => typeof uri === "string" && uri.startsWith("file://")) : null;
    return first ? fileURLToPath(first) : null;
  } catch {
    return null;
  }
}

function singleLine(text, maxLength) {
  const line = String(text || "").replace(/\s+/g, " ").trim();
  return line.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
}

function loadDatabaseSync() {
  try {
    return require("node:sqlite").DatabaseSync;
  } catch {
    return null;
  }
}

function createAntigravityDesktopStore({
  dbPath = path.join(os.homedir(), ".gemini", "antigravity", "conversation_summaries.db"),
  DatabaseSync = loadDatabaseSync(),
  maxThreads = DEFAULT_MAX_THREADS,
  logger = console,
  logPrefix = "[remodex]",
} = {}) {
  let warned = false;

  function listThreads() {
    if (!DatabaseSync || !fs.existsSync(dbPath)) {
      return [];
    }
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db.prepare(
        `SELECT conversation_id, title, preview, last_modified_time, workspace_uris
           FROM conversation_summaries
          WHERE source != ? AND parent_conversation_id = '' AND killed = 0
          ORDER BY last_modified_time DESC
          LIMIT ?`
      ).all(CLI_SOURCE, maxThreads);
      return rows
        .filter((row) => typeof row.conversation_id === "string" && row.conversation_id)
        .map((row) => {
          const title = singleLine(row.title, MAX_PREVIEW_LENGTH) || singleLine(row.preview, 60) || "Antigravity conversation";
          const updatedAt = toUnixSeconds(row.last_modified_time);
          return {
            id: `${ANTIGRAVITY_DESKTOP_THREAD_PREFIX}${row.conversation_id}`,
            title,
            name: title,
            preview: singleLine(row.preview, MAX_PREVIEW_LENGTH) || title,
            createdAt: updatedAt,
            updatedAt,
            cwd: firstWorkspacePath(row.workspace_uris),
            modelProvider: "google",
            metadata: { provider: "antigravity", antigravityDesktop: true, readOnly: true },
          };
        });
    } catch (error) {
      if (!warned) {
        warned = true;
        logger.warn(`${logPrefix}[antigravity] desktop conversations unavailable: ${error?.message || error}`);
      }
      return [];
    } finally {
      try {
        db?.close();
      } catch {
        // Already closed.
      }
    }
  }

  function readThread(threadId) {
    const thread = listThreads().find((entry) => entry.id === threadId);
    if (!thread) {
      const error = new Error("This Antigravity conversation is no longer on your Mac.");
      error.code = "antigravity_session_missing";
      throw error;
    }
    return thread;
  }

  return {
    listThreads,
    readThread,
  };
}

module.exports = {
  ANTIGRAVITY_DESKTOP_THREAD_PREFIX,
  createAntigravityDesktopStore,
  isAntigravityDesktopThreadId,
  toUnixSeconds,
};
