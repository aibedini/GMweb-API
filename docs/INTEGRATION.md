### GMweb 0.22.0: linked Android tablet

A tablet links to the phone the way a browser does, as device type
`ANDROID_TABLET`, and authenticates like a native device.

1. `POST /api/v1/pairing/session` with `deviceType: "ANDROID_TABLET"`. Show the
   QR or pairing code and poll `GET /api/v1/pairing/status`, as a browser does.
   The server still needs the `https` web origin and API origin in the
   transcript (both server-derived).
2. The phone signs a certificate with `deviceType: "ANDROID_TABLET"`.
   Required: `READ_MESSAGES`, `SEND_MESSAGES`, `MARK_READ`,
   `RECEIVE_NOTIFICATIONS`. Optional: `CONTACTS_READ`, `READ_OTP`,
   `READ_BANK_SECURITY`, `READ_PASSWORD_RESET`, `READ_AUTH_CODES`,
   `READ_FINANCIAL_NOTIFICATIONS`. Forbidden: `MANAGE_DEVICES`, `AI_SUGGEST`.
   History grant: `FULL_HISTORY` or `FROM_NOW_ON`.
3. `POST /api/v1/pairing/complete` returns `token` and sets no cookie. Keep it
   in the Android Keystore; never log it or put it in a URL. Send it as
   `Authorization: Device <token>`.

The token opens the same surface as a browser's linked session: `sync`,
`sync/ack`, the `/api/v1/web/*` reads, `keyring`, `key-grants`, `telemetry`,
`status`, `command-key` and commands. The wake-up signal is the existing
`GET /api/v1/sse` stream; it carries no message content.

A tablet may create only `SEND_SMS`, `MARK_THREAD_READ`,
`REFRESH_DEVICE_TELEMETRY` and `FETCH_THREAD_HISTORY`, each as an `envelope.v1`
encrypted payload (`400 encrypted_command_required` otherwise). Any other type,
including `SUGGESTIONS_READY`, is `403 command_type_not_allowed_for_device`.
A tablet sees only the commands it created.

The token lives as a linked browser's session does (0.21.0): every use renews
it, and it ends only after 30 days unused, on revocation or unlink, or at the
certificate expiry (at most 180 days). The token string does not change. An
applied `DEVICE_CAPABILITIES_CHANGED` statement takes effect on it at once and
can never add `MANAGE_DEVICES` or `AI_SUGGEST`.

`DELETE /api/v1/linked-session` unlinks this tablet only. From then on, and after
expiry or a revocation by the phone, calls return
`401 {"error":"invalid_device_token"}`: wipe the phone database, keys and token.
To check the link, call `GET /api/v1/sync` or
`GET /api/v1/linked-device/status` and treat only that `401` as unlinked; a
network error or a 5xx is not an unlink. Do not use
`GET /api/v1/linked-session` as a link check: it reads only the browser cookie,
so with a `Device` token, valid or not, it answers `200` with
`authenticated: false`. `/admin/*`, `/gateway/*` and
`/api/v1/agent/*` are never open to this token.

### GMweb 0.21.0: linked browsers stay linked while used

A browser linked by the phone (`WEB_PWA` with a phone-signed certificate) is no
longer dropped seven days after linking. Every use renews it; it ends only after
30 days unused, on revocation or unlink, or at the certificate expiry (at most
180 days). Browsers linked before this release are renewed too, if their session
has not already expired. `GET /api/v1/linked-session` re-sets the cookie for such
sessions and answers with `Cache-Control: no-store`. Treat a browser as unlinked
only when that endpoint returns `200` with `authenticated: false`; retry on
network errors and non-`200` responses. PWA access token, dashboard-bridge and
`AI_AGENT` sessions keep the fixed 7-day life. An applied
`DEVICE_CAPABILITIES_CHANGED` trust statement now takes effect on the device's
live sessions at once (limited to what its device type allows).

### GMweb 0.20.7: device-token transport for linked AI devices (`xr-ga-008-device-token`)

`POST /api/v1/pairing/complete` now returns the linked-session credential to a
native `AI_AGENT` in the JSON body. When the approved certificate's
`deviceType` is `AI_AGENT`, the response contains `token` (the same random
session credential whose SHA-256 hash GMweb stores in the device registry) and
**no** `gmweb_linked_session` cookie is set. `WEB_PWA` is unchanged: the
response contains no `token` and the browser keeps the `HttpOnly; Secure;
SameSite=Strict` cookie. A browser completion can never be turned into a token
response, and a certificate can never be registered with an `AI_AGENT` device
type unless its capability set is exactly `READ_MESSAGES` + `AI_SUGGEST`.

The token is a bearer-style secret for the linked-device protocol. GMweb only
stores its hash, never logs it, and does not persist it client-side. Delivery
relies on the existing TLS-only deployment; consumers must keep the token in the
device OS keystore and never put it in a URL, log line or crash report.

AI devices authenticate linked-device calls with
`Authorization: Device <token>` (the `Device` scheme is case-insensitive). The
token is accepted for the same `/api/v1/` surface as the linked-session cookie,
with the same capability whitelist and the same server-side device binding:
`GET /api/v1/sync?after=&limit=`, `GET /api/v1/linked-device/key-grants`,
`GET /api/v1/linked-device/keyring`, `GET /api/v1/linked-device/sessions`,
`GET /api/v1/linked-device/sync-diagnostics`, `GET /api/v1/linked-device/status`,
`GET /api/v1/linked-device/telemetry`, `GET /api/v1/sse`, the `/api/v1/web/*`
linked-browser reads, and `POST /api/v1/sync/ack`. `READ_MESSAGES` is required
for all of them; `AI_SUGGEST` additionally allows
`GET /api/v1/linked-device/command-key` and `POST /api/v1/commands`
(`SUGGESTIONS_READY` only, enforced by the command engine).

Failure semantics are deliberately distinct:

| Condition | Response |
| --- | --- |
| no cookie and no `Device` header on a linked-only path | normal auth ladder (`401` without a master Bearer token) |
| missing, malformed, expired or revoked `Device` token | `401 {"error":"invalid_device_token"}` |
| valid token, path outside the whitelist | `403 {"error":"capability_denied"}` |
| valid token, non-`/api/v1/` path (e.g. `/admin/...`, `/gateway/...`) | `401 {"error":"unauthorized"}` |

A `Device` header is never allowed to fall through to dashboard, master-token,
project-API-key, gateway-key or agent-signature authentication. A valid cookie
always takes precedence over a `Device` header, so browser behaviour is
unchanged; an out-of-scope linked path still fails closed with
`403 capability_denied`.

`POST /api/v1/sync/ack` accepts the adapter acknowledgement shape
`{"device_id"?: string, "sync_event_ids": string[]}` (at most 1000 ids). The
authenticated session, not the body or a query parameter, selects the device: a
`device_id` that names another device returns `403 device_mismatch`. The
response is `{"ok":true,"accepted":N,"durable":false}` — GMweb's durable
catch-up cursor remains sequence-based (`GET /api/v1/sync?after=`) and this
advisory acknowledgement never deletes events, advances a cursor or compacts the
store. The existing browser `POST /api/v1/web/sync/ack` contract is unchanged.

### GMweb 0.20.4: linked AI device (`xr-ga-008-ai-device`)

XR-GA-008 / LDV-002+003 adds a second linked-device kind, `AI_AGENT`. A pairing
session may carry `deviceType: "AI_AGENT"` (optional body field on
`POST /api/v1/pairing/session`; it is echoed in the QR/metadata and is NOT part
of the canonical transcript or certificate bytes). The Android-signed
certificate for that session must be exactly
`capabilities: ["READ_MESSAGES","AI_SUGGEST"]` with
`historyGrant: "FROM_NOW_ON"`. Any other capability (including `SEND_MESSAGES`,
`MARK_READ`, `MANAGE_DEVICES` or a sensitive category), `FULL_HISTORY`, an
unknown device type, or a device type that does not match the pairing session is
rejected with `403 invalid_certificate` and a stable `reason`
(`certificate_capability_invalid`, `certificate_history_grant_invalid`,
`certificate_device_type_invalid`, `certificate_device_type_mismatch`).

Linked sessions persist and report their `deviceType`
(`GET /api/v1/linked-session`). The device registry refuses to store an
`AI_AGENT` session unless its capability set is exactly those two
(`403 device_registration_rejected`). Command creation refuses every command
type outside the AI allowlist for an `AI_AGENT` source (`SEND_SMS`, legacy
`SEND_MESSAGES`, `MARK_THREAD_READ`, …) with
`403 command_type_not_allowed_for_device`, at both the HTTP route and the
durable command engine. `SUGGESTIONS_READY` is accepted only from an
`AI_AGENT` session that holds `AI_SUGGEST`, and only as an `envelope.v1`
encrypted payload (`400 encrypted_command_required` otherwise); GMweb never
parses it. The Primary command key stays readable to AI devices so they can
encrypt that command. `WEB_PWA` pairing, certificate, registry and command
behaviour is unchanged.

## GMweb 0.18.0 / Messages 3.3.0: fail-closed encrypted replication

### GMweb 0.19.30: linked inbox actions (`linked-inbox-actions-v1`)

`DELETE /api/v1/linked-session` requires the linked browser cookie and removes all server sessions and pending pairing challenges for that browser identity. The response clears the cookie. The PWA then clears its replica, pending commands and local identity keys. Other browsers remain linked; Android Primary remains the authority for revoking another device's trust. A new approval is required to link this cleared browser again.

Browsers with either `MARK_READ` or `SEND_MESSAGES` can retrieve the Primary command key. Opening a ready, visible unread thread submits encrypted `MARK_THREAD_READ`; its source browser is recorded in the durable command row. After durable acceptance the browser clears its own viewed badge, while phone confirmation stays pending until executor completion. Newer message sequences are not hidden by an older completion. Operator activity records include content-free `read_requested`, `read_status` and `read_completed` references with command ID, reader device ID and target agent ID. No message text or recipient is logged in these read details.

Inbox contacts reconstruct in the background without requiring a Contacts-tab visit. National and international Iranian phone formats match the same contact. The composer requires current SIM telemetry and a selected active subscription; older Android telemetry or missing Phone permission needs correction on the Primary phone. GMweb never substitutes an unknown SIM or infers physical SMS success. Linked telemetry now selects the currently enrolled Primary identity rather than a former Primary's latest snapshot.

