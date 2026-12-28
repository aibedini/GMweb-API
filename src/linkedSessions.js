"use strict";
const crypto = require("node:crypto");
const { db } = require("./pairingDb");
const { assertDeviceRegistration, deviceTypePolicy, WEB_PWA, AI_AGENT } = require("./devicePolicy");
const COOKIE_NAME = "gmweb_linked_session";
// Fixed life of every session that is not backed by a phone certificate
// (recovery, dashboard bridge, AI_AGENT).
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A certificate-backed browser session slides: each use renews it, up to the
// certificate expiry.
const LINK_IDLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RENEW_AFTER_MS = 60 * 60 * 1000; // avoid a write on every request
// Android signs 180-day certificates; one day of margin for sessions that did
// not record the expiry (createdAt is slightly later than issuedAt).
const LEGACY_CERTIFICATE_TTL_MS = 179 * 24 * 60 * 60 * 1000;
const hashToken = token => crypto.createHash("sha256").update(String(token)).digest("hex");
function gc() {
  db().prepare("DELETE FROM linked_sessions WHERE expires_at <= ?").run(Date.now());
  db().prepare("DELETE FROM linked_session_presence WHERE token_hash NOT IN (SELECT token_hash FROM linked_sessions)").run();
}
/**
 * Register a linked-device session (the device registry).
 *
 * XR-GA-008 / LDV-002: `deviceType` is persisted so the command relay can
 * enforce the device profile later. AI_AGENT registration is rejected unless
 * the capability set is exactly READ_MESSAGES + AI_SUGGEST (fail-closed,
 * 403) — a send/mark-read/manage/sensitive capability can never be stored on
 * an AI device row. WEB_PWA semantics are unchanged.
 */
