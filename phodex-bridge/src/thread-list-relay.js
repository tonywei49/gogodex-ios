// FILE: thread-list-relay.js
// Purpose: Serves phone `thread/list` requests from the bridge so a reconnect does not page through
//          the whole Codex history: full-history requests are capped to the most recent threads,
//          identical requests share one in-flight fetch, and fresh results are reused briefly.
// Layer: Bridge helper
// Exports: createThreadListRelay, parseThreadListRequest, readThreadListMaxFromEnv
// Depends on: none

// Codex app-server returns at most 100 threads per page regardless of the requested limit.
const CODEX_MAX_PAGE_SIZE = 100;
const DEFAULT_MAX_THREADS = 200;
const DEFAULT_CACHE_TTL_MS = 10_000;
const MAX_CACHE_ENTRIES = 32;
// Sources a full-history listing keeps: conversations people open themselves (desktop app, CLI),
// matching what Codex Desktop shows. `exec` runs from scripts and automation would otherwise
// crowd them out, and `appServer`/`unknown` make Codex scan every rollout file (20s+).
const FULL_HISTORY_SOURCE_KINDS = ["cli", "vscode"];

// Phone requests that can change what thread/list returns; any of them drops cached listings.
const READ_ONLY_THREAD_METHODS = new Set([
  "thread/list",
  "thread/read",
  "thread/turns/list",
  "thread/loaded/list",
]);
// Codex notifications that mean the listing changed underneath the cache.
const LISTING_CHANGE_NOTIFICATION_PATTERN = /^\{"method":"thread\/(started|archived|unarchived|deleted|name\/updated)"/;

function safeParse(rawMessage) {
  try {
    return JSON.parse(rawMessage);
  } catch {
    return null;
  }
}

function isBlankCursor(cursor) {
  return cursor == null || (typeof cursor === "string" && cursor.trim() === "");
}

// iOS JSONEncoder writes "/" as "\/", so phone payloads say "thread\/list"; accept both spellings.
const THREAD_LIST_METHOD_PATTERN = /"thread\\?\/list"/;

// Returns { id, params } for a phone `thread/list` request, or null for anything else.
function parseThreadListRequest(rawMessage) {
  if (typeof rawMessage !== "string" || !THREAD_LIST_METHOD_PATTERN.test(rawMessage)) {
    return null;
  }
  const parsed = safeParse(rawMessage);
  if (parsed?.method !== "thread/list" || parsed.id == null) {
    return null;
  }
  const params = parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
    ? parsed.params
    : {};
  return { id: parsed.id, params };
}

// Reads REMODEX_THREAD_LIST_MAX (0 or negative disables the cap).
function readThreadListMaxFromEnv(env = process.env) {
  const raw = typeof env?.REMODEX_THREAD_LIST_MAX === "string" ? env.REMODEX_THREAD_LIST_MAX.trim() : "";
  if (!raw) {
    return DEFAULT_MAX_THREADS;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) {
    return DEFAULT_MAX_THREADS;
  }
  return value > 0 ? value : Infinity;
}

// Stable cache key: same params (in any key order) share one fetch.
function cacheKeyForParams(params) {
  const sortedKeys = Object.keys(params).sort();
  return JSON.stringify(sortedKeys.map((key) => [key, params[key]]));
}

function createThreadListRelay({
  fetchPage,
  maxThreads = DEFAULT_MAX_THREADS,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  now = () => Date.now(),
  logger = console,
  logPrefix = "[remodex]",
} = {}) {
  if (typeof fetchPage !== "function") {
    throw new Error("createThreadListRelay requires fetchPage(params)");
  }

  // key -> { promise, settledAt }; settledAt stays null while the fetch is in flight.
  const entries = new Map();

  // A phone request without a limit asks for "everything": cap it to the newest threads and stop
  // the phone's pagination. A request with a limit or a cursor is already bounded; pass it on.
  async function fetchListing(rawParams) {
    // Every phone listing (full, recent-N, or a later page) hides automation threads the same way,
    // so the phone never mixes them back in through its bounded "recent" syncs.
    const params = { ...rawParams, sourceKinds: narrowSourceKinds(rawParams.sourceKinds) };
    if (params.sourceKinds === undefined) {
      delete params.sourceKinds;
    }
    const isFullHistoryRequest = params.limit == null && isBlankCursor(params.cursor);
    if (!isFullHistoryRequest || !Number.isFinite(maxThreads)) {
      return { result: await fetchPage(params), pages: 1, capped: false };
    }

    const collected = [];
    let firstResult = null;
    let cursor = null;
    let pages = 0;
    let capped = false;
    do {
      const remaining = maxThreads - collected.length;
      const pageParams = { ...params, cursor, limit: Math.min(CODEX_MAX_PAGE_SIZE, remaining) };
      const result = await fetchPage(pageParams);
      pages += 1;
      firstResult ??= result;
      const page = readThreadArray(result);
      collected.push(...page);
      cursor = readNextCursor(result);
      if (page.length === 0) {
        break;
      }
      if (collected.length >= maxThreads) {
        capped = !isBlankCursor(cursor);
        break;
      }
    } while (!isBlankCursor(cursor));

    const result = {
      ...(firstResult && typeof firstResult === "object" ? firstResult : {}),
      data: collected.slice(0, maxThreads),
      nextCursor: null,
    };
    delete result.next_cursor;
    delete result.items;
    delete result.threads;
    return { result, pages, capped };
  }

  function countInFlight() {
    let count = 0;
    for (const entry of entries.values()) {
      if (entry.settledAt == null) {
        count += 1;
      }
    }
    return count;
  }

  function pruneEntries() {
    const current = now();
    for (const [key, entry] of entries) {
      if (entry.settledAt != null && current - entry.settledAt >= cacheTtlMs) {
        entries.delete(key);
      }
    }
    while (entries.size > MAX_CACHE_ENTRIES) {
      entries.delete(entries.keys().next().value);
    }
  }

  // Resolves to the `result` object for one phone thread/list request.
  function handle(params = {}) {
    pruneEntries();
    const key = cacheKeyForParams(params);
    const startedAt = now();
    const existing = entries.get(key);
    if (existing) {
      const source = existing.settledAt == null ? "joined in-flight request" : "served from cache";
      return existing.promise.then(({ result }) => {
        logger.log(`${logPrefix}[thread-list] ${source} (${describeParams(params)}) items=${readThreadArray(result).length}`);
        return result;
      });
    }

    const entry = { promise: null, settledAt: null };
    logger.log(`${logPrefix}[thread-list] fetching (${describeParams(params)}) in flight: ${countInFlight() + 1}`);
    entry.promise = fetchListing(params).then(
      (outcome) => {
        // An invalidation during the fetch already removed this entry, so the result is not cached.
        if (entries.get(key) === entry) {
          entry.settledAt = now();
        }
        logger.log(
          `${logPrefix}[thread-list] fetched (${describeParams(params)}) items=${readThreadArray(outcome.result).length}`
          + ` pages=${outcome.pages}${outcome.capped ? ` capped at ${maxThreads}` : ""} in ${now() - startedAt}ms`
        );
        return outcome;
      },
      (error) => {
        if (entries.get(key) === entry) {
          entries.delete(key);
        }
        logger.warn(
          `${logPrefix}[thread-list] fetch failed (${describeParams(params)}) after ${now() - startedAt}ms: `
          + `${error?.message || error}`
        );
        throw error;
      }
    );
    entries.set(key, entry);
    return entry.promise.then(({ result }) => result);
  }

  // Drops cached listings. In-flight fetches still answer the callers already waiting on them,
  // but their results are not cached and later requests start a fresh fetch.
  function invalidate() {
    entries.clear();
  }

  // Call for every phone message that reaches Codex.
  function observePhoneMessage(rawMessage) {
    if (entries.size === 0 || typeof rawMessage !== "string") {
      return;
    }
    const methodMatch = /"method"\s*:\s*"([^"]+)"/.exec(rawMessage);
    const method = (methodMatch?.[1] || "").replace(/\\\//g, "/");
    if ((method.startsWith("thread/") || method.startsWith("turn/")) && !READ_ONLY_THREAD_METHODS.has(method)) {
      invalidate();
    }
  }

  // Call for every Codex message; reads only the head, never parses large payloads.
  function observeCodexMessage(rawMessage) {
    if (entries.size === 0 || typeof rawMessage !== "string") {
      return;
    }
    if (LISTING_CHANGE_NOTIFICATION_PATTERN.test(rawMessage)) {
      invalidate();
    }
  }

  return {
    handle,
    invalidate,
    observeCodexMessage,
    observePhoneMessage,
    cachedEntryCount: () => entries.size,
  };
}

// Keeps only the sources a person opens themselves. Without a sourceKinds list Codex already
// uses its own default; if the phone asked only for other sources, honour its request.
function narrowSourceKinds(sourceKinds) {
  if (!Array.isArray(sourceKinds)) {
    return sourceKinds;
  }
  const narrowed = sourceKinds.filter((kind) => FULL_HISTORY_SOURCE_KINDS.includes(kind));
  return narrowed.length > 0 ? narrowed : sourceKinds;
}

function readThreadArray(result) {
  if (!result || typeof result !== "object") {
    return [];
  }
  const page = result.data ?? result.items ?? result.threads;
  return Array.isArray(page) ? page : [];
}

function readNextCursor(result) {
  if (!result || typeof result !== "object") {
    return null;
  }
  return result.nextCursor ?? result.next_cursor ?? null;
}

function describeParams(params) {
  const parts = [params.archived ? "archived" : "active"];
  if (params.limit != null) {
    parts.push(`limit=${params.limit}`);
  }
  if (!isBlankCursor(params.cursor)) {
    parts.push("cursor");
  }
  return parts.join(" ");
}

module.exports = {
  createThreadListRelay,
  parseThreadListRequest,
  readThreadListMaxFromEnv,
};
