"use strict";
// A linked browser must stay linked while it is used: the certificate-backed
// WEB_PWA session slides (30 days idle) up to the certificate expiry, while
// recovery and AI_AGENT sessions keep the fixed 7-day life.
process.env.NODE_ENV = "test";

const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Fastify = require("fastify");
const Database = require("better-sqlite3");
const { configure, db } = require("../src/pairingDb");
const sessions = require("../src/linkedSessions");
const { registerPairingRoutes } = require("../src/pairingRoutes");

const DAY = 86400000;
const START = Date.UTC(2026, 0, 1);
const CAPS = ["READ_MESSAGES", "SEND_MESSAGES"];
const realNow = Date.now;
let clock = START;

beforeEach(() => {
  configure(new Database(":memory:"));
  clock = START;
  Date.now = () => clock;
});
afterEach(() => { Date.now = realNow; });

const advance = days => { clock += days * DAY; };
const linked = (certDays = 180) => sessions.issue("web-1", CAPS, 1, clock + certDays * DAY);
const sha = token => crypto.createHash("sha256").update(token).digest("hex");

function insertLegacy(token, { trustSequence, deviceType }) {
  const session = { deviceId: "web-legacy", capabilities: CAPS, trustSequence, createdAt: clock,
    expiresAt: clock + 7 * DAY, ...(deviceType ? { deviceType } : {}) };
  db().prepare("INSERT INTO linked_sessions VALUES (?, ?, ?, ?, ?)")
    .run(sha(token), session.deviceId, session.expiresAt, clock, JSON.stringify(session));
}

test("a browser used daily stays linked past 7 and past 30 days", () => {
  const token = linked();
  for (let day = 1; day <= 75; day++) {
    advance(1);
    assert.ok(sessions.resolve(token), `day ${day}`);
  }
});

test("a browser unused for 30 days is unlinked", () => {
  assert.equal(sessions.LINK_IDLE_TTL_MS, 30 * DAY);
  const token = linked();
  advance(29);
  assert.ok(sessions.resolve(token));
  advance(30);
  assert.equal(sessions.resolve(token), null);
  assert.equal(sessions.resolve(token), null);
});

test("daily use never outlives the certificate", () => {
  const start = clock;
  const token = linked(50);
  for (let day = 1; day < 50; day++) {
    advance(1);
    const session = sessions.resolve(token);
    assert.ok(session, `day ${day}`);
    assert.ok(session.expiresAt <= start + 50 * DAY);
  }
  advance(1);
  assert.equal(sessions.resolve(token), null);
});

for (const [name, issue] of [
  ["recovery", () => sessions.issue("pwa-access-1", ["READ_MESSAGES", "READ_PAIRING_DIAGNOSTICS"])],
  ["AI_AGENT", () => sessions.issue("ai-1", ["READ_MESSAGES", "AI_SUGGEST"], 1, clock + 180 * DAY, "AI_AGENT")],
]) {
  test(`${name} session still ends at 7 days despite use`, () => {
    const token = issue();
    for (let day = 1; day < 7; day++) { advance(1); assert.ok(sessions.resolve(token), `day ${day}`); }
    advance(1);
    assert.equal(sessions.resolve(token), null);
  });
}

test("revocation ends a renewable session and use does not revive it", () => {
  const token = linked();
  advance(3);
  assert.ok(sessions.resolve(token));
  sessions.revokeDevice("web-1");
  assert.equal(sessions.resolve(token), null);
  assert.equal(db().prepare("SELECT count(*) AS n FROM linked_sessions").get().n, 0);
});

for (const deviceType of [undefined, "WEB_PWA"]) {
  test(`existing phone-certificate session (deviceType ${deviceType}) is renewed without re-linking`, () => {
    const start = clock;
    insertLegacy("legacy-cert", { trustSequence: 3, deviceType });
    advance(6);
    assert.equal(sessions.resolve("legacy-cert").certificateExpiresAt, start + 179 * DAY);
    for (let day = 7; day < 179; day++) { advance(1); assert.ok(sessions.resolve("legacy-cert"), `day ${day}`); }
    advance(1);
    assert.equal(sessions.resolve("legacy-cert"), null);
  });
}

test("existing recovery session is not renewed", () => {
  insertLegacy("legacy-recovery", { trustSequence: 0, deviceType: "WEB_PWA" });
  advance(6);
  assert.ok(sessions.resolve("legacy-recovery"));
  advance(1);
  assert.equal(sessions.resolve("legacy-recovery"), null);
});

async function app(t) {
  const server = Fastify({ logger: false });
  await server.register(require("@fastify/cookie"));
  registerPairingRoutes(server, { publicWebOrigin: "https://gmweb.example" });
  t.after(() => server.close());
  return token => server.inject({ method: "GET", url: "/api/v1/linked-session",
    cookies: { [sessions.COOKIE_NAME]: token } });
}

test("GET linked-session extends the cookie of a renewable session", async t => {
  const get = await app(t);
  const token = linked(100);
  advance(5);
  const response = await get(token);
  assert.equal(response.json().authenticated, true);
  assert.equal(response.headers["cache-control"], "no-store");
  const cookie = response.cookies.find(item => item.name === sessions.COOKIE_NAME);
  assert.ok(cookie, "cookie re-set");
  assert.equal(cookie.value, token);
  assert.equal(cookie.maxAge, 95 * 86400);
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.secure, true);
  assert.equal(cookie.sameSite, "Strict");
  assert.equal(cookie.path, "/");
});

test("GET linked-session sets no cookie for a recovery or absent session", async t => {
  const get = await app(t);
  const recovery = await get(sessions.issue("pwa-access-1", ["READ_MESSAGES"]));
  assert.equal(recovery.json().authenticated, true);
  assert.equal(recovery.headers["set-cookie"], undefined);
  const absent = await get("unknown");
  assert.equal(absent.json().authenticated, false);
  assert.equal(absent.headers["set-cookie"], undefined);
  assert.equal(absent.headers["cache-control"], "no-store");
});
