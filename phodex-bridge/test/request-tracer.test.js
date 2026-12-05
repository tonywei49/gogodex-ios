// FILE: request-tracer.test.js
// Purpose: Verifies phone→Codex request tracing logs failures, slow replies, timeouts, and shell-critical successes.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, ../src/request-tracer, ../src/log-timestamps

const test = require("node:test");
const assert = require("node:assert/strict");

const { createPhoneRequestTracer } = require("../src/request-tracer");
const { formatLogTimestamp, installConsoleTimestamps } = require("../src/log-timestamps");

function createRecordingLogger() {
  const lines = [];
  return {
    lines,
    log: (line) => lines.push(["log", line]),
    warn: (line) => lines.push(["warn", line]),
  };
}

function createTracer(logger, clock) {
  return createPhoneRequestTracer({
    logger,
    now: () => clock.value,
    sweepIntervalMs: 0,
  });
}

test("tracer logs codex errors with method and elapsed time", () => {
  const logger = createRecordingLogger();
  const clock = { value: 1_000 };
  const tracer = createTracer(logger, clock);

  tracer.trackPhoneRequest('{"id":7,"method":"thread/read","params":{}}');
  clock.value = 1_250;
  tracer.observeCodexMessage('{"id":7,"error":{"code":-32000,"message":"thread not found"}}');

  assert.deepEqual(logger.lines, [
    ["warn", "[remodex][trace] thread/read id=7 failed after 250ms: thread not found"],
  ]);
  assert.equal(tracer.pendingCount(), 0);
});

test("tracer always logs thread/list outcome but stays quiet for fast routine requests", () => {
  const logger = createRecordingLogger();
  const clock = { value: 0 };
  const tracer = createTracer(logger, clock);

  tracer.trackPhoneRequest('{"id":"a","method":"thread/list"}');
  tracer.trackPhoneRequest('{"id":"b","method":"thread/read"}');
  clock.value = 40;
  tracer.observeCodexMessage('{"id":"a","result":{"data":[]}}');
  tracer.observeCodexMessage('{"id":"b","result":{}}');

  assert.deepEqual(logger.lines, [
    ["log", `[remodex][trace] thread/list id=a ok in 40ms bytes=${'{"id":"a","result":{"data":[]}}'.length}`],
  ]);
});

test("tracer flags slow replies and requests that never get an answer", () => {
  const logger = createRecordingLogger();
  const clock = { value: 0 };
  const tracer = createTracer(logger, clock);

  tracer.trackPhoneRequest('{"id":1,"method":"turn/start"}');
  tracer.trackPhoneRequest('{"id":2,"method":"thread/resume"}');
  clock.value = 6_000;
  tracer.observeCodexMessage('{"id":1,"result":{}}');
  clock.value = 31_000;
  tracer.sweep();

  assert.deepEqual(logger.lines, [
    ["warn", `[remodex][trace] turn/start id=1 slow: 6000ms bytes=${'{"id":1,"result":{}}'.length}`],
    ["warn", "[remodex][trace] thread/resume id=2 got no reply from codex after 31000ms"],
  ]);
  assert.equal(tracer.pendingCount(), 0);
});

test("tracer ignores notifications, unknown ids and malformed payloads", () => {
  const logger = createRecordingLogger();
  const tracer = createTracer(logger, { value: 0 });

  tracer.trackPhoneRequest('{"method":"initialized"}');
  tracer.trackPhoneRequest("not json");
  tracer.observeCodexMessage('{"id":99,"result":{}}');
  tracer.observeCodexMessage('{"method":"turn/started","params":{}}');

  assert.deepEqual(logger.lines, []);
  assert.equal(tracer.pendingCount(), 0);
});

test("tracer handles error-first responses and logs every request in full-trace mode", () => {
  const logger = createRecordingLogger();
  const clock = { value: 0 };
  const tracer = createPhoneRequestTracer({ logger, now: () => clock.value, sweepIntervalMs: 0, logAll: true });

  tracer.trackPhoneRequest('{"id":3,"method":"thread/read"}');
  tracer.trackPhoneRequest('{"id":"x\\"y","method":"thread/resume"}');
  clock.value = 12;
  tracer.observeCodexMessage('{"error":{"code":-32600,"message":"bad"},"id":3}');
  tracer.observeCodexMessage('{"id":"x\\"y","result":{"ok":true}}');

  assert.deepEqual(logger.lines, [
    ["log", "[remodex][trace] -> thread/read id=3 (in flight: 1)"],
    ["log", '[remodex][trace] -> thread/resume id=x"y (in flight: 2)'],
    ["warn", "[remodex][trace] thread/read id=3 failed after 12ms: bad"],
    ["log", `[remodex][trace] thread/resume id=x"y ok in 12ms bytes=${'{"id":"x\\"y","result":{"ok":true}}'.length}`],
  ]);
});

test("console timestamps prefix each line once with local time", () => {
  const calls = [];
  const fakeConsole = {
    log: (...args) => calls.push(args),
    warn: (...args) => calls.push(args),
  };
  const fixed = new Date(2026, 11, 5, 9, 4, 3, 7);

  installConsoleTimestamps(fakeConsole, () => fixed);
  installConsoleTimestamps(fakeConsole, () => fixed);
  fakeConsole.log("[remodex] connected");

  assert.equal(formatLogTimestamp(fixed), "2026-12-05 09:04:03.007");
  assert.deepEqual(calls, [["2026-12-05 09:04:03.007", "[remodex] connected"]]);
});