GMweb 0.19.14 rate-limits signed-agent replication capabilities (60/min/IP),
V2 command claims (60/min/IP), and V2 command status (120/min/IP) before
authorization. Exhausted requests return `429 agent_rate_limit` with
`Retry-After` seconds. Disabled V2 lease routes still return
`409 lease_protocol_unavailable`; this change does not activate leases.

The `/web` inbox bootstraps revision-aware encrypted conversation/message state instead of replaying the complete event log. Android publishes newest-first bounded history with realtime priority. Full history continues to use one browser-bound v3 History Master Key.

Phone onboarding now uses dashboard `POST /admin/primary-setup` and one-use
`POST /api/v1/primary-enrollment`, with operational-key and trust-root proofs.
Ordinary browser QRs cannot enroll phones. Registering `/agent/identity`
creates a legacy role; existing identities require a signed refresh and cannot
replace their keys through the shared device key.

All pairing participants must use `GMweb-Pairing-v1`, the fixed UTF-8 protocol
in [PAIRING-PROTOCOL-V1.md](PAIRING-PROTOCOL-V1.md). Both `apiOrigin` and
`webOrigin` are bound into transcripts, certificates and challenges. Configure
`PUBLIC_API_ORIGIN` and `PUBLIC_WEB_ORIGIN` explicitly in production.
Pairing and linked sessions persist in control-plane SQLite. The server now
verifies Android certificates before accepting approval. Deploy API, PWA,
dashboard and APK together; old JSON-signed clients must upgrade and pair again.
A physical-device [release gate](PAIRING-E2E.md) is required before deployment.

Android can verify its authoritative Primary role with the signed
`GET /api/v1/agent/status` endpoint. Normal browser pairing also displays a
short-lived 10-character code; a Primary Android agent resolves it through
`GET /api/v1/agent/pairing-code/:code` and then follows the same confirmation,
biometric, certificate, proof-of-possession and linked-session flow as QR.
The dashboard exposes the existing one-use Primary setup claim as both QR and
copyable text.

Dashboard operators can create a 15-minute `gmwd_...` token through
`POST /admin/connection-diagnostics`. Android submits it only to the signed
`POST /api/v1/agent/diagnostics` endpoint. GMweb stores only its SHA-256 hash;
the token cannot authorize messaging, browser pairing, Primary enrollment, or
any other route. Responses contain role/fingerprint comparisons and aggregate
health counts, never public-key material, message data, credentials, or QR data.

### Companion payload and history limitations

Pairing protocol v1 is an authentication protocol, not message E2EE.
Existing `cryptoVersion=0` events contain Base64-wrapped plaintext JSON and
remain readable for compatibility. The PWA labels them `Legacy/plaintext-envelope`.
An unsupported encrypted version is locked, never reported as successfully
decrypted. Malformed legacy payloads fail closed and stay visible in Debug.

New eligible Android events use the [CKE/DEK v1 format](MESSAGE-CRYPTO-V1.md).
Historical provider/Room rows enter the same firewall and transactional encrypted
outbox. Full-history devices receive re-wrapped historical CKEs; from-now-on
devices receive only epochs whose message-time partition starts at their approval.
Old v0 events cannot be protected retroactively by withholding epoch keys.
Crypto Review and the physical release gate still apply before production rollout.

The PWA reads recent raw events using a descending sequence cursor and reads a
selected thread through its aggregate index. Its Inbox projects canonical message
events, applies status/read/delete changes, and leaves unrelated activity in Debug.
The conversation list selects message-bearing threads with a type/sequence index,
so KEY_GRANT and status traffic cannot displace them from the recent window.
Opening a selected thread reads its complete local event history through its index.
Exact event redelivery now returns the original ACK sequence; it never creates
another event or another SSE invalidation. Conflicting bytes under an existing
event ID are not acknowledged as identical.

# GMweb — Integration Guide (for a consuming project)

This document is the stable hand-off for **another project** that wants to send and
read messages through this GMweb server. Hand this file plus
[`openapi.json`](./openapi.json) to the other project (or its AI agent) and it has
everything needed to integrate — without reading any of GMweb's internal source.

- **Machine-readable contract:** [`openapi.json`](./openapi.json) — full request/response
  schemas, generated from the live code so it always matches reality.
- **Human + agent guide:** this file — auth, the endpoints that matter, and the
  **sync mechanism** so the consumer stays up to date when GMweb is updated.

---

## 1. Connecting

| | |
|---|---|
| **Base URL** | `https://YOUR_HOST` (set to your deployed host; locally it is `http://127.0.0.1:3030`) |
| **Auth** | `Authorization: Bearer <token>` on every request except `GET /health` |
| **Token type** | Use a **Project API key** (`gmw_...`), *not* the master token |

### Getting a Project API key
A project key can call messaging + conversation endpoints but **cannot** touch admin
routes (`/admin/*`, `/browser/*`, `/session/*`) — those return 401. This is the safe
credential to give the consuming project.

Project keys are capability-scoped. Existing keys are migrated to the documented
legacy messaging, conversation, and event scopes. Access to the command engine is
never granted implicitly; it requires `commands.create` and/or `commands.read`.

Create one from the GMweb dashboard, or with the master token:

```bash
curl -X POST https://YOUR_HOST/admin/api-keys \
  -H "Authorization: Bearer <MASTER_API_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{
        "name": "project-two",
        "allowedIps": ["<PROJECT_TWO_SERVER_IP>"],
        "scopes": ["sms.send", "sms.status", "sms.cancel", "sms.capacity"],
        "rateLimit": { "minute": 30, "hour": 1000 }
      }'
```

The full `gmw_...` token is returned **only once** in that response — store it in the
consuming project's secrets (env var), never in code.

> Because the consumer connects over the internet, set `allowedIps` to its server IP
> and serve GMweb over **HTTPS** (terminate TLS at a reverse proxy). Repeated bad-auth
> attempts from an IP are auto-blocked for 30 minutes.

---

## 2. The endpoints that matter to a consumer

Full schemas are in [`openapi.json`](./openapi.json). The relevant subset:

| Method & path | Purpose |
|---|---|
| `GET /health` | Public. Returns `{ ok, service, version, serverTime, uptimeSeconds }`. Process reachability only; used for **sync detection** (see §4). |
| `GET /ready` | `200` when the active delivery transport is usable; `503` otherwise. Check before sending. |
| `POST /send` | Queue a message. Returns `202 { requestId, jobId }`. Pass `"wait": true` to block for the result. |
| `GET /send/capacity` | Pending counts for all four lanes and remaining announcement capacity. |
| `GET /send/status/:requestId` | Poll a send request: `queued` / `active` / `sent` / `failed` / `cancelled`. `jobId` is also accepted. |
| `POST /send/cancel/:requestId` | Cancel a queued send before it starts. Project keys can cancel only their own sends. |
| `GET /conversations?limit=20` | List recent conversations (title, snippet, unread, stable `href`). |
| `POST /conversations/open` | Open a conversation by `href` / `id` / `title` / `index`. |
| `GET /messages/active?limit=50` | Read messages from the currently open conversation. |
| `POST /conversations/messages` | Open a conversation **and** return its messages in one call. |
| `GET /events` | SSE stream. A project key receives only its own sends' events (`send_queued` / `send_processing` / `send_completed` / `send_failed` / `send_cancelled`). The master token and dashboard sessions receive the full stream, including `conversation_changed` and browser recovery events. |

Queue operations distinguish a durable operator **manual pause** from a temporary startup pause and the send-power kill switch. A restart resumes delivery only when power is on and the operator has not manually paused the queue. `GET /admin/queue` reports `paused`, `manualPause`, `powerOn`, the active transport, and Android pull/outbox liveness to diagnose queued sends.

For an operational incident, `POST /admin/queue/emergency-stop` powers delivery off, persists the manual pause, and cancels the complete pending queue. It cannot recall a message already submitted to a phone.

> **Send power (kill switch):** an operator can power off sending from the GMweb
> dashboard (Controls → **Power Off**). While powered off, `POST /send` returns
> `503 { "error": "powered_off" }` and **no message is sent under any
> circumstances** — queued messages are held, not dropped. Sending resumes only
> after **Power On** is pressed. Consumers should treat `503 powered_off` as
> "retry later", never as a code or credential error.

If `WEBHOOK_URL` is configured, browser recovery events are delivered to that
receiver as well as the live SSE stream. `browser_recovering` includes the
recovery `action` and `outcome`; `browser_hard_restart` means the Chrome and API
service restart has been scheduled. Consumers should log these events but must
not resubmit the SMS: the original BullMQ job remains responsible for retrying.

### Send a message
```bash
curl -X POST https://YOUR_HOST/send \
  -H "Authorization: Bearer gmw_..." \
  -H "Content-Type: application/json" \
  -d '{ "to": "+989121234567", "text": "Hello" }'
# -> 202 { "ok": true, "requestId": "send_123", "statusUrl": "/send/status/send_123", "jobId": "...", "status": "queued" }
```
Phone numbers must include the country code. Sends are async by default; either poll
`GET /send/status/:requestId` or listen on `GET /events`. A successful status
includes `requestedTo`, `sentTo`, `recipientEvidence`, and `conversationUrl`.
Treat `sentTo` as the recipient that GMweb verified in the Google Messages UI
before pressing Enter; `requestedTo` is the original API input. New sends fail
closed with `recipient_unverified` rather than sending when this proof cannot be
established. `jobId` is still
accepted for backwards compatibility, but consumers should store `requestId`
because it remains stable even if the internal queue job changes. For simple
callers, add `"wait": true` to get `200 { status: "completed" }` directly
(up to 90s).

After Enter is pressed, GMweb never submits that message a second time. It first
checks for the outgoing bubble, then performs delayed DOM-only verification
checks. Poll responses expose `submittedOnce`, `submittedAt`,
`verificationStatus`, and `verificationAttempts`. A message confirmed during a
later check is still `status: "sent"` with
`verificationStatus: "confirmed_after_recheck"`. If every check is exhausted,
the terminal status is `unverified`, the stage is
`unverified_manual_review`, and consumers must not resend automatically because
the phone may already have sent it.

