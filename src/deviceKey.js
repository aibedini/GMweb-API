// Device key for the android pull bridge. Precedence: data file (dashboard-
// managed) > ANDROID_DEVICE_KEY env > generated on first need. Kept separate
// from gmw_ project keys: those authorize message consumers; this authorizes
// a delivery DEVICE picking up queued sends.
const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const path = require("node:path");

class DeviceKeyStore {
  constructor({ filePath, envValue }) {
    this.filePath = filePath;
    this.envValue = (envValue || "").trim();
    this.key = "";
    this.source = "none"; // none | env | file
    this.pending = Promise.resolve(); // serializes generate()/set()
    this.loadError = null;
    this.updatedAt = null; // of the key file, when known
  }

  async load() {
    this.loadError = null; // a short code only, never key material or file text
    let text = null;
    try {
      text = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") this.loadError = err.code || "read_failed";
    }
    if (text !== null) {
      try {
        const parsed = JSON.parse(text);
        const key = typeof parsed?.key === "string" ? parsed.key.trim() : "";
        if (key) {
          this.key = key;
          this.source = "file";
          this.updatedAt = Number.isFinite(Date.parse(parsed.updatedAt)) ? parsed.updatedAt : null;
          // Tighten files written 0644 by earlier versions; best effort only.
          await fs.chmod(this.filePath, 0o600).catch(() => {});
          return this;
        }
        this.loadError = "key_missing";
      } catch {
        this.loadError = "invalid_json";
      }
    }
    if (this.envValue) {
      this.key = this.envValue;
      this.source = "env";
    }
    return this;
  }

  get configured() { return Boolean(this.key); }

  /** Masked form safe to show at a glance: devk_…abcd */
  preview() {
    return this.configured ? `${this.key.slice(0, 5)}…${this.key.slice(-4)}` : null;
  }

  /** Safe, actionable bootstrap failure; never exposes the key itself. */
  authFailure() {
    return {
      error: "unauthorized",
      reason: this.configured ? "device_key_mismatch" : "device_key_not_configured",
      expectedKeyPreview: this.preview(),
    };
  }

  async generate() {
    return this.#replace(`devk_${crypto.randomBytes(24).toString("base64url")}`);
  }

  async set(key) {
    const k = String(key || "").trim();
    if (k.length < 16) throw new Error("key_too_short");
    return this.#replace(k);
  }

  /** One mutation at a time; memory changes only after the file has. */
  #replace(key) {
    const done = this.pending.then(async () => {
      const updatedAt = await this.#persist(key);
      this.key = key;
      this.source = "file";
      this.updatedAt = updatedAt;
      this.loadError = null;
      return key;
    });
    this.pending = done.catch(() => {}); // a failure must not block later calls
    return done;
  }

  /** Write, then read back: success means the file really holds the new key. */
  async #persist(key) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    let previous = null; // null: no file; undefined: exists but unreadable
    try {
      previous = await fs.readFile(this.filePath, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") previous = undefined;
    }
    const updatedAt = new Date().toISOString();
    await this.#writeAtomic(JSON.stringify({ key, updatedAt }, null, 2));
    try {
      if (JSON.parse(await fs.readFile(this.filePath, "utf8"))?.key === key) return updatedAt;
    } catch { /* reported below */ }
    // Put the file back so it keeps agreeing with the key still in memory.
    try {
      if (previous === null) await fs.rm(this.filePath, { force: true });
      else if (previous !== undefined) await this.#writeAtomic(previous);
    } catch { /* the read-back error below is the one to report */ }
    throw Object.assign(new Error("device_key_readback_failed"), { code: "device_key_readback_failed" });
  }

  /** Temp file beside the target, then rename over it. */
  async #writeAtomic(body) {
    const tmp = `${this.filePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.writeFile(tmp, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await fs.rename(tmp, this.filePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }
}

module.exports = { DeviceKeyStore };
