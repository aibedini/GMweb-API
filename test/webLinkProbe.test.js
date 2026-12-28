"use strict";
// Only a real "not linked" answer may show the pairing screen; an unreachable
// server must be retried instead.
const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../web/src/lib/linkProbe.ts");
const json = (body, status = 200) => async () => Response.json(body, { status });

test("an OK JSON answer decides linked and not linked", async () => {
  const { probeLinkedSession } = await load();
  const session = { authenticated: true, deviceId: "web-1", capabilities: ["READ_MESSAGES"] };
  assert.deepEqual(await probeLinkedSession(json(session)), session);
  assert.deepEqual(await probeLinkedSession(json({ authenticated: false })), { authenticated: false });
});

test("anything else is unknown, never not linked", async () => {
  const { probeLinkedSession } = await load();
  for (const fetchImpl of [
    async () => { throw new TypeError("network"); },
    async () => new Response("<html>Bad Gateway</html>", { status: 502 }),
    async () => new Response("<html></html>", { status: 200 }),
    json({ authenticated: false }, 503),
    json({ error: "nope" }),
    json({ authenticated: "false" }),
    json(null),
  ]) assert.equal(await probeLinkedSession(fetchImpl), null);
});

test("a hanging attempt times out as unknown", async () => {
  const { probeLinkedSession } = await load();
  const hang = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  assert.equal(await probeLinkedSession(hang, 5), null);
});

function scheduler() {
  const pending = [];
  return { pending,
    setTimeout: (run, ms) => { const timer = { run, ms }; pending.push(timer); return timer; },
    clearTimeout: timer => { const at = pending.indexOf(timer); if (at >= 0) pending.splice(at, 1); },
  };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test("retries with backoff from 2s to a 30s cap, then reports the answer once", async () => {
  const { watchLinkStatus } = await load();
  const timers = scheduler();
  let up = false, unreachable = 0;
  const answers = [];
  watchLinkStatus({
    fetchImpl: async () => { if (!up) throw new TypeError("down"); return Response.json({ authenticated: true }); },
    onUnreachable: () => { unreachable += 1; },
    onAnswer: (session, retried) => answers.push([session.authenticated, retried]),
    timers,
  });
  const delays = [];
  for (let attempt = 0; attempt < 6; attempt++) {
    await settle();
    const timer = timers.pending.shift();
    delays.push(timer.ms);
    if (attempt === 5) up = true;
    timer.run();
  }
  await settle();
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(unreachable, 6);
  assert.deepEqual(answers, [[true, true]]);
  assert.equal(timers.pending.length, 0);
});

test("cancel stops retries and ignores a late answer", async () => {
  const { watchLinkStatus } = await load();
  const timers = scheduler();
  const calls = [];
  const callbacks = { onUnreachable: () => calls.push("unreachable"), onAnswer: () => calls.push("answer"), timers };
  const stop = watchLinkStatus({ fetchImpl: async () => { throw new TypeError("down"); }, ...callbacks });
  await settle();
  stop();
  assert.equal(timers.pending.length, 0);
  watchLinkStatus({ fetchImpl: json({ authenticated: false }), ...callbacks })();
  await settle();
  assert.deepEqual(calls, ["unreachable"]);
});
