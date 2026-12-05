// FILE: thread-ownership.test.js
// Purpose: Verifies the bridge explains threads held by another Codex app instead of letting the
//          phone fork them, and decides which phone-held threads to hand back to the Mac.
// Layer: Unit test
// Exports: node:test suite
// Depends on: node:test, node:assert/strict, ../src/thread-ownership

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createThreadOwnershipTracker,
  THREAD_IN_USE_ELSEWHERE_MESSAGE,
} = require("../src/thread-ownership");

const quietLogger = { log() {}, warn() {} };

function createTracker(clock = { value: 1_000 }) {
  return { clock, tracker: createThreadOwnershipTracker({ now: () => clock.value, logger: quietLogger }) };
}

// iOS JSONEncoder escapes "/" in method names.
function phoneRequest(id, method, params) {
  return JSON.stringify({ id, method, params }).replace(/\//g, "\\/");
}

test("an 'active writer' resume and the follow-up 'thread not found' turn become a clear in-use message", () => {
  const { tracker } = createTracker();

  tracker.observePhoneRequest(phoneRequest("r1", "thread/resume", { threadId: "T1" }));
  const resumeReply = JSON.parse(tracker.rewriteCodexMessage(
    '{"id":"r1","error":{"code":-32600,"message":"thread T1 already has an active writer"}}'
  ));
  assert.equal(resumeReply.id, "r1");
  assert.equal(resumeReply.error.message, THREAD_IN_USE_ELSEWHERE_MESSAGE);
  assert.equal(resumeReply.error.data.errorCode, "thread_in_use_elsewhere");
  assert.equal(resumeReply.error.data.threadId, "T1");
  assert.doesNotMatch(resumeReply.error.message, /not found|unknown thread/i);

  tracker.observePhoneRequest(phoneRequest("t1", "turn/start", { threadId: "T1", input: [] }));
  const turnReply = JSON.parse(tracker.rewriteCodexMessage(
    '{"id":"t1","error":{"code":-32600,"message":"thread not found: T1"}}'
  ));
  assert.equal(turnReply.error.message, THREAD_IN_USE_ELSEWHERE_MESSAGE);
  assert.equal(turnReply.error.data.codexMessage, "thread not found: T1");
});

test("ordinary errors and successes pass through untouched", () => {
  const { tracker } = createTracker();

  tracker.observePhoneRequest(phoneRequest("t1", "turn/start", { threadId: "T9" }));
  const notFound = '{"id":"t1","error":{"code":-32600,"message":"thread not found: T9"}}';
  assert.equal(tracker.rewriteCodexMessage(notFound), notFound);

  tracker.observePhoneRequest(phoneRequest("r2", "thread/resume", { threadId: "T2" }));
  const ok = '{"id":"r2","result":{"thread":{"id":"T2"}}}';
  assert.equal(tracker.rewriteCodexMessage(ok), ok);

  const unrelated = '{"id":"other","error":{"message":"already has an active writer"}}';
  assert.equal(tracker.rewriteCodexMessage(unrelated), unrelated);
});

test("an in-use mark expires and a later successful resume clears it", () => {
  const { tracker, clock } = createTracker();

  tracker.observePhoneRequest(phoneRequest("r1", "thread/resume", { threadId: "T1" }));
  tracker.rewriteCodexMessage('{"id":"r1","error":{"message":"thread T1 already has an active writer"}}');
  assert.equal(tracker.isHeldElsewhere("T1"), true);

  tracker.observePhoneRequest(phoneRequest("r2", "thread/resume", { threadId: "T1" }));
  tracker.rewriteCodexMessage('{"id":"r2","result":{}}');
  assert.equal(tracker.isHeldElsewhere("T1"), false);

  tracker.observePhoneRequest(phoneRequest("r3", "thread/resume", { threadId: "T3" }));
  tracker.rewriteCodexMessage('{"id":"r3","error":{"message":"thread T3 already has an active writer"}}');
  clock.value += 11 * 60_000;
  assert.equal(tracker.isHeldElsewhere("T3"), false);
});

test("threads are released once the phone moves on, but never mid-turn", () => {
  const { tracker, clock } = createTracker();

  tracker.observePhoneRequest(phoneRequest("r1", "thread/resume", { threadId: "A" }));
  tracker.rewriteCodexMessage('{"id":"r1","result":{}}');
  tracker.observePhoneRequest(phoneRequest("t1", "turn/start", { threadId: "A" }));
  tracker.rewriteCodexMessage('{"method":"turn/started","params":{"threadId":"A","turn":{}}}');
  tracker.observePhoneRequest(phoneRequest("r2", "thread/resume", { threadId: "B" }));
  tracker.rewriteCodexMessage('{"id":"r2","result":{}}');

  // Phone is active on B; A still has a running turn.
  assert.deepEqual(tracker.collectThreadsToRelease({ quietMs: 60_000 }), []);

  tracker.rewriteCodexMessage('{"method":"turn/completed","params":{"threadId":"A","turn":{}}}');
  assert.deepEqual(tracker.collectThreadsToRelease({ quietMs: 60_000 }), ["A"]);
  tracker.markReleased("A");

  // Phone goes quiet (backgrounded or disconnected): its current thread is handed back too.
  clock.value += 59_000;
  assert.deepEqual(tracker.collectThreadsToRelease({ quietMs: 60_000 }), []);
  clock.value += 1_000;
  assert.deepEqual(tracker.collectThreadsToRelease({ quietMs: 60_000 }), ["B"]);
});

test("threads the phone creates are tracked, and thread/read alone does not claim a thread", () => {
  const { tracker, clock } = createTracker();

  tracker.observePhoneRequest(phoneRequest("s1", "thread/start", { cwd: "/repo" }));
  tracker.rewriteCodexMessage('{"id":"s1","result":{"thread":{"id":"NEW"}}}');
  tracker.observePhoneRequest(phoneRequest("x1", "thread/read", { threadId: "READONLY" }));
  tracker.rewriteCodexMessage('{"id":"x1","result":{}}');

  assert.deepEqual(tracker.phoneThreadIds(), ["NEW"]);
  clock.value += 60_000;
  assert.deepEqual(tracker.collectThreadsToRelease({ quietMs: 60_000 }), ["NEW"]);
});

test("a phone turn on a released thread is flagged so the bridge reloads it first", () => {
  const { tracker } = createTracker();

  tracker.observePhoneRequest(phoneRequest("r1", "thread/resume", { threadId: "A" }));
  tracker.rewriteCodexMessage('{"id":"r1","result":{}}');
  assert.equal(tracker.needsResumeBeforeTurn(phoneRequest("t0", "turn/start", { threadId: "A" })), null);

  tracker.markReleased("A");
  assert.deepEqual(tracker.needsResumeBeforeTurn(phoneRequest("t1", "turn/start", { threadId: "A" })), {
    id: "t1",
    threadId: "A",
  });
  assert.equal(tracker.needsResumeBeforeTurn(phoneRequest("t2", "turn/start", { threadId: "B" })), null);
  assert.equal(tracker.needsResumeBeforeTurn(phoneRequest("r9", "thread/resume", { threadId: "A" })), null);

  tracker.markResumedByBridge("A");
  assert.equal(tracker.needsResumeBeforeTurn(phoneRequest("t3", "turn/start", { threadId: "A" })), null);
});

test("a refused reload produces the in-use error for the phone's turn", () => {
  const { tracker } = createTracker();

  const reply = JSON.parse(tracker.buildInUseElsewhereResponse("t1", "A", "thread A already has an active writer"));
  assert.equal(reply.id, "t1");
  assert.equal(reply.error.message, THREAD_IN_USE_ELSEWHERE_MESSAGE);
  assert.equal(reply.error.data.errorCode, "thread_in_use_elsewhere");
  assert.equal(tracker.isHeldElsewhere("A"), true);
});
