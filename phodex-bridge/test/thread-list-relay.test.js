// FILE: thread-list-relay.test.js
// Purpose: Verifies the bridge caps full-history thread/list requests, shares duplicate fetches,
//          reuses fresh results briefly, and drops them when the listing changes.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, ../src/thread-list-relay

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createThreadListRelay,
  parseThreadListRequest,
  readThreadListMaxFromEnv,
} = require("../src/thread-list-relay");

const quietLogger = { log() {}, warn() {} };

// Fake Codex history: `total` threads served newest-first, at most 100 per page.
function createFakeCodex(total, { archivedTotal = 0 } = {}) {
  const calls = [];
  const fetchPage = async (params) => {
    calls.push(params);
    const count = params.archived ? archivedTotal : total;
    const start = params.cursor ? Number(params.cursor) : 0;
    const pageSize = Math.min(params.limit ?? 25, 100);
    const end = Math.min(start + pageSize, count);
    const data = [];
    for (let index = start; index < end; index += 1) {
      data.push({ id: `${params.archived ? "a" : "t"}${index}` });
    }
    return { data, nextCursor: end < count ? String(end) : null, backwardsCursor: "b" };
  };
  return { calls, fetchPage };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("parseThreadListRequest only matches thread/list requests with an id", () => {
  assert.deepEqual(
    parseThreadListRequest('{"id":4,"method":"thread/list","params":{"archived":true}}'),
    { id: 4, params: { archived: true } }
  );
  assert.deepEqual(parseThreadListRequest('{"id":"x","method":"thread/list"}'), { id: "x", params: {} });
  // iOS JSONEncoder escapes slashes.
  assert.deepEqual(
    parseThreadListRequest('{"id":"y","method":"thread\\/list","params":{"cursor":null}}'),
    { id: "y", params: { cursor: null } }
  );
  assert.equal(parseThreadListRequest('{"method":"thread/list"}'), null);
  assert.equal(parseThreadListRequest('{"id":1,"method":"thread/read","params":{"note":"thread/list"}}'), null);
  assert.equal(parseThreadListRequest("not json thread/list"), null);
});

test("full-history requests return only the newest threads and stop phone pagination", async () => {
  const codex = createFakeCodex(2_464);
  const relay = createThreadListRelay({ fetchPage: codex.fetchPage, maxThreads: 200, logger: quietLogger });

  const result = await relay.handle({ sourceKinds: ["cli", "exec"], cursor: null });

  assert.equal(result.data.length, 200);
  assert.equal(result.data[0].id, "t0");
  assert.equal(result.data[199].id, "t199");
  assert.equal(result.nextCursor, null);
  assert.equal(result.backwardsCursor, "b");
  assert.equal(codex.calls.length, 2);
  assert.deepEqual(codex.calls[0], { sourceKinds: ["cli"], cursor: null, limit: 100 });
  assert.deepEqual(codex.calls[1], { sourceKinds: ["cli"], cursor: "100", limit: 100 });
});

test("every phone listing drops exec and slow-to-scan sources unless the phone asked only for them", async () => {
  const codex = createFakeCodex(10);
  const relay = createThreadListRelay({ fetchPage: codex.fetchPage, maxThreads: 200, logger: quietLogger });

  await relay.handle({ sourceKinds: ["cli", "vscode", "appServer", "exec", "unknown"], cursor: null });
  await relay.handle({ sourceKinds: ["exec"], archived: true });
  await relay.handle({ archived: false });
  await relay.handle({ sourceKinds: ["cli", "vscode", "exec"], limit: 5 });
  await relay.handle({ sourceKinds: ["vscode", "exec"], cursor: "4" });

  assert.deepEqual(codex.calls, [
    { sourceKinds: ["cli", "vscode"], cursor: null, limit: 100 },
    { sourceKinds: ["exec"], archived: true, cursor: null, limit: 100 },
    { archived: false, cursor: null, limit: 100 },
    { sourceKinds: ["cli", "vscode"], limit: 5 },
    { sourceKinds: ["vscode"], cursor: "4" },
  ]);
});

test("short histories are returned whole and an uneven cap asks only for what is missing", async () => {
  const small = createFakeCodex(37);
  const smallRelay = createThreadListRelay({ fetchPage: small.fetchPage, maxThreads: 200, logger: quietLogger });
  const smallResult = await smallRelay.handle({});
  assert.equal(smallResult.data.length, 37);
  assert.equal(smallResult.nextCursor, null);
  assert.equal(small.calls.length, 1);

  const large = createFakeCodex(500);
  const unevenRelay = createThreadListRelay({ fetchPage: large.fetchPage, maxThreads: 150, logger: quietLogger });
  const unevenResult = await unevenRelay.handle({});
  assert.equal(unevenResult.data.length, 150);
  assert.deepEqual(large.calls.map((call) => call.limit), [100, 50]);
});

test("requests that already carry a limit or a cursor are passed to Codex unchanged", async () => {
  const codex = createFakeCodex(500);
  const relay = createThreadListRelay({ fetchPage: codex.fetchPage, maxThreads: 200, logger: quietLogger });

  const limited = await relay.handle({ limit: 40 });
  assert.equal(limited.data.length, 40);
  assert.equal(limited.nextCursor, "40");

  const paged = await relay.handle({ cursor: "300" });
  assert.equal(paged.data[0].id, "t300");
  assert.deepEqual(codex.calls, [{ limit: 40 }, { cursor: "300" }]);
});

test("a disabled cap passes full-history requests through", async () => {
  const codex = createFakeCodex(500);
  const relay = createThreadListRelay({ fetchPage: codex.fetchPage, maxThreads: Infinity, logger: quietLogger });

  const result = await relay.handle({ cursor: null });
  assert.equal(result.nextCursor, "25");
  assert.deepEqual(codex.calls, [{ cursor: null }]);
});

test("identical concurrent requests share one fetch and fresh results are reused", async () => {
  const gate = deferred();
  const calls = [];
  const clock = { value: 0 };
  const relay = createThreadListRelay({
    fetchPage: async (params) => {
      calls.push(params);
      await gate.promise;
      return { data: [{ id: `t${calls.length}` }], nextCursor: null };
    },
    now: () => clock.value,
    cacheTtlMs: 10_000,
    logger: quietLogger,
  });

  const first = relay.handle({ sourceKinds: ["cli"], cursor: null });
  const second = relay.handle({ cursor: null, sourceKinds: ["cli"] });
  const archived = relay.handle({ sourceKinds: ["cli"], cursor: null, archived: true });
  gate.resolve();

  const [firstResult, secondResult] = await Promise.all([first, second, archived]);
  assert.equal(calls.length, 2);
  assert.deepEqual(firstResult, secondResult);

  clock.value = 9_000;
  await relay.handle({ sourceKinds: ["cli"], cursor: null });
  assert.equal(calls.length, 2);

  clock.value = 20_000;
  await relay.handle({ sourceKinds: ["cli"], cursor: null });
  assert.equal(calls.length, 3);
});

test("failures reach every waiting caller and are never cached", async () => {
  let attempt = 0;
  const relay = createThreadListRelay({
    fetchPage: async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("Codex request timed out: thread/list");
      }
      return { data: [{ id: "t0" }], nextCursor: null };
    },
    logger: quietLogger,
  });

  const results = await Promise.allSettled([relay.handle({}), relay.handle({})]);
  assert.deepEqual(results.map((result) => result.status), ["rejected", "rejected"]);
  assert.match(results[0].reason.message, /timed out/);
  assert.equal(relay.cachedEntryCount(), 0);

  const retry = await relay.handle({});
  assert.equal(retry.data.length, 1);
  assert.equal(attempt, 2);
});

