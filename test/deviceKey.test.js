const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { DeviceKeyStore } = require("../src/deviceKey");

test("device key falls back to env, then persists generated keys", async () => {
  const filePath = path.join(os.tmpdir(), `dk-${Date.now()}.json`);
  const fromEnv = new DeviceKeyStore({ filePath, envValue: "devk_from_env_123456" });
  await fromEnv.load();
  assert.equal(fromEnv.configured, true);
  assert.equal(fromEnv.key, "devk_from_env_123456");
  assert.equal(fromEnv.source, "env");
  assert.match(fromEnv.preview(), /^devk_…3456$/);

  const none = new DeviceKeyStore({ filePath: path.join(os.tmpdir(), `dk2-${Date.now()}.json`), envValue: "" });
  await none.load();
  assert.equal(none.configured, false);
  assert.equal(none.preview(), null);

  const fresh = new DeviceKeyStore({ filePath, envValue: "" });
  await fresh.load();
  assert.equal(fresh.configured, false); // no file, no env -> unconfigured
  const key = await fresh.generate();
  assert.ok(key.startsWith("devk_"));
  assert.equal(fresh.source, "file");

  // Reload from disk: persisted key wins.
  const reloaded = new DeviceKeyStore({ filePath, envValue: "devk_other" });
  await reloaded.load();
  assert.equal(reloaded.key, key);

  // Short keys are rejected on set().
  await assert.rejects(() => fresh.set("short"), /key_too_short/);
  await fs.rm(filePath, { force: true });
});

async function tempStore(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dk-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new DeviceKeyStore({ filePath: path.join(dir, "device-key.json"), envValue: "" });
  return { dir, store };
}

const keyOnDisk = async (filePath) => JSON.parse(await fs.readFile(filePath, "utf8")).key;

test("a failed persist rejects and leaves the old key enforced and reported", async (t) => {
  const { dir, store } = await tempStore(t);
  const old = await store.set("devk_old_fake_key_0001");
  const preview = store.preview();

  // Parent path is a regular file, so the write cannot happen on any OS.
  const blocker = path.join(dir, "blocker");
  await fs.writeFile(blocker, "");
  store.filePath = path.join(blocker, "device-key.json");

  await assert.rejects(() => store.generate());
  await assert.rejects(() => store.set("devk_new_fake_key_0002"));
  assert.equal(store.key, old);
  assert.equal(store.preview(), preview);
  assert.equal(store.source, "file");
});

test("a failure removes its temp file and does not block later mutations", async (t) => {
  const { dir, store } = await tempStore(t);
  const good = store.filePath;
  const taken = path.join(dir, "taken");
  await fs.mkdir(taken); // renaming a file over a directory fails

  store.filePath = taken;
  await assert.rejects(() => store.generate());
  assert.equal(store.configured, false);
  assert.deepEqual(await fs.readdir(dir), ["taken"]);

  store.filePath = good;
  const key = await store.generate();
  assert.equal(store.key, key);
  assert.equal(await keyOnDisk(good), key);
});

test("overlapping mutations each return their own key and end with file === memory", async (t) => {
  const { dir, store } = await tempStore(t);
  const keys = await Promise.all([
    store.generate(),
    store.set("devk_set_fake_key_0003"),
    store.generate(),
  ]);
  assert.equal(new Set(keys).size, 3);
  assert.equal(keys[1], "devk_set_fake_key_0003");
  assert.equal(store.key, keys[2]);
  assert.equal(await keyOnDisk(store.filePath), keys[2]);
  assert.deepEqual(await fs.readdir(dir), ["device-key.json"]);
});

test("panel preview helper matches only the key the server preview describes", async () => {
  const { previewMatchesKey } = await import("../dashboard-next/src/lib/deviceKeyPreview.ts");
  const store = new DeviceKeyStore({ filePath: "unused", envValue: "devk_fake_key_abcd" });
  await store.load();
  assert.equal(previewMatchesKey(store.preview(), "devk_fake_key_abcd"), true);
  assert.equal(previewMatchesKey(store.preview(), "devk_fake_key_wxyz"), false);
  assert.equal(previewMatchesKey(null, "devk_fake_key_abcd"), false);
});

test("a generated key is what a fresh store loads after a restart", async (t) => {
  const { store } = await tempStore(t);
  const key = await store.generate();
  const restarted = await new DeviceKeyStore({ filePath: store.filePath, envValue: "devk_env_fake_key_0004" }).load();
  assert.equal(restarted.key, key);
  assert.equal(restarted.source, "file");
  assert.equal(restarted.loadError, null);
  assert.equal(restarted.updatedAt, store.updatedAt);
});

test("an unusable key file sets loadError and falls back to env; a missing one does not", async (t) => {
  const { store } = await tempStore(t);
  const load = () => new DeviceKeyStore({ filePath: store.filePath, envValue: "devk_env_fake_key_0004" }).load();

  const missing = await load();
  assert.equal(missing.source, "env");
  assert.equal(missing.loadError, null);

  for (const [content, code] of [["{secret-looking-junk", "invalid_json"], ['{"key":""}', "key_missing"]]) {
    await fs.writeFile(store.filePath, content);
    const loaded = await load();
    assert.equal(loaded.source, "env");
    assert.equal(loaded.key, "devk_env_fake_key_0004");
    assert.equal(loaded.loadError, code);
  }

  await fs.rm(store.filePath);
  await fs.mkdir(store.filePath); // reading a directory fails with a non-ENOENT code
  const unreadable = await load();
  assert.equal(unreadable.source, "env");
  assert.equal(unreadable.loadError, "EISDIR");
});

test("a read-back mismatch rejects, keeps the old key and restores the file", async (t) => {
  const { dir, store } = await tempStore(t);
  const old = await store.set("devk_old_fake_key_0001");
  const readFile = fs.readFile;
  let reads = 0;
  // Read 1 saves the previous content; read 2 is the read-back.
  const mock = t.mock.method(fs, "readFile", async (...args) =>
    ++reads === 2 ? '{"key":"devk_someone_elses_fake"}' : readFile(...args));

  await assert.rejects(() => store.generate(), { code: "device_key_readback_failed" });
  mock.mock.restore();
  assert.equal(store.key, old);
  assert.equal(await keyOnDisk(store.filePath), old);
  assert.deepEqual(await fs.readdir(dir), ["device-key.json"]);
});

test("load tightens an existing key file to 0600", { skip: process.platform === "win32" }, async (t) => {
  const { store } = await tempStore(t);
  await fs.writeFile(store.filePath, '{"key":"devk_old_fake_key_0001"}');
  await fs.chmod(store.filePath, 0o644);
  await store.load();
  assert.equal((await fs.stat(store.filePath)).mode & 0o777, 0o600);
});

test("a failing chmod does not affect loading", async (t) => {
  const { store } = await tempStore(t);
  await fs.writeFile(store.filePath, '{"key":"devk_old_fake_key_0001"}');
  const chmod = t.mock.method(fs, "chmod", async () => { throw Object.assign(new Error("nope"), { code: "EPERM" }); });
  await store.load();
  assert.equal(chmod.mock.callCount(), 1);
  assert.equal(store.key, "devk_old_fake_key_0001");
  assert.equal(store.source, "file");
  assert.equal(store.loadError, null);
});