### Priority lanes and announcement feeder

`POST /send` accepts four canonical lanes: `critical` (level 1: purchase and
renewal), `expired` (3: time/volume exhausted), `expiring` (6: nearing expiry,
also the default), and `announcement` (10: bulk/lowest). Lower levels run first,
FIFO is preserved within every lane, and the currently active browser send is
never interrupted. Legacy `high` maps to `critical`; legacy `normal` maps to
`expiring`.

Announcements have a pending cap controlled by `ANNOUNCEMENT_PENDING_LIMIT`
(default 200). The consumer must retain the full campaign in its own database,
call `GET /send/capacity`, and enqueue no more than
`announcement.available`. A race at the limit returns
`429 announcement_queue_full` plus `Retry-After: 60`. See
[`EVE_SEND_PRIORITY.md`](./EVE_SEND_PRIORITY.md) for the complete Eve feeder,
idempotency, status-machine, and migration contract.

### Cancel before send starts

```bash
curl -X POST https://YOUR_HOST/send/cancel/send_123 \
  -H "Authorization: Bearer gmw_..."
# -> 200 { "ok": true, "requestId": "send_123", "status": "cancelled", "terminal": true }
```

Cancel only works before the worker starts sending the message. If the send is
already active or already terminal, GMweb returns `409 { "error": "not_cancellable" }`.
Project API keys can cancel only send requests created by that same key.

---

## 2c. Stale notification invalidation (the renewal race)

A depletion reminder ("your volume ended") is only true at the moment it is
computed. If the customer renews while that reminder is sitting in the queue — or
already on the phone — sending it is a false statement and a support ticket.

Cancelling one job is not enough: BullMQ cannot remove a job it already marked
**active**, and nothing in the queue can recall a task the phone has already
pulled. GMweb therefore makes invalidation **semantic and durable** rather than a
queue operation.

### Step 1 — tag every notification on the way in

Add an optional `meta` object to `POST /send`. Without it the request behaves
exactly as before (this is the backward-compatibility contract).

```json
{
  "to": "+989121234567",
  "text": "Your volume has ended",
  "priority": "expired",
  "meta": {
    "source": "eve",
    "serviceKey": "eve:<serverId>:<clientUuid>",
    "notificationKind": "volume_ended",
    "generation": 17,
    "correlationId": "<uuid>",
    "requiresValidation": true
  }
}
```

| Field | Meaning |
|---|---|
| `source` | Consumer namespace. `"eve"`. Part of the service identity. |
| `serviceKey` | Identity of **one service**: `eve:<serverId>:<clientUuid>`. **Never a phone number.** One customer can own several services on one MSISDN, and renewing one must not silence the others. |
| `notificationKind` | `near_expiry` \| `low_volume` \| `expired` \| `volume_ended` \| `created` \| `renew` |
| `generation` | The service lifecycle generation this message was computed from. Monotonic, non-negative integer. |
| `correlationId` | Optional trace id, echoed in logs and events. |
| `requiresValidation` | **Derived server-side, not trusted from the client**: `true` for `near_expiry`/`low_volume`/`expired`/`volume_ended`, `false` for `created`/`renew`. |

Rules you can rely on:

* A **partial or unknown** `meta` is rejected with `400 invalid_meta` — a tag that
  cannot be revoked is worse than no tag.
* `created` and `renew` confirmations are **never** invalidated, even if you list
  them explicitly.
* A send with no `meta` is never matched by an invalidation.

### Step 2 — invalidate on renewal

```bash
curl -X POST https://YOUR_HOST/send/invalidate \\
  -H "Authorization: Bearer gmw_..." -H "Content-Type: application/json" \\
  -d '{
        "source": "eve",
        "serviceKey": "eve:12:2f1c-uuid",
        "currentGeneration": 18,
        "invalidateKinds": ["near_expiry","low_volume","expired","volume_ended"],
        "reason": "renewed",
        "correlationId": "8f2c-uuid",
        "eventId": "renewal-2026-09-13-0001"
      }'
# -> 200 { "ok": true, "cancelledPending": 2, "revokedActive": 1,
#          "revokedInflight": 1, "alreadyTerminal": 0, "currentGeneration": 18 }
```

* Scope: `sms.invalidate` (part of the default project-key scopes, so an existing
  Eve key already has it).
* A project key can only invalidate a service it has actually sent to.
* One call examines at most 500 outstanding sends for the service. If a service
  can have more than that in flight, call it repeatedly (the call is idempotent,
  and the generation barrier keeps anything the loop did not reach undeliverable).
* **Idempotent on `eventId`** — a retry after a lost response replays the original
  answer with `replayed: true` and cancels nothing twice.
* **`currentGeneration` is a barrier.** Once 18 is recorded, every depletion
  notification with generation ≤ 17 is invalid *forever* — including one that was
  delayed in Redis, re-queued by a stall, or retried hours later. A request
  carrying an older generation is refused with `409 stale_generation`.
* Order the rollout as: **renew/upgrade first, then invalidate.** A stale
  invalidation arriving after a newer one is refused, never applied.

### What the counters mean

| Field | Meaning |
|---|---|
| `cancelledPending` | Removed from the queue before any device saw it. |
| `revokedActive` | Already being processed by a worker; flagged to stop at its next checkpoint. |
| `revokedInflight` | Already pulled by the phone; the device is told to stand down and its task identity is kept until it answers or the lease expires. |
| `alreadyTerminal` | Had already finished (sent/failed/cancelled). Reported honestly — GMweb never pretends it stopped something it did not. |

### The impossible case

If the SIM accepted the SMS **before** the invalidation reached GMweb, GMweb does
not fake a cancellation. The send is reported as `sent`, the race is recorded as
`sent_after_revocation`, the event `send_sent_after_revocation` is emitted, and
the counter `sms_sent_after_revocation_total` is incremented. Poll
`GET /send/status/:requestId` and treat a `superseded: true` status as
"never delivered, never billed, never retry".

### Android integration

Device builds that pull tasks (`GET /gateway/pull`) receive the same `meta`
object inside the task, and must call `POST /gateway/validate` with
`{ "requestId": "..." }` immediately before submitting to the modem. The answer
`{ "valid": false, "status": "superseded", "reason": "renewed" }` means: do not
send. Report the outcome back with
`{ "requestId": "...", "ok": false, "outcome": "superseded", "reason": "renewed" }`.
Older builds that never call `validate` and only send `{requestId, ok}` keep
working unchanged.

### Read incoming SMS
```bash
# 1) list conversations, grab a href
curl -H "Authorization: Bearer gmw_..." "https://YOUR_HOST/conversations?limit=20"
# 2) read one conversation
curl -X POST https://YOUR_HOST/conversations/messages \
  -H "Authorization: Bearer gmw_..." -H "Content-Type: application/json" \
  -d '{ "href": "/web/conversations/123", "limit": 50 }'
```

---

## 3. Source of truth & versioning

`openapi.json` is **generated from the route schemas** in GMweb's code, so it never
drifts from the real behavior. Its `info.version` mirrors `package.json` `version`,
and `GET /health` returns that same `version`. That single number is the sync signal.

When GMweb changes:
1. Maintainer bumps `version` in `package.json`.
2. Maintainer runs `npm run export:openapi` → refreshes the committed `openapi.json`.
3. Consumers notice the new `version` from `/health` and re-fetch the spec (see §4).

---

## 3b. Control Plane API v1 (`/api/v1/*`) — the strategic surface

Linked-session introspection now reports `historyStage: WAITING_FOR_HISTORY_GRANT | HISTORY_GRANT_AVAILABLE` for an authenticated browser (or `null` when unlinked). This is durable *provider* evidence that a browser-addressed history grant exists, not proof that the browser imported or decrypted it. `GET /api/v1/linked-device/sync-diagnostics` adds privacy-safe `phases` with the server event cursor, active snapshot flag, encrypted history-row count and the requesting browser's own ACK cursor. An unauthenticated or non-`READ_MESSAGES` browser cannot read these counts. SSE remains an invalidation hint; after a missed frame, clients resume from their durable `/sync` cursor.

Command lease V2 is staged and disabled by default (`commands.leases: false`; V2 claim/status return `409 lease_protocol_unavailable`). After the Android dedupe contract is verified, the provider may explicitly set `enableCommandLeases: true` and the capability report then advertises support. `POST /api/v1/agent/commands/claim-v2` accepts `{limit?}` and binds claims to the signed agent identity, not a caller-supplied `agentId`. A reclaimed lease retains the original command ID and idempotency key, with a new `claimGeneration` and `leaseExpiresAt`. `POST /api/v1/agent/commands/:id/status-v2` requires `{state, claimGeneration, result?}`; stale generations and foreign agents receive 409. Reusing an idempotency key with different command content, target or owner also returns `409 idempotency_key_reused`. The V1 status route rejects leased commands. Android must durably dedupe by command ID at the modem boundary before lease activation; this API alone does not establish duplicate-SMS safety. Browser-created command status is visible only to its linked-device owner; the PWA targets the phone identified by its primary command key.

Since v0.4.0, GMweb also exposes the **Messaging Platform Control Plane**
(ADR-004: GMweb = Control Plane; Messages Android = Data Plane; Eve = Business
Plane client). These endpoints are the **strategic** integration surface —
new consumers should prefer them over the legacy `/send` bridge:

