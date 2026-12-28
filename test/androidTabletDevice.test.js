"use strict";

/**
 * ANDROID_TABLET: a linked device with a browser's messaging rights and the
 * AI device's token transport. Drives the real pairing routes, the real
 * linked-device authorization decision and the real control-plane routes
 * against an in-memory database (server.js cannot be required by a test).
 */

process.env.NODE_ENV = "test";

const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Fastify = require("fastify");
const Database = require("better-sqlite3");

const { configure } = require("../src/pairingDb");
const pairing = require("../src/pairingSessions");
const linkedSessions = require("../src/linkedSessions");
const { registerPairingRoutes } = require("../src/pairingRoutes");
const { registerControlPlaneRoutes } = require("../src/controlPlaneRoutes");
const { registerGatewayRoutes } = require("../src/gatewayRoutes");
const { AndroidOutbox } = require("../src/androidOutbox");
const { EventStore } = require("../src/eventStore");
const { TrustRegistry } = require("../src/trustRegistry");
const { CommandEngine } = require("../src/commandEngine");
const { authorizeLinkedSession } = require("../src/linkedDeviceAuth");
const { certificateFailureReport } = require("../src/pairingCertificate");
const { canonicalCertificate } = require("../shared/pairingProtocol.mjs");
const { linkedDeviceLabel } = require("../src/devicePolicy");
const { root, rootPublicKey } = require("./pairingFixture");

const TABLET = "ANDROID_TABLET";
const BASE_CAPS = Object.freeze(["READ_MESSAGES", "SEND_MESSAGES", "MARK_READ", "RECEIVE_NOTIFICATIONS"]);
const ACCOUNT = "account-tablet";
const COOKIE = linkedSessions.COOKIE_NAME;

const spki = (pair) => pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const tabletKeys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const primaryCommandKey = spki(crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }));

const agentAuthService = {
  listIdentities: () => [],
  getRole: () => "PRIMARY_TRUST_AGENT",
  getIdentity: () => ({ trust_root_public_key: rootPublicKey }),
  getPrimaryIdentity: () => ({ device_id: "primary-phone", encryption_public_key: primaryCommandKey }),
};

let db;
let app;
let eventStore;
let commandEngine;
let agent;

