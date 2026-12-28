# ANDROID_TABLET Device Type Implementation Plan (GMweb)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** Let an Android tablet link to the phone like a browser does, with its own device type and a token instead of a cookie.

**Architecture:** The shared pairing contract gains a third device type. It has the browser's messaging rights and the AI agent's token transport. No new endpoint: the tablet uses the existing linked-device surface, and its wake-up signal is the existing contentless SSE stream.

**Tech Stack:** Node, Fastify, better-sqlite3, node:test.

**Spec:** ../messages/docs/superpowers/specs/2026-12-28-tablet-link-design.md (rules 1, 10, 11, 13)

## Global Constraints

- CLAUDE.md of this repo: bump `package.json` version, `npm run generate:openapi`, update docs/INTEGRATION.md, all in one commit. Enable the hook: `git config core.hooksPath scripts/hooks`. codebase-memory MCP is not available here; read files directly.
- Do NOT edit `src/linkedSessions.js`; another branch changes it now.
- Device type string is exactly `ANDROID_TABLET`. WEB_PWA and AI_AGENT behaviour does not change.
- Tokens are never logged, never in a URL.

## Review Focus

- A tablet session with a bad/expired token gets 401 `invalid_device_token` on every path, including /admin.
- A tablet must not reach agent/gateway routes (`/gateway/pull`, `/api/v1/agent/*`, claims) with its token.
- A tablet cannot create SUGGESTIONS_READY and a WEB_PWA session cannot be completed with a tablet certificate.
- Unlinking one tablet does not touch other devices.
- Unknown types stay rejected at session creation, certificate check, registration and command creation.

---

### Task 1: ANDROID_TABLET contract, policy, token and end-to-end tests

**Files:**
- Modify: `shared/pairing-protocol-v1.json`, `src/devicePolicy.js`, `src/pairingRoutes.js`, `src/linkedDeviceAuth.js` (comments, only if needed), `package.json` + lockfile (0.22.0; 0.21.0 is taken by a parallel PR), `docs/openapi.json`, `docs/INTEGRATION.md`, `docs/PAIRING-PROTOCOL-V1.md`
- Test: `test/pairingCapabilityContract.test.js`, new `test/androidTabletDevice.test.js` (model on `pairingAiDeviceCertificate.test.js` and `linkedDeviceTokenAuth.test.js`)

**Produces:** `devicePolicy.ANDROID_TABLET`; JSON policy: required READ_MESSAGES, SEND_MESSAGES, MARK_READ, RECEIVE_NOTIFICATIONS; optional CONTACTS_READ, READ_OTP, READ_BANK_SECURITY, READ_PASSWORD_RESET, READ_AUTH_CODES, READ_FINANCIAL_NOTIFICATIONS; forbidden MANAGE_DEVICES, AI_SUGGEST; history_grant FULL_HISTORY, FROM_NOW_ON. `POST /api/v1/pairing/complete` returns `token` and sets no cookie for ANDROID_TABLET.

- [ ] Write failing tests: tablet pairing end to end (session, approve, complete → token, no Set-Cookie); certificate with MANAGE_DEVICES or AI_SUGGEST or without SEND_MESSAGES rejected; type mismatch between session and certificate rejected; `ANDROID_TV` rejected; token opens sync, snapshot-v2, keyring, key-grants, telemetry, status, command-key, SSE, commands; SEND_SMS without envelope.v1 → 400, with it → 202 and visible only to its owner; SUGGESTIONS_READY → 403; token on `/admin/*`, `/gateway/*`, `/api/v1/agent/*` refused; `DELETE /api/v1/linked-session` revokes and next call is 401 `invalid_device_token`.
- [ ] Run them: `node --test test/androidTabletDevice.test.js` fails.
- [ ] Implement. In `deviceCommandViolation`, ANDROID_TABLET follows the messaging-device path (existing per-route capability checks) but its allowed command types are exactly those a browser may create today and never SUGGESTIONS_READY. In `/pairing/complete` choose token transport by a named predicate (`usesDeviceToken(deviceType)`), true for AI_AGENT and ANDROID_TABLET.
- [ ] Run the new tests, the pairing/linked-device tests, `npm run check`, then `npm test` once.
- [ ] Version, OpenAPI, docs (INTEGRATION.md: a short section "Linked Android tablet"), commit.
