import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { processIdentity } from "../../dist/core/process.js";
import { RunStore } from "../../dist/core/run-store.js";
import { nodeCommand, runCli, temporary } from "../helpers.js";

test("devin session discovery sorts numeric last_activity_at epoch values", async () => {
  // Devin >=3000.11 lists last_activity_at as epoch seconds; two new sessions force a sort.
  const sandbox = await temporary();
  const home = join(sandbox, "home");
  const state = join(sandbox, "ran");
  const fake = join(sandbox, "fake-devin.mjs");
  await writeFile(
    fake,
    `import { existsSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const state = ${JSON.stringify(state)};
if (args.includes("--version")) console.log("devin 3000.11.92 (test)");
else if (args[0] === "list") {
  const sessions = [{ id: "old", last_activity_at: 1000 }];
  if (existsSync(state)) {
    sessions.push({ id: "new-a", last_activity_at: 2000 }, { id: "new-b", last_activity_at: 3000 });
  }
  console.log(JSON.stringify(sessions));
} else {
  writeFileSync(state, "1");
  console.log("devin ok");
}
`,
  );
  const env = {
    SIDEKICK_HOME: home,
    SIDEKICK_ENGINE_DEVIN_CMD: nodeCommand(fake),
  };
  await runCli(["spawn", "devin", "numeric", "--dir", sandbox, "--", "hello"], { env });
  const result = await runCli(["wait", "numeric", "--timeout", "10", "--json"], { env });
  assert.equal(result.code, 0);
  const json = JSON.parse(result.stdout);
  assert.equal(json.status, "done");
  assert.equal(json.session, "new-b");
});

test("tail prints a finished run and a followed run, then exits", async () => {
  const sandbox = await temporary();
  const home = join(sandbox, "home");
  const env = { SIDEKICK_HOME: home, SIDEKICK_MOCK_DELAY_MS: "300" };
  await runCli(["spawn", "mock", "tailed", "--dir", sandbox, "--", "hello"], { env });
  const followed = await runCli(["tail", "tailed"], { env });
  assert.equal(followed.code, 0);
  assert.match(followed.stdout, /mock spawn: hello/u);
  const finished = await runCli(["tail", "tailed", "-n", "5"], { env });
  assert.equal(finished.code, 0);
  assert.match(finished.stdout, /mock spawn: hello/u);
});

test("tail exits cleanly when the followed run disappears", async () => {
  const sandbox = await temporary();
  const home = join(sandbox, "home");
  // A live identity without a detached worker racing removal by writing its own completion.
  const store = new RunStore(home);
  const name = "vanishing";
  await store.initialize();
  await store.create({ name, engine: "mock", directory: sandbox, model: "", mode: "" }, "slow");
  await store.writePid(
    name,
    store.turnPath(name, 1),
    process.pid,
    await processIdentity(process.pid),
  );
  let following = false;
  const cleanup = new AbortController();
  const signal = AbortSignal.any([cleanup.signal, AbortSignal.timeout(15_000)]);
  const tailed = runCli(["tail", name, "-n", "0"], {
    env: { SIDEKICK_HOME: home },
    signal,
    onStdout: () => {
      following = true;
    },
  });
  // -n 0 skips existing lines. Only the follow loop can deliver a new line.
  const removed = (async () => {
    while (!following) {
      signal.throwIfAborted();
      await appendFile(join(store.runPath(name), "out.log"), "live\n");
      await delay(100, undefined, { signal });
    }
    await rm(store.runPath(name), { recursive: true, force: true, maxRetries: 5 });
  })();
  try {
    const [result] = await Promise.all([tailed, removed]);
    assert.match(result.stdout, /live/u);
    assert.equal(result.code, 2);
    assert.equal(result.stderr, "sidekick: unknown run: vanishing\n");
  } finally {
    cleanup.abort();
    await Promise.allSettled([tailed, removed]);
  }
});

test("an engine that exits without reading stdin records its failure instead of dying", async () => {
  const sandbox = await temporary();
  const home = join(sandbox, "home");
  const fake = join(sandbox, "fake codex.mjs");
  await writeFile(
    fake,
    `if (process.argv[2] === "--version") console.log("codex-cli 0.164.0");
else {
  console.error("not logged in");
  process.exitCode = 3;
}
`,
  );
  const env = { SIDEKICK_HOME: home, SIDEKICK_ENGINE_CODEX_CMD: nodeCommand(fake) };
  // The prompt must still reach the worker intact, not exceed Windows' command-line limit.
  const prompt = "x".repeat(100_000);
  const started = await runCli(["spawn", "codex", "early", "--dir", sandbox], {
    env: { ...env, CI: "false" },
    stdin: prompt,
  });
  assert.equal(started.code, 0, started.stderr);
  assert.equal(await readFile(join(home, "runs", "early", "run-1", "prompt"), "utf8"), prompt);
  const result = await runCli(["wait", "early", "--timeout", "10", "--json"], { env });
  const json = JSON.parse(result.stdout);
  assert.equal(json.status, "done");
  assert.equal(json.exitCode, 3);
  assert.match(json.output, /not logged in/u);
});

test("codex resumes reuse the CODEX_HOME captured at spawn", async () => {
  // Multi-account setups keep one CODEX_HOME per account; a resume from another shell must not switch.
  const sandbox = await temporary();
  const home = join(sandbox, "home");
  const fake = join(sandbox, "fake codex.mjs");
  await writeFile(
    fake,
    `if (process.argv[2] === "--version") console.log("codex-cli 0.164.0");
else {
  process.stdin.resume();
  process.stdin.on("end", () => {
    console.log(JSON.stringify({type:"thread.started",thread_id:"t-1"}));
    const item = {type:"agent_message",text:"home=" + (process.env.CODEX_HOME || "unset")};
    console.log(JSON.stringify({type:"item.completed",item}));
  });
}
`,
  );
  const base = { SIDEKICK_HOME: home, SIDEKICK_ENGINE_CODEX_CMD: nodeCommand(fake) };
  const accountA = join(sandbox, "acct-a");
  const outputOf = async () =>
    JSON.parse((await runCli(["wait", "acct", "--timeout", "10", "--json"], { env: base })).stdout)
      .output;
  await runCli(["spawn", "codex", "acct", "--dir", sandbox, "--", "hi"], {
    env: { ...base, CODEX_HOME: accountA },
  });
  assert.equal((await outputOf()).trim(), `home=${accountA}`);
  await runCli(["send", "acct", "--", "again"], {
    env: { ...base, CODEX_HOME: join(sandbox, "b") },
  });
  assert.equal((await outputOf()).trim(), `home=${accountA}`);
  await runCli(["send", "acct", "--", "again"], { env: base });
  assert.equal((await outputOf()).trim(), `home=${accountA}`);
});
