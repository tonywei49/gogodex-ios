// FILE: mac-notifier.js
// Purpose: Shows a macOS notification when the phone finishes a Claude Code turn, so someone at the
//          Mac knows to reopen that conversation there before typing in it (Claude's own app does
//          not reload a conversation that changed elsewhere).
// Layer: Bridge helper
// Exports: createPhoneTurnNotifier, appleScriptString
// Depends on: child_process

const { execFile } = require("child_process");

const MAX_TITLE_LENGTH = 60;

// Quotes text for an AppleScript string literal.
function appleScriptString(text) {
  return `"${String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function createPhoneTurnNotifier({
  platform = process.platform,
  runFile = execFile,
  enabled = true,
} = {}) {
  return function notifyPhoneTurn({ title, status }) {
    if (!enabled || platform !== "darwin") {
      return;
    }
    const name = String(title || "Claude Code").trim();
    const shortName = name.length > MAX_TITLE_LENGTH ? `${name.slice(0, MAX_TITLE_LENGTH - 1)}…` : name;
    const body = status === "failed"
      ? `手機在「${shortName}」的這一輪沒有完成。`
      : `手機在「${shortName}」完成了一輪。在 Mac 上要接著用的話，請先重新打開這個對話。`;
    const script = `display notification ${appleScriptString(body)} with title "Gogodex" subtitle "Claude Code"`;
    runFile("osascript", ["-e", script], { timeout: 5000 }, () => {});
  };
}

module.exports = {
  appleScriptString,
  createPhoneTurnNotifier,
};