| Method & path | Purpose | Auth |
|---|---|---|
| `POST /api/v1/commands` | **Durable command** (send/mark-read/…): committed to the store **before** the `202` returns. Body `{type, payload(base64), idempotencyKey, targetAgentId?, expiresAt?}` → `202 {commandId, state, created}`. Idempotent: replaying an `idempotencyKey` returns the ORIGINAL command with `created:false` — safe retries, never double sends. | Bearer (master) |
| `GET /api/v1/commands/:id` | Lifecycle: `QUEUED → DELIVERED_TO_AGENT → ACCEPTED_BY_AGENT → EXECUTING → COMPLETED/FAILED/EXPIRED` (§41). **Never** claims carrier `SENT/DELIVERED` — those words come only from Android evidence. | Bearer |
| `GET /api/v1/commands` | Queue depth by state. | Bearer |
| `POST /api/v1/agent/identity` | Bootstrap/refresh Android's stable device identity and public keys. Existing identities sign the exact request with `X-Agent-Auth`. A fresh/recovery pairing can instead use the short-lived, session-bound bootstrap capability embedded in an admin-authorized QR. | Agent signature, pairing bootstrap, or legacy device key |
| `POST /api/v1/pwa/token-login` | QR-independent access: consume a short-lived, one-time `pwa_...` token created in Dashboard → **PWA Access**, then receive a 7-day restricted HttpOnly session. Master/project API tokens are rejected. | One-time token in JSON body; HTTPS only, rate-limited |
| `GET /api/v1/pairing/diagnostics` | Recent sanitized pairing state/reason trail. Session/device identifiers are hashed; credentials, signatures, certificates and message content are never logged. | Dashboard/master, or restricted admin-recovery PWA session |
| `POST /api/v1/agent/commands/claim` | **Android Agent only** (device key). Atomically claims queued commands. Optional `?waitMs=` long-poll (0–25000, authenticated agents only). | `X-API-Key` device key |
| `POST /api/v1/agent/commands/:id/status` | Agent reports `ACCEPTED/EXECUTING/COMPLETED/FAILED`; guarded transitions, illegal jumps → `409`. | device key |
| `POST /api/v1/agent/events/batch` | Agent uploads opaque event batches. Legacy `accepted` and `duplicates` remain; additive `results[]` gives each `eventId` an `ACCEPTED`, byte-identical `DUPLICATE`, or permanent `CONFLICTING_DUPLICATE` / `INVALID_*` outcome. A matching duplicate returns its original sequence and consumes no new sequence. Clients must never ACK a conflict; they must preserve it as a visible dead letter and continue later events. Control-key types (`KEY_GRANT`, `KEYRING_ENTRY`, `HISTORY_KEY_GRANT`, `CONTACTS_KEY_GRANT`) require the authenticated `PRIMARY_TRUST_AGENT`; any other authenticated agent gets `403 primary_trust_agent_required` before ingestion. | device key; primary agent signature for control-key types |
| `POST /api/v1/agent/events/batch-v2` | Indexed per-item upload: each index returns `ACCEPTED` with new sequence, `DUPLICATE` with original sequence, `CONFLICTING_DUPLICATE` with `errorClass: IDENTITY_CONFLICT`, or `INVALID_EVENT` with a safe code and `errorClass: VALIDATION`. `highWatermark` is the committed account cursor. A batch containing any control-key event is `403 primary_trust_agent_required` unless the authenticated agent is the `PRIMARY_TRUST_AGENT`, and no item from that batch is ingested. V2 is not preferred until the full rollout is ready. | Agent signature or compatible device key; primary agent signature for control-key types |
| `GET /api/v1/agent/replication-capabilities` | Reports implemented replication protocol versions and ingest, snapshot, key and command features. Currently advertises V1 only; Android must not infer V2 availability. | Agent signature or compatible device key |
| `GET /api/v1/linked-device/replication-capabilities` | Same implemented capability report for a paired browser; requires `READ_MESSAGES`. | Linked session |
| `GET /api/v1/sync?after=&limit=` | **Cursor catch-up sync**: opaque ciphertext events with monotonic **per-account** sequences, `{events, nextCursor, hasMore}`. Apply transactionally into your local store; the cursor is your only sync state. | Bearer |
| `POST /api/v1/web/snapshot-v2` | Start a device-bound immutable encrypted snapshot. Optional JSON `limit` (1–200). Response includes `token`, `replicaGeneration`, `snapshotVersion`, `baselineSequence`, `expiresAt`, `contactEvents`, `rows`, `nextCursor`, `hasMore`. Rows are ciphertext conversation and message states. | Linked session with `READ_MESSAGES` |
| `GET /api/v1/web/snapshot-v2?token=&cursor=&limit=` | Continue the same snapshot by opaque cursor. Tokens are bound to the paired browser; wrong device is denied, expired or changed-generation snapshots require a new start. Current PWA stores every page and cursor in IndexedDB, then begins delta after `baselineSequence` only after the final page commits. | Linked session with `READ_MESSAGES` |
| `GET /api/v1/web/bootstrap?limit=&includeContacts=` | Atomic encrypted conversation bootstrap plus `highWatermark`; `includeContacts=false` omits contact events for the lazy Inbox. Omitted or `true` preserves the previous response. The returned watermark is an observation until the browser durably applies a delta; it is not an ACK of historical message bodies. | Linked session with `READ_MESSAGES` |
| `GET /api/v1/web/conversations?cursor=&limit=` | Encrypted conversation snapshots using keyset pagination. | Linked session |
| `GET /api/v1/web/conversations/:id/messages?before=&limit=` | Latest-first encrypted message current state using keyset pagination. The lazy PWA requests 10 on open and 20 when loading older messages. | Linked session |
| `GET /api/v1/agent/trust/position` | Current durable signed trust sequence plus `confirmedApprovals` (`trustSequence`, `deviceId`) from active server pairing receipts and `pendingPairingSessionIds`. The primary Android agent uses this evidence to resolve stranded local approvals before replaying its signed outbox. These fields never authorize a browser by themselves. | Primary agent signature |
| `GET /api/v1/linked-device/contacts/events?beforeSequence=&limit=` | Reverse pages of opaque `CONTACTS_SNAPSHOT`/`CONTACTS_CHANGED` events, at most 100 per request. Returns `{events,nextBeforeSequence,hasMore}`. The browser decrypts pages locally until a complete snapshot is found; the Inbox does not fetch contact pages. | Linked session with `CONTACTS_READ` |
| `GET /api/v1/linked-device/sessions` | Lists active linked browser sessions with observed IP, browser user agent, last request, last content read, and last durable sync acknowledgement. No session token or message content is returned. `onlineNow` means a request was observed in the past 90 seconds; it does not prove a human is viewing the page. | Linked session with `READ_MESSAGES` |
| `POST /api/v1/agent/trust/statements` | Returns 200 only when a signed statement was applied or the exact statement was already stored. A sequence gap or conflicting stale statement returns 409 with a stable `reason`; Android must not mark these rows published. | Primary agent signature |
| `GET /api/v1/sse` | Realtime **invalidation signal only** (`{type:"sync.available"}` — zero content, §44). The lazy PWA refreshes bounded current-state conversation and selected-thread pages; full-replica consumers re-pull `/api/v1/sync`. The PWA uses its HttpOnly linked-session cookie. Query-token compatibility is disabled by default and requires the temporary `ALLOW_LEGACY_SSE_QUERY_TOKEN=true` flag. **Transport contract (0.19.32):** the response sets `X-Accel-Buffering: no` with `Cache-Control: no-cache, no-transform`, and emits a `retry: 3000` hint plus a `data: {"type":"heartbeat"}` frame every 20s. The heartbeat is a `data:` frame rather than a comment because comment frames are invisible to `EventSource`, which would leave a black-holed stream looking healthy; it carries no identifiers and performs no database work. Clients MUST ignore unknown `type` values and MUST NOT treat a heartbeat as an invalidation. A reverse proxy that buffers `text/event-stream` (nginx's `proxy_buffering` defaults to `on`) withholds every frame while the browser still sees `onopen` — the header above prevents that per-response, and `proxy_buffering off;` on the SSE location is the equivalent proxy-side fix. | Linked-session cookie |
| `GET /api/v1/push/public-key` | VAPID public key for Web Push subscription. | Bearer |
| `POST /api/v1/push/subscribe` / `unsubscribe` | Register/remove a push subscription (§89). **Content-less wake-ups only** (§30): notifications never carry message content. | Bearer |
| `GET /api/v1/push/subscriptions` | List subscriptions (endpoint hashes truncated for privacy). This dashboard-only route is not called by the linked PWA. | Dashboard/bearer |
| `POST /api/v1/trust/statements` / `GET /api/v1/trust/{snapshot,statements}` | Signed Trust Registry relay (ADR-001): Android signs, GMweb only stores/relays; **clients verify `rootSignature` locally** — GMweb cannot mint or revoke devices. | Bearer |

**Control-key grant gate (0.20.6, LDV-004 PR-D):** only the authenticated
`PRIMARY_TRUST_AGENT` may publish `KEY_GRANT`, `KEYRING_ENTRY`,
`HISTORY_KEY_GRANT` or `CONTACTS_KEY_GRANT`; every other authenticated agent
receives `403 {"error":"primary_trust_agent_required"}` before any event is
stored. The phone's `rootSignature` remains the end-to-end cryptographic
authentication of a grant — this relay gate is authorization only, and GMweb
still never opens the wrapped key or verifies the signature. Message/status
batches from other agent roles are unchanged.

**Claim long-poll (0.20.0):** `POST /api/v1/agent/commands/claim` accepts an
optional `?waitMs=` integer (0–25000). Values above 25000 are clamped; absent,
0, negative, fractional or non-numeric values mean "do not wait" and keep the
old immediate behaviour. An authenticated agent whose first claim is empty is
held until a command is enqueued for the same `agentId`, the deadline expires,
or the client disconnects. Expiry returns exactly the old empty body,
`200 {commands: []}`. Unauthenticated callers ignore `waitMs`. Every wake runs
the same atomic claim, and at most one waiter exists per `agentId`: a new
request replaces the old one, which receives the normal empty response.

**Eve compatibility:** the legacy `POST /send` and `/gateway/*` flows are
unchanged and remain fully supported; per ADR-004 they will become thin
adapters over the command engine (`POST /api/v1/commands`) later, without
breaking production consumers.

Eve should use a dedicated IP-allowlisted project key with only `sms.send`,
`sms.status`, `sms.cancel`, and `sms.capacity`. The default project-key ingress
limits are 30 requests/minute and 1000/hour; these govern queue admission, not
the slower device delivery pace. Existing keys keep their configured limits, so
an older Eve key must be updated explicitly if it should use these values.
Command routes remain master/session-only unless
a project key is explicitly granted `commands.create` or `commands.read`.

### Android ↔ web pairing bootstrap

The browser must be signed into the GMweb dashboard before opening `/web` for
a fresh Android install or identity recovery. The resulting 120-second QR
contains a short-lived `identityBootstrapToken` bound to that pairing session.
Android uses it only for `POST /api/v1/agent/identity`; GMweb stores only its
SHA-256 hash. It never authorizes metadata lookup or approval.

After enrollment, the phone refreshes its own identity with an exact-body
`X-Agent-Auth` signature, so later browser pairings require no shared-key copy.
The trust-sensitive sequence is fixed:

`scan QR → register/refresh identity → signed metadata → user/biometric confirmation → signed approve → browser verifies Android certificate → browser key proof → linked-session cookie probe`

The bootstrap permits the initial enrollment plus one recovery refresh only.
GMweb accepts both ECDSA encodings at their actual runtime boundaries: Android
certificate signatures are ASN.1 DER and browser WebCrypto challenge signatures
are IEEE-P1363 `r||s`. The UI becomes linked only after the final cookie probe
returns `authenticated:true`.

If Android identity bootstrap is unavailable or QR pairing is blocked, `/web`
also offers **Use a one-time PWA token**. In the authenticated dashboard, open
**PWA Access**, choose a browser name and short expiry, and copy the token shown
once. The browser sends it over same-origin HTTPS to
`POST /api/v1/pwa/token-login`; GMweb consumes it and returns a restricted
HttpOnly, `Secure`, `SameSite=Strict` cookie. Only a SHA-256 hash is stored.
Reusing, expiring, or revoking the token fails closed; revocation also ends the
browser session created from it. Master/project tokens are never accepted and
the session cannot call Android-only metadata or approval routes.

The current Android event envelope with `cryptoVersion=0` is readable JSON
wrapped in Base64 and is not browser E2EE. The PWA decodes it locally to render
the Inbox and labels it **Legacy v0** in Connection diagnostics. Do not describe
this format as end-to-end encrypted; `cryptoVersion>=1` remains fail-closed until
the reviewed browser key-grant protocol is implemented.

The `/web` bootstrap screen displays three deployment identifiers: the live API
version from `/health`, the PWA build version embedded by Vite, and the exact
hashed `index-*.js` file currently loaded. Pairing is stopped when API and PWA
versions differ. Pairing stages and safe failure reasons are stored in
`data/activity.jsonl`, appear in Dashboard → Logs under category `pairing`, and
are also available in the PWA Debug tab for admin-recovery sessions.
Dashboard Overview independently reads `/web/version.json` and the deployed
HTML, so it reports the PWA build version, exact script filename, build time,
and API/PWA match status without trusting the browser cache.

---

## 4. Hybrid sync (static file + auto re-fetch)

The consuming project keeps a **local committed copy** of `openapi.json`, and at runtime
**checks `/health`** to detect a new version and pull a fresh spec automatically. Best of
both: works offline from the committed file, self-heals when GMweb is updated.

Drop this into the consuming project:

```js
// gmweb-sync.js — keep the local OpenAPI spec in sync with the GMweb server.
import fs from "node:fs/promises";

const BASE = process.env.GMWEB_BASE_URL;     // e.g. https://your-host
const TOKEN = process.env.GMWEB_API_KEY;     // gmw_... project key
const SPEC_PATH = new URL("./gmweb.openapi.json", import.meta.url);

async function localVersion() {
  try {
    const spec = JSON.parse(await fs.readFile(SPEC_PATH, "utf8"));
    return spec?.info?.version ?? null;
  } catch {
    return null;            // no local copy yet
  }
}

// Returns the spec, re-fetching only when the server's version differs.
export async function ensureSpec() {
  const health = await fetch(`${BASE}/health`).then((r) => r.json());
  const remote = health.version;
  const local = await localVersion();

  if (local === remote) {
    return JSON.parse(await fs.readFile(SPEC_PATH, "utf8"));   // up to date
  }

  // Version changed (or first run) -> pull the fresh contract.
  const res = await fetch(`${BASE}/docs/json`, {
    headers: { authorization: `Bearer ${TOKEN}` }
  });
  if (!res.ok) throw new Error(`spec fetch failed: ${res.status}`);
  const spec = await res.json();
  await fs.writeFile(SPEC_PATH, JSON.stringify(spec, null, 2));
  console.log(`GMweb spec synced: ${local ?? "none"} -> ${remote}`);
  return spec;
}
```

Call `ensureSpec()` on startup (and optionally on an interval). `/health` is public and
cheap, so the version check costs almost nothing; the full `/docs/json` fetch (which
needs the project key) happens **only** when the version actually changed.

> Note: a `version` bump signals "something changed." Whether it's a breaking change is
> up to GMweb's versioning discipline — treat a **major** bump as potentially breaking and
> review the diff of `openapi.json` before relying on new behavior.

---

## 5. Delivery transports (Chrome browser or Android gateway)

GMweb has two interchangeable delivery transports behind the same API:

| | `chrome` (default) | `android` |
|---|---|---|
| Delivery path | Playwright drives Google Messages for Web | Relays to the [Messages](https://github.com/aibedini/Messages) Android app over its EVE Custom HTTP contract (`POST /send`, polls `/send/status/:id` until terminal) |
| Readiness | paired browser session | phone reachable (`GET /ready` on the device) |
| Selection | default | dashboard → Controls → **Delivery transport**, or `POST /admin/transport {"transport":"android"}` (master token); persisted in `data/transport.json`, survives restarts |

Both transports run side by side; exactly one is active. Everything a consumer
depends on — auth, `POST /send`, priority lanes, idempotency, status polling,
cancel, capacity, SSE/webhooks — behaves identically regardless of the active
transport. With Android active, asynchronous `POST /send` returns `202` when
the phone is offline. GMweb retains the original request and job. Poll its
`statusUrl` for `queued` with stage `waiting_device` until the phone reconnects.
Waiting for a device leaves the delivery attempt count unchanged. A task already
handed to a phone may still require manual review if its acknowledgment is lost.
`GET /ready` still reports device reachability. Its `status.queueAccepting`
flag tells consumers whether they can submit to the queue while readiness is `503`.

### Android pull mode (default)

The Messages app dials OUT to GMweb (`GET /gateway/pull`, `POST /gateway/ack`)
authenticated with the dashboard-managed device key (`X-API-Key`; manage it via
`GET/POST /admin/device-key*`). No tunnel or inbound port is required.

Two authentication dimensions are deliberately independent:

- `GET /gateway/ping` and `GET /gateway/status` use the shared `X-API-Key`
  protecting the SMS pull bridge. Neither refreshes pull liveness or touches the
  queue. Excessive probes return `429 rate_limited` with `Retry-After`.
- Pull, validation, and ACK operations have independent generous limits and
  return the same `429 rate_limited` contract before bridge state is touched.
- `POST /api/v1/agent/ping` uses signed AgentAuth protecting event/control-plane
  identity and performs no durable application/sync mutation.

Success on either endpoint must never be interpreted as success on the other.
New Android builds may send `X-Gateway-Device-Id` for observability; it is
optional, bounded, and never an authorization credential.

Transport-scoped endpoints while `android` is active:

- `GET /ready`, `GET /admin/overview`, `GET /session/status` report pull-bridge
  liveness (a device long-polling within the last 90s) instead of browser state.
- `GET /conversations` returns a conversation list derived from the durable
  send ledger (`source: "ledger"`) — outbound history per number.
- `POST /conversations/messages` resolves the thread by phone number from the
  ledger (`source: "ledger"`).
- Browser-only endpoints (`GET /session/screenshot`,
  `GET /messages/active`, `POST /conversations/open`, `/debug/*`,
  admin actions `browser-start`/`browser-restart`) return **501
  `chrome_only_endpoint`** instead of a generic error — switch transport to use
  them.

### Consumer transport-health contract (`transport:read`)

The [Eve](https://github.com/aibedini/eve) consumer reads delivery-transport state
through one read-only projection instead of the master-token-only
`/admin/transport`:

- `GET /eve/v1/transport-health` — declared in
  `shared/eve-gmweb-contract-v1.json` (`transportHealthResponse`, contract version
  1) and served from the same snapshot `/admin/transport` and `/admin/overview`
  use, so two cards on one screen cannot disagree.
- Authorised with an ordinary project key holding the **`transport:read`** scope —
  never the master token. The body carries states, reasons, ISO timestamps and
  queue counters only: no device key, no master token, no recipient, no message
  body.
- `device` describes the ACTIVE transport. Chrome has no pull presence, so its
  `last_seen_at` is `null`, and a non-active Android bridge appears only under
  `diagnostics.androidPull` marked `authoritative: false`.
- A never-measured age is `null`, never `0`.

#### Scope migration for existing project keys

`transport:read` joined `DEFAULT_PROJECT_KEY_SCOPES`, but that alone does **not**
reach a key that already exists: `normalizeProjectKeyScopes` applies the defaults
only when a key has no `scopes` array, and every key persisted by a previous
release carries one. `ApiKeyStore.load()` therefore migrates a key whose stored
scopes are **exactly** the previous default set (order-insensitive, deduplicated)
by appending the new default scopes and persisting the result once. It is
idempotent, so repeated loads change nothing.

Deliberately NOT migrated: any restricted or custom set. A key scoped to
`["sms.send"]` stays `["sms.send"]` — it may have been least-privilege on purpose,
and a migration must never widen an operator's deliberate choice. A set of the
same size that is not the old default is also left alone.

#### Deployment matrix

| GMweb | Eve | Result |
|---|---|---|
| old | new | `404` → `probe_state: contract_missing`, graceful ("upgrade GMweb") |
| new | old | `401 auth_failed` — the old Eve sends `X-API-Key`, while this route accepts `Authorization: Bearer` like every other GMweb call |
| new | new, key without `transport:read` | `403 scope_denied` (a restricted key, or a pre-scope key whose migration did not run) |
| new | new, key with `transport:read` | healthy |

**Deploy Eve first, then GMweb.**

1. **Eve first.** While GMweb is still old, the new Eve receives `404` and
   classifies it as `contract_missing` with the explicit "upgrade GMweb"
   diagnostic — the graceful path, and there is no authentication ambiguity.
2. **GMweb second.** Existing default project keys are migrated to
   `transport:read` during load, the health route becomes available, and the cards
   become healthy.

Deploying GMweb first is survivable if the two land nearly back-to-back, but
during that window the order matters: the old Eve receives **`401 auth_failed`**,
not `contract_missing`, because it still sends `X-API-Key` to a route that accepts
`Authorization: Bearer`. That window deliberately produces an authentication
failure instead of the designed graceful path, which is why Eve-first is the
recommended order. Either way the cards only become healthy once **both** sides are
new and the key actually holds `transport:read`.

---

## 6. Administrative activity log

The dashboard's **Logs** page uses `GET /admin/activity-logs` (master token or
authenticated dashboard session only). Unlike the legacy project-key request
log, this stream includes dashboard, master-token, project-key, device, and
anonymous health activity. Mutating HTTP methods are also classified as
`type: "action"` for audit review.

Available filters are `type=request|action`, `category`,
`level=info|warning|error`, `actorType`, `search`, and `limit` (maximum 1000).
Each row includes the timestamp, category, severity, actor, method/path,
response status, outcome, duration, request ID, IP, user agent, and safe route
metadata. Authorization headers and request bodies are never stored. Logs are
kept as bounded JSONL in `data/activity.jsonl` (up to 10,000 recent events).

---

## 7. Eve signed SMS callbacks (`android-carrier-dlr-v5`)

The `send.*` callback body includes the safe `eve_notification_id` when the Eve send supplied one. Existing queued callback bodies are immutable and are not rewritten by this upgrade. `GET /eve/v1/transport-health` exposes `diagnostics.callbackOutbox` with configuration and worker state, counts, last HTTP outcome, bounded error code and retry timing. Disabled integration reports `integration: "disabled"` and `configured: false`.

After fixing a callback endpoint or shared secret, an operator can call `POST /admin/eve-callbacks/requeue` with master/dashboard authorization and JSON `{ "eventIds": ["gmw:send:1:sent"], "limit": 100 }`. Omit `eventIds` to select up to 100 oldest dead letters. The operation requeues only `dead_letter` rows and returns `matched`, `requeued`, `alreadyPending`, `alreadyDelivered`, and `stillIneligible`. It preserves the original callback body, event ID, delivery ID and attempt history. The route is rate limited to six calls per minute and does not grant project or linked-browser access.

`GET /eve/v1/sms-delivery-events` also accepts optional `eveNotificationId` alongside the existing filters. It remains project scoped and returns carrier reports only; no report means no carrier evidence.

GMweb can post a dedicated SMS timeline to Eve when **both**
`EVE_SMS_EVENTS_URL=https://eve.rooteam.ir/internal/gmweb/sms/events` and
`EVE_SMS_EVENTS_SECRET` (at least 32 characters, shared with Eve) are set.
Callbacks are disabled when both are absent. A partial or invalid configuration
fails startup. Keep `WEBHOOK_URL` away from Eve's SMS events path: that legacy
webhook is a separate, unsigned feed and may include message content.

Only sends tagged with `meta.source="eve"` produce these callbacks. The SQLite
send ledger writes an immutable event body into `eve_sms_outbox` in the same
transaction as the canonical queued, sent, failed, cancelled or superseded
status transition. The callback worker reads that outbox, sends over HTTPS, and
stores Eve's acknowledgement. A restart recovers pending, retrying and stale
`delivering` rows. Network errors, timeouts, HTTP 408/429 and 5xx retry with
jittered exponential backoff capped at 15 minutes; other non-2xx responses
remain as `dead_letter` for operator inspection. Event and delivery IDs and the
raw body stay unchanged across retries. The timestamp and signature are fresh
for each attempt.

The event types are `send.queued`, `send.sent`, `send.failed`,
`send.cancelled`, `sms.delivered` and `sms.delivery_failed`. The latter two are
emitted only when the Android device reports a definitive carrier receipt to
`POST /gateway/delivery-report`; Chrome has no carrier receipt source. A
`send.sent` event means recorded modem submission, not delivery. A late
authenticated Android sent ACK or carrier receipt can reconcile missing
submission evidence after a prior gateway failure.

Each body contains only `event_id`, `trace_id`, `message_id`, `type`,
`occurred_at`, and, when known, `attempt` and `eve_notification_id`. The IDs identify the
GMweb request (`send_<ledger-id>`); Eve can correlate that ID with the `/send`
response. The body never includes SMS text, full recipient number, service key,
raw provider results, credentials or free-form failure text. The legacy
`WEBHOOK_URL` feed does **not** have these guarantees.

GMweb sets `X-GMweb-Timestamp` (Unix seconds), `X-GMweb-Delivery-Id` (stable
per event) and `X-GMweb-Signature` (`sha256=` followed by lowercase HMAC-SHA256
hex). Eve verifies the HMAC of the exact transmitted bytes:
`<timestamp>.<delivery-id>.<raw JSON body>`.

The Eve project key still needs `sms.send`, `sms.status`, `sms.cancel`,
`sms.capacity`, `sms.invalidate` and `transport:read`. Existing custom keys are
not automatically widened. Use `GET /admin/api-keys` and
`PATCH /admin/api-keys/:id` with an operator's master-token or dashboard
authorization to check and update the deployed Eve key; Eve itself must only
hold its project key. The deployed key, shared callback secret and Eve receiver
are outside this repository and require staging verification.

`POST /send` now declares `terminal` and `successful` on every accepted send
response, alongside the stable `requestId`, `jobId`, `status` and `statusUrl`.
Queued and deferred responses report `terminal:false, successful:null`;
terminal responses report their final outcome. `/send/status/{requestId}`
remains the authoritative polling view after retries and process restart.
`carrierStatus` is a separate object on polling responses. Its `status` is
`unavailable` without Android receipt capability, `pending` after recorded
Android submission with no receipt, or `delivered`/`failed` with authenticated
carrier report evidence. `occurredAt` is the device's report timestamp and
`evidence` is `android_delivery_report` only when a report exists. A gateway
`sent` status must not be treated as carrier delivery.
The same response exposes `gatewayRequestId` and up to 50 recent
`carrierEvents` with stable `eventId`, status and timestamps. Project keys can
read only their own sends through the existing `sms.status` authorization.
For a bounded cross-message view, `GET /eve/v1/sms-delivery-events` accepts
optional `from`/`to` Unix milliseconds, `status`, `requestId`, `eventId`,
`callbackState` and `limit` (1–100, default 50). A project key with
`sms.status` sees only its own sends. Each event returns safe IDs, carrier
outcome/times and the callback state; it omits the SMS body, recipient and
callback body.

The Android client sends a definitive Telephony receipt as:

```json
POST /gateway/delivery-report
X-API-Key: <device key>

{"eventId":"dlr_opaque-stable-id","requestId":"pull_123","status":"delivered","occurredAt":1779000000000}
```

The same four values replay with `200 duplicate:true`. Reusing an `eventId`
with different values returns `409 event_id_conflict`; an unknown task returns
`404 unknown_request_id`. The route shares the operational gateway rate limit.
The SQLite DLR row and immutable Eve callback are committed together before a
successful response. Report IDs must be stable across Android retries. GMweb
does not infer carrier delivery from HTTP 200/202, ACK, or Chrome DOM state.
The optional `/send` metadata field `eveNotificationId` (ASCII letter followed
by up to 119 letters, digits, `_` or `-`)
is persisted, passed through Android pull metadata, and included in signed
carrier callbacks when supplied. It must be an opaque non-recipient identifier.
The gateway currently authenticates a shared device key. An optional device
header is diagnostic and does not establish separate per-phone ownership; a
multi-device deployment needs a separate authenticated identity/binding design.

For rollout, back up `sends.db` and its WAL, stop GMweb, deploy the new binary,
and restart. Startup migrates the existing callback table transactionally,
preserving retry state and IDs. Rollback to a pre-v5 binary requires restoring
the pre-migration database backup or backporting the new outbox schema: old
triggers expect the former `(send_id,event_type)` unique constraint. Inspect
`/admin/gateway-diagnostics` for aggregate `carrierReports` and `eveCallbacks`
and `/eve/v1/transport-health` for the same bounded diagnostics. No customer
message or number is included in these counters.

DLR records and Eve callback outbox rows currently have **no automatic age
deletion**. This preserves deduplication and late receipt evidence. Back up
the database under the existing operational backup policy; archive and prune
only under a future migration that first defines Android's maximum retry
horizon and Eve's audit window. The generic activity JSONL retains up to
10,000 recent entries; its rotation is separate from the DLR ledger.
# Linked SMS realtime extension (`linked-sms-realtime-v1`)

An authenticated linked browser with `READ_MESSAGES` may receive a content-free
`sync.available` SSE frame containing up to 20 opaque `conversationIds`. After
the event-store transaction commits, the browser can call
`POST /api/v1/web/conversations/changed` with `{ "conversationIds": [...] }`.
The response contains encrypted current-state envelopes plus replica generation,
snapshot version, and high watermark. An absent or oversized ID list means the
client must use the existing bounded bootstrap. The endpoint requires the linked
session and message-read capability and returns no message text or contact data.

Android event batches may include `sourceOrder`, the positive Room outbox
insertion ID. GMweb persists it with encrypted message and conversation current
state and prefers higher source order over arrival time, hash revision, and
message timestamp. This lets deletion move a conversation head to an older
surviving message while delayed history uploads cannot restore stale heads.
Older agents omit it; their rows retain the legacy sort/revision fallback.

Signed Primary Android device telemetry may include `smsSubscriptions` with only
active subscription IDs, slots, bounded labels, and default-SMS status. Linked
browser send commands carry the chosen `subscriptionId` inside the encrypted
`SEND_SMS` payload. Android refuses an unavailable explicitly chosen SIM with
`SIM_NOT_AVAILABLE` and does not substitute another line.

## Composer, SIM and browser send identity (0.19.31)

All browser composers preserve exact message text, including leading/trailing whitespace and newlines. Empty-draft validation may trim; transmission does not. Enter inserts a newline. Ctrl+Enter or Cmd+Enter sends outside IME composition. Segment counts include newlines, GSM extension septets and UTF-16 surrogate pairs.

`POST /send` accepts optional `subscriptionId` (non-negative integer) and `clientMessageId` (1-128 ASCII letters, digits, underscore or hyphen). A browser keeps the same message identity when retrying an uncertain request. Changing recipient, exact body or SIM for the same identity returns 409. The identity has a per-project unique SQLite index and is retained with the selected SIM during queue reconstruction. Explicit SIM selection requires Android transport and fresh enrolled-Primary SIM telemetry; absent legacy fields remain compatible. Both `/gateway/pull` task serialization and Android push `/send` forward these fields. Push also forwards the durable request ID as Idempotency-Key; consumption by older Android versions remains NOT VERIFIED.

`GET /admin/sms-capabilities` uses existing admin authentication and the enrolled Primary identity. It reports availability, freshness, SIM subscription/slot/carrier/active/default state and send capability. Unreported send capability, SEND_SMS permission and default-app status are null, never assumed true.

`GET /send/status/:reference` returns durable clientMessageId and subscriptionId. Dashboard SSE send-stage and carrier events carry the request/message identity; clients requery durable status on reconnect. Sent requires a send outcome, Delivered requires a carrier report. Command COMPLETED alone is not delivery evidence. Android errors are displayed with their actual reason. The encrypted PWA uses its existing cursor/SSE replica for incoming/outgoing/read/reorder changes and exact clientMessageId reconciliation. Mark as read remains a linked-browser encrypted command with reader/target device audit.

The dashboard Android conversation archive now exposes correlated outbound ledger rows and uses SSE invalidation instead of six-second thread polling. It is still an outbound archive, not the encrypted Android inbox; phone unread/incoming/read authority belongs to the linked PWA. Browser/phone/carrier production acceptance is NOT RUN for this change.

Android pull clients may POST `/gateway/progress` with `{requestId, stage:"submitting", clientMessageId?}` using the gateway device key. GMweb validates the durable task/correlation and rejects revoked or terminal tasks, persists the stage and emits SSE. This endpoint cannot assert Sent or Delivered. Older clients that do not publish progress skip the Submitting transition; GMweb never invents it. Real Android progress publication is NOT VERIFIED in this repository-only change.

## Phone liveness vs telemetry freshness (0.19.33)

These are **two independent facts** and the API reports them separately. Do not
derive one from the other.

- **Liveness** answers "is the Primary phone running and reachable?". It comes
  only from server-observed **authenticated agent activity** — any successful
  `/api/v1/agent/*` request (command poll, event batch, trust, telemetry).
  GMweb stamps this with its own clock on every authenticated request; the
  phone's clock is never consulted.
- **Telemetry freshness** answers "how old is the last device/SIM report?".
  It is the server receipt time of the newest row in
  `device_telemetry_history`.

`GET /api/v1/linked-device/status` (linked session, `READ_MESSAGES`) returns:

```json
{
  "phone":     { "state": "ONLINE|STALE|OFFLINE|NEVER_SEEN",
                 "lastActivityAt": 1760000000000, "lastActivitySource": "COMMAND_POLL",
                 "ageMs": 3200, "model": "SM-G998B", "appVersion": "3.4.21" },
  "telemetry": { "state": "FRESH|STALE|OLD|NEVER_REPORTED",
                 "receivedAt": 1759900000000, "ageMs": 174000000, "clockSkewMs": -120 },
  "now": 1760000003200
}
```

Thresholds: activity age `<= 90s` is `ONLINE`, `<= 180s` is `STALE`, beyond is
`OFFLINE`; no accepted activity is `NEVER_SEEN`. Telemetry is `FRESH` within the
same 90s, then `STALE`, then `OLD` beyond 24h.

**Why this exists.** GMweb previously derived phone presence from
`telemetry.receivedAt`. When the Android telemetry upload stalled, every other
channel kept working, yet the UI reported
`Phone Offline · Samsung SM-G998B · last seen 2 days ago`. Liveness and
telemetry freshness must never be collapsed into one signal.

**Ordering.** The newest telemetry row is selected by `received_at`
(**server** receipt), never by `observed_at` (phone-supplied clock). A phone
whose clock was ever ahead would otherwise write a future-dated row that
permanently shadowed newer reports. `observed_at` is retained for diagnostics
and exposed as `clockSkewMs`; it never influences presence or freshness.

Consumers that only need SIM/device facts may keep using
`GET /api/v1/linked-device/telemetry`; anything that renders "is the phone
online?" must use `GET /api/v1/linked-device/status`.
## Refresh SIMs — remote device telemetry refresh (0.19.34)

`Refresh SIMs` is a **real remote request**, not a re-read of cached telemetry.
Re-reading what the server already has can never discover a newly inserted SIM.

### Command type

`REFRESH_DEVICE_TELEMETRY` (the report carries device + SIM + permission state,
so it is not named for SIM alone). Encrypted plaintext:

```json
{ "type": "REFRESH_DEVICE_TELEMETRY", "reason": "SIM_REFRESH", "requestedAt": 1760000000000 }
```

It uses the **existing** `POST /api/v1/commands` durable encrypted channel —
there is no parallel endpoint, and no plaintext downgrade. A linked browser
must send `cryptoVersion === 1`, `encoding === "envelope.v1"`,
`schemaVersion === 1`, or it receives `400 encrypted_command_required`. It
needs the `READ_MESSAGES` capability (a browser may refresh exactly what it may
read); otherwise `403 read_messages_capability_required`.

### Capability negotiation

Android advertises support in device telemetry — **never** inferred from
`versionName`:

```json
{ "capabilities": { "commandTypes": ["SEND_SMS", "MARK_THREAD_READ", "REFRESH_DEVICE_TELEMETRY"] } }
```

Validated defensively on ingest (optional array, strings only, max 32 types,
max 64 chars each, duplicates dropped). Absent or malformed means "remote
refresh unsupported" — which is **not** an error and **not** an offline phone;
the ordinary telemetry display keeps working. Capabilities are feature
negotiation only and never grant authorization.

### Client flow and success rule

1. read `GET /api/v1/linked-device/status` (authoritative liveness)
2. read `GET /api/v1/linked-device/telemetry` → `baselineReceivedAt`
3. `OFFLINE`/`NEVER_SEEN` ⇒ do **not** enqueue; `STALE` may proceed but is labelled
4. require `capabilities.commandTypes` to include `REFRESH_DEVICE_TELEMETRY`
5. submit the encrypted command
6. observe the durable lifecycle (`QUEUED` → `…` → `COMPLETED`, or `FAILED`/`EXPIRED`)
7. after `COMPLETED`, poll telemetry (500 ms, ≤10 s) until
   **`receivedAt > baselineReceivedAt`**
8. only then report updated; total budget 15 s

**`COMPLETED` does not mean refreshed.** It only means Android believes its POST
succeeded. A new server `receivedAt` is the sole proof. If the baseline is
`null`, any non-null `receivedAt` counts.

### Liveness vs freshness invariant

Phone liveness comes from server-observed **authenticated activity**; telemetry
freshness comes from server **`received_at`**. Neither is ever derived from the
other, and `refreshSims` must not re-derive liveness from telemetry age — a
3-day-old report with a live phone means "online, SIM information is outdated",
never "phone offline".
## Live Android runtime metadata (0.19.35)

Phone liveness, Android runtime metadata and device telemetry are **three
separate facts**. They are reported in separate sections and never derived from
one another.

### Why

The Android app version used to be learned only from device telemetry. When the
telemetry upload stalled, GMweb kept reporting the version from the last
telemetry row (`3.4.17`, Sep 30) while a newer APK was actually running — while
presence correctly said ONLINE.

It also caused a **bootstrap deadlock**: the PWA refused to send
`REFRESH_DEVICE_TELEMETRY` unless *telemetry* advertised the capability, but
stale telemetry is exactly what that command exists to repair. A phone that
genuinely supported the command could never be asked.

### Transport

Runtime metadata rides on the command poll the phone already performs — no new
endpoint and no extra traffic. The signed body is extended **additively**;
older clients that omit `runtime` keep working unchanged:

```json
{ "agentId": "...", "limit": 25,
  "runtime": { "protocolVersion": 1, "appVersionName": "3.4.22", "appVersionCode": 129,
               "commandTypes": ["SEND_SMS", "MARK_THREAD_READ", "REFRESH_DEVICE_TELEMETRY"] } }
```

Recorded **only** after AgentAuth succeeds, and keyed by the **authenticated**
device id — a body-supplied `agentId` cannot write another device's runtime.
It is runtime/feature **evidence only** and never grants authorization.

### Validation and storage

`appVersionName` (string, ≤64), `appVersionCode` (safe non-negative integer),
`protocolVersion` (bounded integer), `commandTypes` (array, ≤32 entries, strings
only, ≤64 chars each, de-duplicated). A block with nothing usable creates no row.

Stored in a dedicated `agent_runtime` table (`device_id` primary key). Server
receipt time is authoritative. Changed metadata persists immediately; unchanged
repeated polls are coalesced (`RUNTIME_WRITE_INTERVAL_MS`, 15s) while the
in-memory view stays exact. No SIM, battery or message content is stored here.

### `GET /api/v1/linked-device/status`

```json
{
  "phone":     { "state": "ONLINE", "lastActivityAt": 0, "lastActivitySource": "COMMAND_POLL", "ageMs": 0 },
  "runtime":   { "appVersionName": "3.4.22", "appVersionCode": 129, "protocolVersion": 1,
                 "commandTypes": ["REFRESH_DEVICE_TELEMETRY"], "receivedAt": 0, "source": "COMMAND_POLL", "ageMs": 0 },
  "telemetry": { "state": "OLD", "receivedAt": 0, "ageMs": 0, "clockSkewMs": 0, "reportedAppVersion": "3.4.17" },
  "now": 0
}
```

`phone.appVersion` is retained for older clients but is **derived** and
self-describing: `runtime.appVersionName ?? telemetry.app.versionName ?? null`,
with `appVersionSource` (`RUNTIME` | `TELEMETRY_FALLBACK`) and
`appVersionIsFallback`. A telemetry fallback must be presented as a historical
value, never as the running APK.

### Capability negotiation priority

`deviceStatus.runtime.commandTypes` **first**; telemetry capability is a
fallback only while that telemetry is still `FRESH`. Therefore:

- live runtime advertises `REFRESH_DEVICE_TELEMETRY` ⇒ refresh **ALLOWED**, even
  with old / missing / pre-capability telemetry (the production recovery path);
- no live runtime, no (fresh) telemetry capability ⇒ `UNSUPPORTED`;
- a stale telemetry capability is **not** evidence of support.

Support is always determined by advertised command name — never by guessing from
`versionName`.

### Success rule (unchanged)

`command COMPLETED` is still **not** success. A strictly newer
`telemetry.receivedAt` than the baseline is required before showing
"SIM information updated."
## Command public-key wire format (0.19.36)

### The bug (confirmed against production)

Android v3.4.x registers its identity keys as **DER SubjectPublicKeyInfo**
(`toSpkiB64`). `web/src/lib/commandCrypto.ts` imported the command encryption
key with WebCrypto `"raw"`, which expects an **uncompressed point**
(`0x04||X||Y`). The browser therefore raised `DataError: Invalid keyData` and
the composer reported "Could not encrypt this message."

Measured on the live Primary identity:

```
signing:    91 bytes, firstByte 0x30, DER_SPKI_P256
encryption: 91 bytes, firstByte 0x30, DER_SPKI_P256
GET /api/v1/linked-device/command-key served it unchanged (same fingerprint)
importKey("raw")  => DataError: Invalid keyData
importKey("spki") => OK
```

`agentAuth.js` had already accepted **both** formats for the **signing** key —
the migration was simply only half applied. Web `SEND_SMS` was broken while the
EVE path kept working because EVE uses `LEGACY_PULL` (`AndroidOutbox` →
`OutboxPoller` → `SmsSender`) and never performs browser-side ECDH. **EVE
success is not evidence that Web command encryption works.**

### Contract

`GET /api/v1/linked-device/command-key` now declares the format explicitly:

```json
{ "deviceId": "...", "encryptionPublicKey": "...", "encryptionPublicKeyFormat": "spki-p256" }
```

Supported values: `spki-p256`, `raw-p256`. The field is **optional** for
backward compatibility: when absent the client sniffs — 65 bytes starting
`0x04` is `raw-p256`, otherwise `spki-p256` is attempted.

Status codes: `404 primary_command_key_unavailable` (no key),
`409 invalid_primary_command_key` with a `reason` (stored key is not a usable
P-256 key), `403 command_capability_required`. A malformed stored key is
**never** served as if valid.

### Client behaviour

`importCommandPublicKey(publicKeyB64, format?)` decodes once, honours an
explicit format, rejects a format that contradicts the bytes, and imports with
`"spki"` or `"raw"` accordingly. Non-P-256 curves and malformed DER are
rejected with a machine-readable code rather than silently accepted.

Failure taxonomy (never a blanket `ENCRYPTION_FAILED`):

| code | user copy |
| --- | --- |
| `COMMAND_KEY_UNAVAILABLE` | Phone encryption key is unavailable. |
| `COMMAND_KEY_INVALID` | Phone encryption key is invalid. Reconnect the Primary phone. |
| `COMMAND_KEY_FORMAT_UNSUPPORTED` | Phone encryption key format is not supported. Update Messages and retry. |
| `COMMAND_CRYPTO_IMPORT_FAILED` / `COMMAND_CRYPTO_FAILED` | Could not securely prepare this message. |

Errors carry **safe** diagnostics only — `code`, `stage` (`FETCH_COMMAND_KEY`,
`IMPORT_RECIPIENT_KEY`, `GENERATE_EPHEMERAL`, `ECDH_DERIVE`, `HKDF_DERIVE`,
`AES_GCM_ENCRYPT`, `EXPORT_EPHEMERAL`), `format`, `decodedLength` and
`errorName`. Never the message body, key material, ciphertext or recipient.

### Unchanged

The **envelope format is untouched**: `v`, `kind: "command"`,
`ephemeralPublicKey` (still a raw uncompressed point), `iv`, `ciphertext`. Only
the *recipient* key import was wrong. The success rule still requires a strictly
newer `telemetry.receivedAt` — `COMPLETED` alone is not success. Android private
keys remain non-exportable in the Keystore; no private material leaves the phone.

Shared helpers moved to `web/src/lib/binary.ts` so `commandCrypto.ts` no longer
pulls in the HPKE suite and device-key storage — that dependency is why this
path had no isolated test.

### Separately: the nginx 502

The screenshot's `502 Bad Gateway` was **not** this bug. All 502s fall in
00:04–01:04 and align exactly with `systemd` restart cycles of GMweb (~6-minute
loop, 6 s with no upstream); every endpoint was hit equally and
`/command-key` received **zero** 502s.
## Integration hardening (0.19.37)

Four integration/state gaps closed. **No change to the command envelope, the ECDH
algorithm, or the Tauri/SPKI recipient-key compatibility** added in 0.19.36.

### 1. One canonical command-crypto path

`SEND_SMS` used to encrypt separately from `MARK_THREAD_READ` and
`REFRESH_DEVICE_TELEMETRY`, and only `SEND_SMS` passed
`encryptionPublicKeyFormat`. READ/REFRESH worked only by lucky format sniffing —
two contracts for one wire format. All three now go through
`prepareEncryptedCommand()` / `submitEncryptedCommand()`, which fetch the key,
validate the target device, pass the explicit format and produce a safe staged
diagnostic (`commandType`, `stage`, `code`, `format`, `decodedLength`,
`errorName`). Diagnostics never contain the body, recipient, key bytes,
ciphertext or plaintext payload.

### 2. Pending read is not a failure

`MARK_THREAD_READ` was observed for a fixed ~30 s and then reported as
`FAILED` / "Read sync failed" while the command was still `QUEUED`. Pending is
not failure.

`ReadSyncState` is now: `IDLE`, `READ_LOCAL`, `PREPARING_COMMAND`, `QUEUED`,
`WAITING_FOR_PHONE`, `PHONE_ACCEPTED`, `EXECUTING`, `CONFIRMED`, `FAILED`,
`EXPIRED`. `QUEUED`, `DELIVERED_TO_AGENT`, `ACCEPTED_BY_AGENT` and `EXECUTING`
map to waiting states and are never alarm-styled or offered as Retry. Only
`FAILED` and `EXPIRED` are terminal. When the observation window closes, the
command is retained so it can be re-observed on resume instead of being
misreported.

Read failures now carry `READ_*` machine codes (`READ_COMMAND_KEY_UNAVAILABLE`,
`READ_COMMAND_CRYPTO_INVALID`, `READ_COMMAND_CREATE_FAILED`,
`READ_COMMAND_EXPIRED`, `READ_PHONE_REJECTED`, `READ_PHONE_OFFLINE`, …) so
diagnostics answer *why*.

### 3. Structured send readiness replaces `simHelp()`

`simHelp()` returned one blocking string and treated telemetry older than 180 s
as a global blocker — including for **Phone default**, which does not depend on
the SIM list. That produced the contradictory UI (selector showing "SIM 2 ·
IR-MCI" next to "SIM needs attention / Reconnect the Primary phone" for a phone
that was ONLINE).

`deriveSendReadiness()` now owns composer gating, keeping four independent facts
apart: phone presence, telemetry freshness, SIM discovery, selection mode.

| mode | stale telemetry | behaviour |
| --- | --- | --- |
| `PHONE_DEFAULT` (`selectedSubscriptionId === null`) | any | **send allowed**; informational note only |
| `EXPLICIT_SIM` | not `FRESH` | blocked — `EXPLICIT_SIM_TELEMETRY_STALE` |
| `EXPLICIT_SIM` | `FRESH`, subscription gone | blocked — `EXPLICIT_SIM_MISSING`, never falls back |

**Phone default omits `subscriptionId` entirely** so Android resolves the
CURRENT system default at execution time; only an explicit selection is sent.
Display resolution (`displayResolvedSim`, via `selectSmsSim`) is kept separate
from command semantics (`commandSubscriptionId`) so a display fallback can never
change what the phone is told to do. A yellow "last reported" label is not a
fault: the SIM selector always offers "Phone default" first and marks stale
entries as `Last reported`.

### 4. Transport shutdown no longer throws

`server.js` called `client.detachForShutdown()`. `client` is the
TransportSelector Proxy, whose `get` trap falls through to the **active**
transport — which in pull mode is the outbox, with no such method. The
resulting `TypeError: client.detachForShutdown is not a function` aborted
shutdown before `app.close()`, and correlated with restart cycles and the nginx
502 windows.

`TransportSelector` now defines `detachForShutdown()` and `stop()` explicitly.
Every step is optional-safe (a missing method is skipped, not called),
idempotent, and safe during partial initialization. `detachForShutdown()`
detaches the Chrome client without killing an externally managed browser, and
**stops** the outbox and direct-push client because they are in-process workers
holding timers and sockets. `server.js` additionally guards the call so one
failure cannot skip the remaining cleanup.
## Composer notice classification (0.19.38)

`MessageComposer` rendered **every** readiness notice inside a hard-coded
`Alert` titled "SIM needs attention" with a "Refresh SIMs" button. Because
`sendReadinessNotice()` returned a message for `EMPTY_BODY`, an empty draft
produced:

```
SIM needs attention
Write a message first.
[ Refresh SIMs ]
```

a composer-validation state presented as a SIM fault, with a refresh action that
could not possibly help.

Notices now carry an explicit `kind` (`COMPOSER | PERMISSION | PHONE | SIM`),
a `title`, and `offersSimRefresh`:

| state | alert | Refresh SIMs |
| --- | --- | --- |
| `EMPTY_BODY`, `NO_RECIPIENT` | **none** (Send is simply disabled) | no |
| `SEND_CAPABILITY_MISSING` | the composer's existing, security-worded alert | no |
| `PHONE_NEVER_SEEN` | "Phone unavailable" | no |
| `NO_ACTIVE_SIM`, `EXPLICIT_SIM_TELEMETRY_STALE`, `EXPLICIT_SIM_MISSING` | "SIM needs attention" | **yes** |

Only a SIM problem may claim a SIM problem, and "Refresh SIMs" appears only
where refreshing SIM data can actually help. The informational
`PHONE_DEFAULT` freshness note is `kind: "SIM"` but `blocking: false` and never
reads as "phone offline".

`sendDisabled()` takes `noticeBlocks: boolean` instead of the legacy
`simInstructions` string.