test("listing changes from the phone or Codex drop cached results", async () => {
  const codex = createFakeCodex(10);
  const relay = createThreadListRelay({ fetchPage: codex.fetchPage, logger: quietLogger });

  await relay.handle({});
  relay.observePhoneMessage('{"id":9,"method":"thread/read","params":{}}');
  relay.observeCodexMessage('{"method":"turn/started","params":{}}');
  await relay.handle({});
  assert.equal(codex.calls.length, 1);

  relay.observePhoneMessage('{"id":10,"method":"turn\\/start","params":{}}');
  assert.equal(relay.cachedEntryCount(), 0);
  await relay.handle({});
  assert.equal(codex.calls.length, 2);

  relay.observeCodexMessage('{"method":"thread/started","params":{"thread":{}}}');
  assert.equal(relay.cachedEntryCount(), 0);
});

test("an invalidation during a fetch keeps that result out of the cache", async () => {
  const gate = deferred();
  let calls = 0;
  const relay = createThreadListRelay({
    fetchPage: async () => {
      calls += 1;
      const callNumber = calls;
      if (callNumber === 1) {
        await gate.promise;
      }
      return { data: [{ id: `t${callNumber}` }], nextCursor: null };
    },
    logger: quietLogger,
  });

  const stale = relay.handle({});
  relay.observePhoneMessage('{"id":1,"method":"thread/archive","params":{}}');
  const fresh = relay.handle({});
  gate.resolve();

  assert.equal((await stale).data[0].id, "t1");
  assert.equal((await fresh).data[0].id, "t2");
  assert.equal(calls, 2);
});

test("REMODEX_THREAD_LIST_MAX sets or disables the cap", () => {
  assert.equal(readThreadListMaxFromEnv({}), 200);
  assert.equal(readThreadListMaxFromEnv({ REMODEX_THREAD_LIST_MAX: "500" }), 500);
  assert.equal(readThreadListMaxFromEnv({ REMODEX_THREAD_LIST_MAX: "0" }), Infinity);
  assert.equal(readThreadListMaxFromEnv({ REMODEX_THREAD_LIST_MAX: "abc" }), 200);
});
