// FILE: log-timestamps.js
// Purpose: Prefixes background-service log lines with a local timestamp so disconnects can be lined up with phone-side reports.
// Layer: CLI helper
// Exports: installConsoleTimestamps, formatLogTimestamp
// Depends on: none

const WRAPPED_METHODS = ["log", "info", "warn", "error"];
const INSTALLED_MARKER = Symbol.for("remodex.consoleTimestampsInstalled");

function pad(value, length = 2) {
  return String(value).padStart(length, "0");
}

// Local wall-clock time with milliseconds, e.g. "2026-12-05 12:34:56.789".
function formatLogTimestamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function installConsoleTimestamps(consoleImpl = console, now = () => new Date()) {
  if (consoleImpl[INSTALLED_MARKER]) {
    return;
  }

  for (const method of WRAPPED_METHODS) {
    const original = consoleImpl[method];
    if (typeof original !== "function") {
      continue;
    }

    consoleImpl[method] = (...args) => original.call(consoleImpl, formatLogTimestamp(now()), ...args);
  }
  consoleImpl[INSTALLED_MARKER] = true;
}

module.exports = {
  formatLogTimestamp,
  installConsoleTimestamps,
};
