"use strict";
// A DEVICE_CAPABILITIES_CHANGED trust statement must change what the linked
// session may do: a renewable session can live for 180 days, so the server
// cannot keep the capabilities it was issued with.
process.env.NODE_ENV = "test";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Fastify = require("fastify");
const Database = require("better-sqlite3");
const fixture = require("./pairingFixture");
const { configure, db: sharedDb } = require("../src/pairingDb");
const linkedSessions = require("../src/linkedSessions");
const { authorizeLinkedSession } = require("../src/linkedDeviceAuth");
const { AgentAuthService } = require("../src/agentAuth");
const { TrustRegistry } = require("../src/trustRegistry");
const { CommandEngine } = require("../src/commandEngine");
const { EventStore } = require("../src/eventStore");
const { registerControlPlaneRoutes } = require("../src/controlPlaneRoutes");

const PHONE = "phone-primary";
const WEB = "web-capabilities";
const FULL = ["READ_MESSAGES", "SEND_MESSAGES", "MARK_READ", "RECEIVE_NOTIFICATIONS"];
const DAY = 86400000;
const stored = token => linkedSessions.resolve(token).capabilities;

test("a signed capability change applies to the live session, and only when applied", async t => {
  const db = new Database(":memory:");
  configure(db);
  const svc = new AgentAuthService(db);
  const phone = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  svc.registerIdentity({ deviceId: PHONE, forcePrimary: true, publicKeys: {
    signing: phone.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    trustRoot: fixture.rootPublicKey } });

  const app = Fastify({ logger: false });
  // Mirrors server.js, which registers the same limiter ahead of its auth hook.
  await app.register(require("@fastify/rate-limit"), { global: false });
  await app.register(require("@fastify/cookie"));
  const parse = app.getDefaultJsonParser("error", "error");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    req.rawBody = Buffer.from(String(body || ""), "utf8");
    parse(req, body, done);
  });
  app.addHook("preHandler", (request, reply, done) => {
    if (authorizeLinkedSession(request, reply) !== "denied") done();
  });
  registerControlPlaneRoutes(app, {
    trustRegistry: new TrustRegistry(db), commandEngine: new CommandEngine(db),
    eventStore: new EventStore(db), accountId: "default", linkedSessions,
    checkRateLimit: () => ({ allowed: true }),
    authorizeAgent: request => {
      const auth = svc.verifyAgentHeader(request, request.rawBody || Buffer.alloc(0));
      return auth.ok ? { deviceId: auth.deviceId, role: svc.getRole(auth.deviceId) } : null;
    },
  });
  t.after(async () => { await app.close(); db.close(); });

  const token = linkedSessions.issue(WEB, FULL, 1, Date.now() + 180 * DAY);
  const other = linkedSessions.issue("web-other", FULL, 1, Date.now() + 180 * DAY);
  const cookie = `${linkedSessions.COOKIE_NAME}=${token}`;

  const statement = (trustSequence, capabilities) => ({ statementId: `cap-${trustSequence}`,
    operation: "DEVICE_CAPABILITIES_CHANGED", deviceId: WEB, accountId: "default", trustSequence,
    capabilities, issuedAt: Date.now(), rootSignature: `sig-${trustSequence}` });
  // The server refuses a repeated agent timestamp, so each request needs its own.
  let stamp = Date.now();
  const publish = async body => {
    const url = "/api/v1/agent/trust/statements";
    const raw = JSON.stringify({ statement: body });
    const ts = ++stamp;
    const canonical = `POST\n${url}\n${crypto.createHash("sha256").update(raw).digest("hex")}\nX-AGENT-TS:${ts}\n`;
    const signature = crypto.sign("sha256", Buffer.from(canonical), phone.privateKey).toString("base64");
    return app.inject({ method: "POST", url, payload: raw, headers: { "content-type": "application/json",
      "x-agent-auth": `${PHONE}:${signature}`, "x-agent-ts": String(ts) } });
  };
  let sends = 0;
  const send = () => app.inject({ method: "POST", url: "/api/v1/commands", headers: { cookie }, payload: {
    type: "SEND_SMS", idempotencyKey: `send-${++sends}`, targetAgentId: PHONE,
    payload: Buffer.from("opaque").toString("base64"),
    cryptoVersion: 1, encoding: "envelope.v1", schemaVersion: 1 } });
  const read = () => app.inject({ method: "GET", url: "/api/v1/sync", headers: { cookie } });

  assert.equal((await send()).statusCode, 202);

  const removal = statement(1, FULL.filter(cap => cap !== "SEND_MESSAGES"));
  assert.equal((await publish(removal)).json().applied, true);
  const refused = await send();
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal((await read()).statusCode, 200);
  assert.deepEqual(stored(other), FULL);

  assert.equal((await publish(statement(2, FULL))).json().applied, true);
  assert.equal((await send()).statusCode, 202);

  const replay = await publish(removal);
  assert.equal(replay.json().applied, false, replay.body);
  const stale = await publish({ ...removal, statementId: "forged" });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.deepEqual(stored(token), FULL);
  assert.equal((await send()).statusCode, 202);
});

function fresh() {
  configure(new Database(":memory:"));
}
const expiry = token => sharedDb().prepare("SELECT expires_at AS at FROM linked_sessions WHERE device_id = ?")
  .get(linkedSessions.resolve(token).deviceId).at;

test("a capability the device type forbids is never stored", () => {
  fresh();
  const ai = linkedSessions.issue("ai-1", ["READ_MESSAGES", "AI_SUGGEST"], 1, undefined, "AI_AGENT");
  const before = expiry(ai);
  linkedSessions.setDeviceCapabilities("ai-1", ["READ_MESSAGES", "SEND_MESSAGES", "AI_SUGGEST", "MADE_UP", 7]);
  assert.deepEqual(stored(ai), ["READ_MESSAGES", "AI_SUGGEST"]);
  assert.equal(expiry(ai), before);
});

test("empty, non-array and unknown device type all leave no capabilities", () => {
  fresh();
  for (const value of [[], undefined, "READ_MESSAGES"]) {
    const token = linkedSessions.issue(WEB, FULL);
    linkedSessions.setDeviceCapabilities(WEB, value);
    assert.deepEqual(stored(token), []);
  }
  const insert = (id, deviceType) => {
    const session = { deviceId: id, capabilities: FULL, trustSequence: 0, createdAt: Date.now(),
      expiresAt: Date.now() + DAY, ...(deviceType ? { deviceType } : {}) };
    sharedDb().prepare("INSERT INTO linked_sessions VALUES (?, ?, ?, ?, ?)").run(
      crypto.createHash("sha256").update(id).digest("hex"), id, session.expiresAt, Date.now(), JSON.stringify(session));
    linkedSessions.setDeviceCapabilities(id, ["READ_MESSAGES"]);
  };
  insert("no-type");
  insert("odd-type", "TOASTER");
  assert.deepEqual(stored("no-type"), ["READ_MESSAGES"]);
  assert.deepEqual(stored("odd-type"), []);
});

test("renewal keeps the reduced capability set", t => {
  fresh();
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  let clock = realNow();
  Date.now = () => clock;
  const token = linkedSessions.issue(WEB, FULL, 1, clock + 180 * DAY);
  linkedSessions.setDeviceCapabilities(WEB, ["READ_MESSAGES"]);
  const before = expiry(token);
  clock += 10 * DAY;
  assert.deepEqual(stored(token), ["READ_MESSAGES"]);
  assert.ok(expiry(token) > before);
  assert.deepEqual(stored(token), ["READ_MESSAGES"]);
});