beforeEach(async () => {
  db = new Database(":memory:");
  configure(db);
  agent = null;
  pairing._reset();
  eventStore = new EventStore(db);
  commandEngine = new CommandEngine(db);
  app = Fastify({ logger: false });
  app.register(require("@fastify/rate-limit"), { global: false });
  await app.register(require("@fastify/cookie"));
  app.addHook("preHandler", (request, reply, done) => {
    // Stands in for pairingGate on the Android-signed approve call.
    if (request.url === "/api/v1/pairing/approve") {
      request.authenticatedAgentId = "primary-phone";
      return done();
    }
    if (request.url.startsWith("/api/v1/pairing/")) return done();
    // Authenticated by authorizeAgent inside the route.
    if (request.url === "/api/v1/agent/trust/statements" && agent) return done();
    const access = authorizeLinkedSession(request, reply);
    if (access === "denied") return;
    if (access === "allowed") return done();
    reply.code(401).send({ error: "unauthorized" });
  });
  registerPairingRoutes(app, {
    agentAuthService,
    config: { publicWebOrigin: "https://gmweb.example", publicApiOrigin: "https://api.example" },
  });
  registerControlPlaneRoutes(app, {
    trustRegistry: new TrustRegistry(db),
    commandEngine,
    eventStore,
    accountId: ACCOUNT,
    linkedSessions,
    agentAuthService,
    authorizeAgent: () => agent,
    checkRateLimit: () => ({ allowed: true, retryAfterSeconds: 1 }),
  });
  registerGatewayRoutes(app, {
    outbox: new AndroidOutbox(),
    checkDeviceKey: () => false,
    isPullModeActive: () => false,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  db.close();
});

async function createSession(deviceId, deviceType) {
  return app.inject({
    method: "POST",
    url: "/api/v1/pairing/session",
    payload: {
      webDeviceId: deviceId,
      webSigningPublicKey: spki(tabletKeys),
      webEncryptionPublicKey: "dGFibGV0LWVuYw==",
      ephemeralPublicKey: "ZXBoZW1lcmFs",
      nonce: "bm9uY2U=",
      ...(deviceType ? { deviceType } : {}),
    },
  });
}

function certificateFor(pairingSessionId, overrides = {}) {
  const s = pairing.getSession(pairingSessionId);
  const certificate = {
    protocol: s.protocol, accountId: "default", deviceId: s.webDeviceId, deviceType: s.deviceType,
    signingPublicKey: s.webSigningPublicKey, encryptionPublicKey: s.webEncryptionPublicKey,
    capabilities: [...BASE_CAPS], historyGrant: "FULL_HISTORY", trustSequence: 1,
    issuedAt: Date.now(), expiresAt: Date.now() + 86400000,
    pairingTranscriptHash: s.transcriptHash, pairingSessionId,
    apiOrigin: s.apiOrigin, webOrigin: s.webOrigin,
    ...overrides,
  };
  certificate.rootSignature = crypto
    .sign("sha256", Buffer.from(canonicalCertificate(certificate)), root.privateKey)
    .toString("base64");
  return certificate;
}

function approve(pairingSessionId, certificate) {
  const s = pairing.getSession(pairingSessionId);
  return app.inject({
    method: "POST",
    url: "/api/v1/pairing/approve",
    payload: {
      pairingSessionId,
      certificate: JSON.stringify(certificate),
      deviceId: s.webDeviceId,
      transcriptHash: s.transcriptHash,
      trustRootPublicKey: rootPublicKey,
    },
  });
}

/** session → approve → status → complete, all over HTTP. */
async function pair(deviceId, { deviceType = TABLET, capabilities = BASE_CAPS, lifetime } = {}) {
  pairing._reset();
  const created = (await createSession(deviceId, deviceType)).json();
  const { pairingSessionId, pollSecret } = created;
  const approved = await approve(pairingSessionId,
    certificateFor(pairingSessionId, { capabilities: [...capabilities],
      ...(lifetime ? { expiresAt: Date.now() + lifetime } : {}) }));
  assert.equal(approved.statusCode, 200, approved.body);
  const status = (await app.inject({
    method: "GET",
    url: `/api/v1/pairing/status?pairingSessionId=${pairingSessionId}&pollSecret=${pollSecret}`,
  })).json();
  assert.equal(status.state, "APPROVED");
  const challenge = (await app.inject({
    method: "GET", url: `/api/v1/pairing/challenge?pollSecret=${pollSecret}`,
  })).json();
  const signature = crypto.sign("sha256", pairing.challengeCanonical(
    deviceId, challenge.challenge, challenge.webOrigin, challenge.issuedAt, pairingSessionId, challenge.apiOrigin,
  ), { key: tabletKeys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64");
  return app.inject({
    method: "POST",
    url: "/api/v1/pairing/complete",
    payload: {
      pairingSessionId, pollSecret, deviceId,
      challenge: challenge.challenge, signature, certificate: challenge.certificate,
    },
  });
}

async function tabletToken(deviceId, options) {
  const res = await pair(deviceId, options);
  assert.equal(res.statusCode, 200, res.body);
  return res.json().token;
}

const device = (token) => ({ authorization: `Device ${token}` });

const envelope = {
  payload: Buffer.from("opaque-envelope-ciphertext").toString("base64"),
  encoding: "envelope.v1", schemaVersion: 1, cryptoVersion: 1,
};

function command(token, type, extra = envelope) {
  return app.inject({
    method: "POST", url: "/api/v1/commands", headers: device(token),
    payload: { type, idempotencyKey: crypto.randomUUID(), targetAgentId: "primary-phone", ...extra },
  });
}

describe("ANDROID_TABLET pairing", () => {
  test("complete returns the token in the body and sets no cookie", async () => {
    const res = await pair("tablet-1");
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.deviceType, TABLET);
    assert.match(body.token, /^[0-9a-f]{64}$/);
    assert.equal(res.headers["set-cookie"], undefined, "a tablet must not receive a cookie");
    const session = linkedSessions.resolve(body.token);
    assert.equal(session.deviceId, "tablet-1");
    assert.equal(session.deviceType, TABLET);
    assert.equal(JSON.stringify(db.prepare("SELECT * FROM linked_sessions").all()).includes(body.token), false);
  });

  test("optional sensitive grants and FROM_NOW_ON are accepted", async () => {
    const created = (await createSession("tablet-opt", TABLET)).json();
    const res = await approve(created.pairingSessionId, certificateFor(created.pairingSessionId, {
      capabilities: [...BASE_CAPS, "CONTACTS_READ", "READ_OTP", "READ_BANK_SECURITY",
        "READ_PASSWORD_RESET", "READ_AUTH_CODES", "READ_FINANCIAL_NOTIFICATIONS"],
      historyGrant: "FROM_NOW_ON",
    }));
    assert.equal(res.statusCode, 200, res.body);
  });

  test("certificates with MANAGE_DEVICES, AI_SUGGEST or without SEND_MESSAGES are rejected", async () => {
    const created = (await createSession("tablet-caps", TABLET)).json();
    for (const capabilities of [
      [...BASE_CAPS, "MANAGE_DEVICES"],
      [...BASE_CAPS, "AI_SUGGEST"],
      BASE_CAPS.filter((cap) => cap !== "SEND_MESSAGES"),
    ]) {
      const res = await approve(created.pairingSessionId,
        certificateFor(created.pairingSessionId, { capabilities }));
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(res.json().reason, "certificate_capability_invalid");
    }
  });

  test("session and certificate device types must match, in both directions", async () => {
    for (const [sessionType, certificateType] of [["WEB_PWA", TABLET], [TABLET, "WEB_PWA"]]) {
      pairing._reset();
      const created = (await createSession(`mismatch-${sessionType}`, sessionType)).json();
      const res = await approve(created.pairingSessionId,
        certificateFor(created.pairingSessionId, { deviceType: certificateType }));
      assert.equal(res.statusCode, 403, res.body);
      assert.equal(res.json().reason, "certificate_device_type_mismatch");
    }
  });

  test("unknown device types are rejected at session, certificate, registration and command creation", async () => {
    assert.equal((await createSession("tv", "ANDROID_TV")).statusCode, 400);
    assert.equal(db.prepare("SELECT count(*) n FROM pairing_sessions").get().n, 0);

    const created = (await createSession("tablet-tv", TABLET)).json();
    const session = pairing.getSession(created.pairingSessionId);
    const report = certificateFailureReport(
      certificateFor(created.pairingSessionId, { deviceType: "ANDROID_TV" }),
      { ...session, deviceType: "ANDROID_TV" });
    assert.equal(report.reason, "certificate_device_type_invalid");

    assert.throws(
      () => linkedSessions.issue("tv", [...BASE_CAPS], 1, Date.now() + 86400000, "ANDROID_TV"),
      (error) => error.code === "device_registration_rejected");

    assert.throws(
      () => commandEngine.createCommand({
        accountId: ACCOUNT, idempotencyKey: "tv", type: "SEND_SMS", ciphertext: Buffer.from("x"),
        sourceDeviceType: "ANDROID_TV", sourceCapabilities: [...BASE_CAPS],
      }),
      (error) => error.code === "command_type_not_allowed_for_device");
  });

  test("the registry never stores a tablet with a forbidden or missing capability", () => {
    for (const capabilities of [[...BASE_CAPS, "MANAGE_DEVICES"], [...BASE_CAPS, "AI_SUGGEST"], ["READ_MESSAGES"]]) {
      assert.throws(
        () => linkedSessions.issue("tablet-bad", capabilities, 1, Date.now() + 86400000, TABLET),
        (error) => error.code === "device_registration_rejected");
    }
  });
});

describe("ANDROID_TABLET token on the linked-device surface", () => {
  test("opens sync, snapshot-v2, keyring, key-grants, telemetry, status, command-key and commands", async () => {
    const token = await tabletToken("tablet-read");
    for (const url of [
      "/api/v1/sync?after=0", "/api/v1/linked-device/keyring", "/api/v1/linked-device/key-grants",
      "/api/v1/linked-device/telemetry", "/api/v1/linked-device/status",
      "/api/v1/linked-device/command-key", "/api/v1/commands",
    ]) {
      const res = await app.inject({ method: "GET", url, headers: device(token) });
      assert.equal(res.statusCode, 200, `${url}: ${res.body}`);
    }
    const started = await app.inject({
      method: "POST", url: "/api/v1/web/snapshot-v2", headers: device(token), payload: {},
    });
    assert.equal(started.statusCode, 200, started.body);
    const page = await app.inject({
      method: "GET", url: `/api/v1/web/snapshot-v2?token=${started.json().token}`, headers: device(token),
    });
    assert.equal(page.statusCode, 200, page.body);
  });

  test("passes the linked-device gate for the SSE wake-up stream", async () => {
    // The stream itself lives in server.js; its authorization is this decision.
    const token = await tabletToken("tablet-sse");
    const request = { url: "/api/v1/sse", method: "GET", headers: device(token), cookies: {}, ip: "127.0.0.1" };
    assert.equal(authorizeLinkedSession(request, {}), "allowed");
    assert.equal(request.linkedDevice.deviceId, "tablet-sse");
    assert.equal(request.linkedDeviceToken, token);
  });

  test("SEND_SMS needs envelope.v1 and is visible only to its owner", async () => {
    const owner = await tabletToken("tablet-owner");
    const other = await tabletToken("tablet-other");

    const plain = await command(owner, "SEND_SMS", { payload: envelope.payload });
    assert.equal(plain.statusCode, 400, plain.body);
    assert.equal(plain.json().error, "encrypted_command_required");

    const sent = await command(owner, "SEND_SMS");
    assert.equal(sent.statusCode, 202, sent.body);
    const url = `/api/v1/commands/${sent.json().commandId}`;
    const own = await app.inject({ method: "GET", url, headers: device(owner) });
    assert.equal(own.statusCode, 200, own.body);
    assert.equal(own.json().sourceClientId, "tablet-owner");
    const foreign = await app.inject({ method: "GET", url, headers: device(other) });
    assert.equal(foreign.statusCode, 404, foreign.body);
  });

  test("may create the browser's other command types", async () => {
    const token = await tabletToken("tablet-commands");
    for (const type of ["MARK_THREAD_READ", "REFRESH_DEVICE_TELEMETRY", "FETCH_THREAD_HISTORY"]) {
      const res = await command(token, type);
      assert.equal(res.statusCode, 202, `${type}: ${res.body}`);
    }
  });

  test("SUGGESTIONS_READY, legacy and unknown command types are 403 and persist nothing", async () => {
    const token = await tabletToken("tablet-refused");
    for (const type of ["SUGGESTIONS_READY", "SEND_MESSAGES", "MADE_UP_TYPE"]) {
      const res = await command(token, type);
      assert.equal(res.statusCode, 403, `${type}: ${res.body}`);
      assert.equal(res.json().error, "command_type_not_allowed_for_device");
      assert.throws(
        () => commandEngine.createCommand({
          accountId: ACCOUNT, idempotencyKey: type, type, ciphertext: Buffer.from("x"),
          sourceDeviceType: TABLET, sourceCapabilities: [...BASE_CAPS],
        }),
        (error) => error.code === "command_type_not_allowed_for_device");
    }
    assert.deepEqual(commandEngine.counts(ACCOUNT), {});
  });

  test("never reaches admin, gateway or agent routes, including command claims", async () => {
    const token = await tabletToken("tablet-fenced");
    for (const [method, url, status] of [
      ["GET", "/admin/device-telemetry", 401],
      ["GET", "/admin/sms-capabilities", 401],
      ["GET", "/gateway/pull", 401],
      ["GET", "/gateway/ping", 401],
      ["GET", "/api/v1/admin/sync-stats", 403],
      ["GET", "/api/v1/agent/replication-capabilities", 403],
      ["GET", "/api/v1/agent/linked-devices", 403],
      ["POST", "/api/v1/agent/commands/claim", 403],
      ["POST", "/api/v1/agent/commands/claim-v2", 403],
    ]) {
      const res = await app.inject({ method, url, headers: device(token), ...(method === "POST" ? { payload: {} } : {}) });
      assert.equal(res.statusCode, status, `${method} ${url}: ${res.body}`);
      assert.equal(res.json().error, status === 401 ? "unauthorized" : "capability_denied", url);
    }
  });

  test("a bad or expired token is 401 invalid_device_token on every path", async () => {
    const expired = linkedSessions.issue("tablet-expired", [...BASE_CAPS], 1, Date.now() - 1000, TABLET);
    for (const token of [expired, crypto.randomBytes(32).toString("hex"), ""]) {
      for (const [method, url] of [
        ["GET", "/api/v1/sync"],
        ["GET", "/api/v1/linked-device/keyring"],
        ["POST", "/api/v1/commands"],
        ["DELETE", "/api/v1/linked-session"],
        ["GET", "/api/v1/agent/linked-devices"],
        ["GET", "/admin/device-telemetry"],
        ["GET", "/gateway/pull"],
      ]) {
        // A schema-valid body: validation runs before the auth preHandler.
        const res = await app.inject({ method, url, headers: device(token),
          ...(method === "POST" ? { payload: { type: "SEND_SMS", ...envelope } } : {}) });
        assert.equal(res.statusCode, 401, `${method} ${url}: ${res.body}`);
        assert.equal(res.json().error, "invalid_device_token", `${method} ${url}`);
      }
    }
  });

  test("unlinking one tablet revokes only that tablet", async () => {
    const leaving = await tabletToken("tablet-leaving");
    const staying = await tabletToken("tablet-staying");
    const browser = await pair("web-staying", { deviceType: "WEB_PWA" });
    const cookie = browser.cookies.find((c) => c.name === COOKIE).value;

    const unlinked = await app.inject({ method: "DELETE", url: "/api/v1/linked-session", headers: device(leaving) });
    assert.equal(unlinked.statusCode, 200, unlinked.body);

    const after = await app.inject({ method: "GET", url: "/api/v1/sync", headers: device(leaving) });
    assert.equal(after.statusCode, 401);
    assert.equal(after.json().error, "invalid_device_token");
    for (const headers of [device(staying), { cookie: `${COOKIE}=${cookie}` }]) {
      const res = await app.inject({ method: "GET", url: "/api/v1/sync", headers });
      assert.equal(res.statusCode, 200, res.body);
    }
  });
});

// Same fake clock as test/linkedSessionRenewal.test.js.
describe("ANDROID_TABLET session lifetime and capability changes", () => {
  const DAY = 86400000;
  const realNow = Date.now;
  let clock;

  beforeEach(() => {
    clock = realNow();
    Date.now = () => clock;
  });
  afterEach(() => { Date.now = realNow; });

  const advance = (days) => { clock += days * DAY; };
  const use = (token) => app.inject({ method: "GET", url: "/api/v1/linked-device/status", headers: device(token) });
  async function assertUnlinked(token) {
    const res = await use(token);
    assert.equal(res.statusCode, 401, res.body);
    assert.equal(res.json().error, "invalid_device_token");
  }

  test("a tablet used now and then stays linked past 7 and 30 days", async () => {
    const token = await tabletToken("tablet-renew", { lifetime: 180 * DAY });
    for (let day = 6; day <= 90; day += 6) {
      advance(6);
      const res = await use(token);
      assert.equal(res.statusCode, 200, `day ${day}: ${res.body}`);
    }
  });

  test("a tablet idle for 30 days is unlinked", async () => {
    const token = await tabletToken("tablet-idle", { lifetime: 180 * DAY });
    advance(29);
    assert.equal((await use(token)).statusCode, 200);
    advance(30);
    await assertUnlinked(token);
  });

  test("daily use never outlives the certificate", async () => {
    const start = clock;
    const token = await tabletToken("tablet-cert", { lifetime: 50 * DAY });
    for (let day = 1; day < 50; day++) {
      advance(1);
      const res = await use(token);
      assert.equal(res.statusCode, 200, `day ${day}: ${res.body}`);
      assert.ok(linkedSessions.resolve(token).expiresAt <= start + 50 * DAY);
    }
    advance(1);
    await assertUnlinked(token);
  });

  test("a capability change adds and removes optional grants, never MANAGE_DEVICES or AI_SUGGEST", async () => {
    const token = await tabletToken("tablet-change", { lifetime: 180 * DAY });
    agent = { deviceId: "primary-phone", role: "PRIMARY_TRUST_AGENT" };
    const change = async (trustSequence, capabilities) => {
      const res = await app.inject({
        method: "POST", url: "/api/v1/agent/trust/statements",
        payload: { statement: { statementId: `cap-${trustSequence}`, operation: "DEVICE_CAPABILITIES_CHANGED",
          deviceId: "tablet-change", accountId: ACCOUNT, trustSequence, capabilities,
          issuedAt: Date.now(), rootSignature: `sig-${trustSequence}` } },
      });
      assert.equal(res.json().applied, true, res.body);
    };
    const contacts = () => app.inject({ method: "GET", url: "/api/v1/linked-device/contacts/events",
      headers: device(token) });
    const granted = () => linkedSessions.resolve(token).capabilities;

    assert.equal((await contacts()).statusCode, 403);
    await change(1, [...BASE_CAPS, "CONTACTS_READ", "MANAGE_DEVICES", "AI_SUGGEST"]);
    assert.deepEqual(granted(), [...BASE_CAPS, "CONTACTS_READ"]);
    assert.notEqual((await contacts()).statusCode, 403);
    assert.equal((await command(token, "SUGGESTIONS_READY")).statusCode, 403);

    await change(2, [...BASE_CAPS]);
    assert.deepEqual(granted(), [...BASE_CAPS]);
    assert.equal((await contacts()).statusCode, 403);
  });

  test("linked-session never sets a cookie for a tablet token", async () => {
    const token = await tabletToken("tablet-no-cookie", { lifetime: 180 * DAY });
    const res = await app.inject({ method: "GET", url: "/api/v1/linked-session", cookies: { [COOKIE]: token } });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.headers["set-cookie"], undefined);
  });
});

test("the activity log names each linked device type", () => {
  assert.equal(linkedDeviceLabel(TABLET), "Linked tablet");
  assert.equal(linkedDeviceLabel("AI_AGENT"), "Linked AI device");
  assert.equal(linkedDeviceLabel("WEB_PWA"), "Linked PWA");
  assert.equal(linkedDeviceLabel(undefined), "Linked PWA");
});