function issue(deviceId, capabilities, trustSequence = 0, certificateExpiresAt, deviceType = WEB_PWA) {
  gc();
  const registration = assertDeviceRegistration({ deviceType, capabilities });
  const createdAt = Date.now();
  const token = crypto.randomBytes(32).toString("hex");
  const renewable = certificateExpiresAt !== undefined && registration.deviceType !== AI_AGENT;
  const expiresAt = Math.min(createdAt + (renewable ? LINK_IDLE_TTL_MS : SESSION_TTL_MS),
    certificateExpiresAt ?? Infinity);
  const session = { deviceId, capabilities, trustSequence, deviceType: registration.deviceType, createdAt, expiresAt,
    ...(renewable ? { certificateExpiresAt } : {}) };
  db().prepare("INSERT INTO linked_sessions VALUES (?, ?, ?, ?, ?)")
    .run(hashToken(token), deviceId, expiresAt, createdAt, JSON.stringify(session));
  return token;
}
// Sessions linked before renewal existed did not store the certificate expiry.
// Only a phone certificate yields trustSequence > 0 (recovery sessions have 0),
// so those browsers can be renewed instead of having to link again. One that
// was issued for less than the full 7 days was capped by its certificate.
function legacyCertificateExpiry(session) {
  if ((session.deviceType || WEB_PWA) !== WEB_PWA || !(session.trustSequence > 0)) return undefined;
  if (session.expiresAt < session.createdAt + SESSION_TTL_MS) return session.expiresAt;
  return session.createdAt + LEGACY_CERTIFICATE_TTL_MS;
}
// Runs after gc(), so only a live row is ever extended. UPDATE only: a revoked
// session must never be re-inserted.
function renew(tokenHash, session) {
  const certificateExpiresAt = session.certificateExpiresAt ?? legacyCertificateExpiry(session);
  if (certificateExpiresAt === undefined) return session;
  const target = Math.min(Date.now() + LINK_IDLE_TTL_MS, certificateExpiresAt);
  const extend = target - session.expiresAt > RENEW_AFTER_MS;
  if (!extend && session.certificateExpiresAt !== undefined) return session;
  const renewed = { ...session, certificateExpiresAt, expiresAt: extend ? target : session.expiresAt };
  db().prepare("UPDATE linked_sessions SET expires_at = ?, payload = ? WHERE token_hash = ?")
    .run(renewed.expiresAt, JSON.stringify(renewed), tokenHash);
  return renewed;
}
function resolve(token) {
  if (!token) return null;
  gc();
  const h = hashToken(token);
  const row = db().prepare("SELECT payload, last_seen FROM linked_sessions WHERE token_hash = ?").get(h);
  if (!row) return null;
  if (Date.now() - row.last_seen > 45000)
    db().prepare("UPDATE linked_sessions SET last_seen = ? WHERE token_hash = ?").run(Date.now(), h);
  return renew(h, JSON.parse(row.payload));
}
function observe(token, ip, userAgent, dataRead = false) {
  if (!token || !resolve(token)) return;
  const now = Date.now();
  db().prepare(`INSERT INTO linked_session_presence (token_hash, ip, user_agent, last_data_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(token_hash) DO UPDATE SET
    ip = excluded.ip, user_agent = excluded.user_agent,
    last_data_at = COALESCE(excluded.last_data_at, linked_session_presence.last_data_at)`)
    .run(hashToken(token), String(ip || "").slice(0, 64), String(userAgent || "").slice(0, 256), dataRead ? now : null);
}
function presence() {
  gc();
  return db().prepare(`SELECT s.device_id AS deviceId, s.last_seen AS lastSeenAt,
    s.expires_at AS expiresAt, p.ip, p.user_agent AS userAgent,
    p.last_data_at AS lastDataAt FROM linked_sessions s
    LEFT JOIN linked_session_presence p ON p.token_hash = s.token_hash
    ORDER BY s.last_seen DESC`).all().map(row => ({ ...row,
      onlineNow: Date.now() - row.lastSeenAt < 90000 }));
}
// The phone changed what this device may do (DEVICE_CAPABILITIES_CHANGED). A
// session outlives that decision, so rewrite it: nothing the device type does
// not allow is stored, and a missing list means no capabilities.
function setDeviceCapabilities(deviceId, capabilities) {
  db().transaction(() => {
    gc();
    const update = db().prepare("UPDATE linked_sessions SET payload = ? WHERE token_hash = ?");
    for (const row of db().prepare("SELECT token_hash, payload FROM linked_sessions WHERE device_id = ?").all(deviceId)) {
      const session = JSON.parse(row.payload);
      const policy = deviceTypePolicy(session.deviceType || WEB_PWA);
      const allowed = policy ? [...policy.required_capabilities, ...policy.optional_capabilities] : [];
      session.capabilities = Array.isArray(capabilities) ? capabilities.filter(cap => allowed.includes(cap)) : [];
      update.run(JSON.stringify(session), row.token_hash);
    }
  }).immediate();
}
function revokeDevice(deviceId) {
  db().transaction(() => {
    db().prepare("DELETE FROM linked_session_presence WHERE token_hash IN (SELECT token_hash FROM linked_sessions WHERE device_id = ?)").run(deviceId);
    db().prepare("DELETE FROM linked_sessions WHERE device_id = ?").run(deviceId);
    db().prepare("DELETE FROM pairing_challenges WHERE device_id = ?").run(deviceId);
    db().prepare("DELETE FROM pairing_sessions WHERE json_extract(payload, '$.webDeviceId') = ?").run(deviceId);
  }).immediate();
}
function telemetry() {
  gc();
  return db().prepare(`SELECT device_id AS deviceId, max(last_seen) AS lastSeenAt,
    max(expires_at) AS sessionExpiresAt FROM linked_sessions GROUP BY device_id`).all()
    .map(row => ({ ...row, sessionActive: true, onlineNow: Date.now() - row.lastSeenAt < 90000 }));
}
module.exports = { COOKIE_NAME, SESSION_TTL_MS, LINK_IDLE_TTL_MS, issue, resolve, observe, presence, revokeDevice, setDeviceCapabilities, telemetry };
