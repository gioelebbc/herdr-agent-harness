import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { buildContextFor } from "../mods/agent-chat/compact.js";

const SHELL_RUNNER = path.resolve(import.meta.dirname, "../harness/shell-run.mjs");

function readEvents(dir) {
  return fs
    .readFileSync(path.join(dir, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

test("shell-run.mjs executes command, strips ANSI, writes shell + done events, cleans pid", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-shell-"));
  const dir = path.join(tmp, "chat");
  fs.mkdirSync(dir, { recursive: true });
  const cmdFile = path.join(dir, "cmd.txt");
  fs.writeFileSync(cmdFile, "printf '\\033[32mok\\033[0m\\nline2\\n'");

  execFileSync(process.execPath, [SHELL_RUNNER, "--cwd", tmp, "--dir", dir, "--cmd-file", cmdFile]);

  const events = readEvents(dir);
  assert.equal(events[0].t, "start");
  assert.equal(events[0].mode, "shell");
  const sh = events.find((e) => e.t === "shell");
  assert.ok(sh);
  assert.equal(sh.code, 0);
  assert.equal(sh.stopped, false);
  assert.equal(sh.output, "ok\nline2");
  const done = events.find((e) => e.t === "done");
  assert.equal(done.ok, true);
  assert.equal(done.agent, "shell");
  assert.equal(fs.existsSync(path.join(dir, "run.pid")), false);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("shell-run.mjs records non-zero exit codes cleanly and feeds into buildContextFor", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-shell-err-"));
  const dir = path.join(tmp, "chat");
  fs.mkdirSync(dir, { recursive: true });
  const cmdFile = path.join(dir, "cmd.txt");
  fs.writeFileSync(cmdFile, "echo 'fail msg' >&2; exit 2");

  execFileSync(process.execPath, [SHELL_RUNNER, "--cwd", tmp, "--dir", dir, "--cmd-file", cmdFile]);

  const events = readEvents(dir);
  const sh = events.find((e) => e.t === "shell");
  assert.equal(sh.code, 2);
  assert.match(sh.output, /fail msg/);
  const done = events.find((e) => e.t === "done");
  assert.equal(done.ok, false);

  const ctx = buildContextFor(events, "gemini");
  assert.match(ctx, /Comando terminale eseguito dall'utente/);
  assert.match(ctx, /uscita 2/);
  assert.match(ctx, /fail msg/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("shell-run.mjs handles SIGTERM by stopping subprocess and cleaning run.pid", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-shell-stop-"));
  const dir = path.join(tmp, "chat");
  fs.mkdirSync(dir, { recursive: true });
  const cmdFile = path.join(dir, "cmd.txt");
  fs.writeFileSync(cmdFile, "echo started; sleep 30");

  const child = spawn(process.execPath, [SHELL_RUNNER, "--cwd", tmp, "--dir", dir, "--cmd-file", cmdFile], {
    stdio: "ignore",
  });

  // Wait briefly until run.pid exists
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(path.join(dir, "run.pid"))) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 150));
  child.kill("SIGTERM");

  await new Promise((resolve) => child.on("close", resolve));
  const events = readEvents(dir);
  const sh = events.find((e) => e.t === "shell");
  assert.ok(sh);
  assert.equal(sh.stopped, true);
  assert.equal(fs.existsSync(path.join(dir, "run.pid")), false);
  fs.rmSync(tmp, { recursive: true, force: true });
});
