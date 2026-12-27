const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

test("rotate that cannot be saved answers 500 and the old key still authenticates", async (t) => {
  process.env.NODE_ENV = "test";
  process.env.API_TOKEN = "device-key-route-master-token";
  // No Redis in tests: same queue stand-in as eveContract.test.js.
  const queuePath = require.resolve("../src/queue");
  require.cache[queuePath] = {
    id: queuePath,
    filename: queuePath,
    loaded: true,
    exports: { SendQueue: class { async close() {} }, QUEUE_NAME: "gmweb-send" },
    children: [],
    paths: [],
  };

  const { app, deviceKeyStore, __testing } = require("../src/server");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dk-route-"));
  await app.ready();
  t.after(async () => {
    await app.close();
    __testing.sendStore.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  deviceKeyStore.filePath = path.join(dir, "device-key.json");
  const old = await deviceKeyStore.set("devk_route_fake_key_0001");
  const blocker = path.join(dir, "blocker");
  await fs.writeFile(blocker, "");
  deviceKeyStore.filePath = path.join(blocker, "device-key.json");

  const rotate = await app.inject({
    method: "POST",
    url: "/admin/device-key/rotate",
    headers: { authorization: `Bearer ${process.env.API_TOKEN}` },
  });
  assert.equal(rotate.statusCode, 500);
  assert.deepEqual(rotate.json(), { error: "device_key_not_saved" });

  const ack = (key) => app.inject({ method: "POST", url: "/gateway/ack", headers: { "x-api-key": key }, payload: { requestId: "unknown-task" } });
  assert.notEqual((await ack(old)).statusCode, 401);
  assert.equal((await ack("devk_route_fake_key_9999")).statusCode, 401);
});
