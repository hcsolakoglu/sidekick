import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { reclaimRunLock } from "../../dist/core/run-lock.js";
import { RunStore } from "../../dist/core/run-store.js";
import { temporary } from "../helpers.js";

async function staleIdentityFixture() {
  const store = new RunStore(await temporary());
  await store.initialize();
  const path = join(store.locks, "run-proof.lock");
  const marker = `owner-${randomUUID()}`;
  await mkdir(path);
  // A live PID with an obsolete identity simulates PID reuse during reclamation.
  await writeFile(join(path, marker), JSON.stringify({ pid: process.pid, identity: "old" }));
  return { store, path, marker };
}

test("an unavailable process identity does not allow reclaiming a live PID", async () => {
  const { path, marker } = await staleIdentityFixture();
  assert.equal(await reclaimRunLock(path, async () => ""), false);
  assert.deepEqual(await readdir(path), [marker]);
});

test("a reaper that read an old owner cannot remove a successor", async () => {
  const { store, path, marker } = await staleIdentityFixture();
  let sampled, advance;
  const observed = new Promise((resolve) => {
    sampled = resolve;
  });
  const allowed = new Promise((resolve) => {
    advance = resolve;
  });
  const delayed = reclaimRunLock(path, async () => {
    sampled();
    await allowed;
    return "new";
  });
  assert.equal(
    await Promise.race([observed.then(() => true), delayed.then(() => false)]),
    true,
    "owner was not sampled",
  );
  try {
    assert.equal(await reclaimRunLock(path, async () => "new"), true);
    await store.withLock("proof", async () => {
      const successor = await readdir(path);
      assert.equal(successor.length, 1);
      assert.notEqual(successor[0], marker);
      advance();
      assert.equal(await delayed, false);
      assert.deepEqual(await readdir(path), successor);
    });
  } finally {
    advance();
    await delayed;
  }
  assert.deepEqual(await readdir(store.locks), []);
});

test("discovery lock contenders never overlap and leave no staging files", async () => {
  const store = new RunStore(await temporary());
  let inside = 0;
  let visits = 0;
  await Promise.all(
    [1, 2, 3].map((value) =>
      store.withDiscoveryLock("proof", async () => {
        assert.equal(inside++, 0);
        const owner = await readdir(join(store.discoveryLocks, "discovery-proof.lock"));
        assert.equal(owner.length, 1);
        assert.match(owner[0], /^owner-[0-9a-f-]{36}$/u);
        visits += value;
        inside--;
      }),
    ),
  );
  assert.equal(visits, 6);
  assert.deepEqual(await readdir(store.discoveryLocks), []);
});

test("reclaims interrupted legacy owner writes and releases after callback errors", async () => {
  const store = new RunStore(await temporary());
  await store.initialize();
  const path = join(store.locks, "run-legacy-owner.lock");
  await mkdir(path);
  await writeFile(join(path, "owner"), "");
  await utimes(path, new Date(0), new Date(0));
  await assert.rejects(
    store.withLock("legacy-owner", async () => {
      throw new Error("callback error");
    }),
    /callback error/u,
  );
  assert.deepEqual(await readdir(store.locks), []);
  assert.equal(await store.withLock("legacy-owner", async () => "acquired"), "acquired");
  assert.deepEqual(await readdir(store.locks), []);
});
